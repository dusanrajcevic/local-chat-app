const fs = require('fs/promises');
const path = require('path');
const {
  DATA_DIR,
  TRASH_DIR,
  FOLDERS_FILE,
  MUTATION_JOURNAL_FILE,
  SESSION_ID_PATTERN,
  MESSAGE_ID_PATTERN,
  FOLDER_ID_PATTERN,
  DATE_DIR_PATTERN,
  COMPACTION_REQUEST_ID_PATTERN,
  IDEMPOTENCY_KEY_PATTERN,
  IDEMPOTENCY_FINGERPRINT_PATTERN,
  CURRENT_SCHEMA_VERSION,
  CURRENT_SESSION_SCHEMA_VERSION
} = require('../config');
const { appError } = require('../errors');
const { id, dateFolderName } = require('../ids');
const { compactedTitleFor } = require('../services/session-format');
const { bindExistingMessageToPayload } = require('../services/message-idempotency');
const {
  withLock,
  writeJson,
  readJson,
  unlinkDataFile,
  listDateDirs,
  findSessionFile,
  ensureBaseFiles
} = require('./file-store');
const {
  validateDetachEvidence,
  readFoldersDocument,
  readSessionRecord,
  storedDataError
} = require('./record-validation');
const { clearActiveSessionIf } = require('./state-store');
const {
  COMPACTION_PLAN_ID_PATTERN,
  computeCoveredMessagesDigest,
  renderCompactionMemoryMarkdown,
  validateCompactionMemory
} = require('../services/compaction-contract');
const { deleteCompactionPlan, getCompactionPlan } = require('../services/compaction-plan-store');
const {
  assertConsistentCopies,
  detachEvidence,
  recordDigest,
  reconcileDetachedChild,
  childRevisionMatches,
  compactedBoundaryIndex,
  compactionVersion,
  detectCompactedCopyConflicts,
  suffixMessagesForCoverage
} = require('../services/compaction-state');

const GLOBAL_MUTATION_LOCK = Symbol('local-chat-global-mutation-lock');
const JOURNAL_VERSION = 1;
const MUTATION_TYPES = new Set([
  'trash-session',
  'restore-session',
  'delete-folder',
  'permanent-delete-trash',
  'upsert-compaction',
  'mirror-compacted-message',
  'update-session-message',
  'delete-session-message',
  'sync-session-metadata',
  'compacted-session-lifecycle'
]);

let failureInjectorForTests = null;

function cloneForJournal(value) {
  return JSON.parse(JSON.stringify(value));
}

async function checkpoint(name, mutation) {
  if (!failureInjectorForTests) return;
  await failureInjectorForTests(name, cloneForJournal(mutation));
}

function assertJournalId(value, pattern, label) {
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw storedDataError('mutation journal', `${label} has an invalid format`);
  }
}

function assertJournalString(value, label, maxLength, { optional = false } = {}) {
  if (optional && value === undefined) return;
  if (typeof value !== 'string' || !value.trim() || value.length > maxLength) {
    throw storedDataError(
      'mutation journal',
      `${label} must be a non-empty string no longer than ${maxLength} characters`
    );
  }
}

function assertJournalTimestamp(value, label, { optional = false } = {}) {
  if (optional && value === undefined) return;
  if (typeof value !== 'string' || !value.trim() || Number.isNaN(Date.parse(value))) {
    throw storedDataError('mutation journal', `${label} must be a valid timestamp`);
  }
}

function validateMirroredMessageMutationPayload(payload) {
  assertJournalId(payload.parentSessionId, SESSION_ID_PATTERN, 'payload.parentSessionId');
  assertJournalId(payload.childSessionId, SESSION_ID_PATTERN, 'payload.childSessionId');
  if (payload.parentSessionId === payload.childSessionId) {
    throw storedDataError('mutation journal', 'mirrored message parent and child IDs must be different');
  }
  assertJournalId(payload.parentDateDir, DATE_DIR_PATTERN, 'payload.parentDateDir');
  assertJournalId(payload.childDateDir, DATE_DIR_PATTERN, 'payload.childDateDir');
  if (typeof payload.mirrorToChild !== 'boolean') {
    throw storedDataError('mutation journal', 'payload.mirrorToChild must be a boolean');
  }
  if (typeof payload.created !== 'boolean') {
    throw storedDataError('mutation journal', 'payload.created must be a boolean');
  }

  const message = payload.message;
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    throw storedDataError('mutation journal', 'payload.message must be an object');
  }
  assertJournalId(message.id, MESSAGE_ID_PATTERN, 'payload.message.id');
  if (message.sender !== 'me' && message.sender !== 'bot') {
    throw storedDataError('mutation journal', 'payload.message.sender must be "me" or "bot"');
  }
  assertJournalString(message.text, 'payload.message.text', 2_000_000);
  assertJournalTimestamp(message.createdAt, 'payload.message.createdAt');
  assertJournalTimestamp(message.updatedAt, 'payload.message.updatedAt', { optional: true });
  if (message.clientIdempotencyKey !== undefined) {
    assertJournalId(message.clientIdempotencyKey, IDEMPOTENCY_KEY_PATTERN, 'payload.message.clientIdempotencyKey');
  }
  if (message.clientIdempotencyFingerprint !== undefined) {
    assertJournalId(
      message.clientIdempotencyFingerprint,
      IDEMPOTENCY_FINGERPRINT_PATTERN,
      'payload.message.clientIdempotencyFingerprint'
    );
    if (!message.clientIdempotencyKey) {
      throw storedDataError(
        'mutation journal',
        'payload.message.clientIdempotencyFingerprint requires a clientIdempotencyKey'
      );
    }
  }
  assertJournalString(message.source, 'payload.message.source', 80, { optional: true });
  assertJournalString(message.providerKey, 'payload.message.providerKey', 80, { optional: true });
}

function validateCompactionMutationPayload(payload, startedAt) {
  assertJournalId(payload.parentSessionId, SESSION_ID_PATTERN, 'payload.parentSessionId');
  assertJournalId(payload.childSessionId, SESSION_ID_PATTERN, 'payload.childSessionId');
  if (payload.parentSessionId === payload.childSessionId) {
    throw storedDataError('mutation journal', 'compaction parent and child IDs must be different');
  }
  assertJournalId(payload.parentDateDir, DATE_DIR_PATTERN, 'payload.parentDateDir');
  assertJournalId(payload.childDateDir, DATE_DIR_PATTERN, 'payload.childDateDir');
  if (payload.conflictBackup !== undefined) {
    assertJournalId(payload.conflictBackup, IDEMPOTENCY_FINGERPRINT_PATTERN, 'payload.conflictBackup');
  }
  if (payload.planId !== undefined) {
    assertJournalId(payload.planId, COMPACTION_PLAN_ID_PATTERN, 'payload.planId');
  }

  if (!payload.compaction || typeof payload.compaction !== 'object' || Array.isArray(payload.compaction)) {
    throw storedDataError('mutation journal', 'payload.compaction must be an object');
  }
  const version = payload.compaction.version === undefined ? 1 : payload.compaction.version;
  if (version === 2) {
    if (payload.compaction.createdAt !== undefined) {
      assertJournalTimestamp(payload.compaction.createdAt, 'payload.compaction.createdAt');
    }
    for (const field of ['invalidatedAt', 'invalidatedReason']) {
      if (payload.compaction[field] !== undefined) {
        throw storedDataError('mutation journal', `payload.compaction must not contain ${field}`);
      }
    }
    const candidate = {
      ...payload.compaction,
      createdAt: payload.compaction.createdAt || startedAt || '1970-01-01T00:00:00.000Z'
    };
    try {
      // Reuse record validation so a recovered journal cannot commit a tampered v2 compaction.
      require('./record-validation').validateCompactionRecord(candidate, { parentSessionId: payload.parentSessionId });
    } catch (error) {
      throw storedDataError('mutation journal', `payload.compaction is invalid: ${error.message}`);
    }
    if (candidate.text !== renderCompactionMemoryMarkdown(validateCompactionMemory(candidate.memory))) {
      throw storedDataError('mutation journal', 'payload.compaction text does not match memory');
    }
    return;
  }
  if (version !== 1) {
    throw storedDataError('mutation journal', 'payload.compaction uses an unsupported version');
  }
  for (const field of ['memory', 'snapshot', 'invalidatedAt', 'invalidatedReason']) {
    if (payload.compaction[field] !== undefined) {
      throw storedDataError('mutation journal', `legacy payload.compaction must not contain ${field}`);
    }
  }

  assertJournalString(payload.compaction.text, 'payload.compaction.text', 2_000_000);
  assertJournalId(payload.compaction.requestId, COMPACTION_REQUEST_ID_PATTERN, 'payload.compaction.requestId');
  assertJournalString(payload.compaction.providerKey, 'payload.compaction.providerKey', 80, { optional: true });
  if (!Number.isInteger(payload.compaction.sourceMessageCount) || payload.compaction.sourceMessageCount < 1) {
    throw storedDataError('mutation journal', 'payload.compaction.sourceMessageCount must be a positive integer');
  }
  assertJournalId(payload.compaction.throughMessageId, MESSAGE_ID_PATTERN, 'payload.compaction.throughMessageId');
}

function validateMessageUpdateMutationPayload(payload) {
  assertJournalId(payload.parentSessionId, SESSION_ID_PATTERN, 'payload.parentSessionId');
  assertJournalId(payload.childSessionId, SESSION_ID_PATTERN, 'payload.childSessionId');
  if (payload.parentSessionId === payload.childSessionId) {
    throw storedDataError('mutation journal', 'message update parent and child IDs must be different');
  }
  assertJournalId(payload.parentDateDir, DATE_DIR_PATTERN, 'payload.parentDateDir');
  assertJournalId(payload.childDateDir, DATE_DIR_PATTERN, 'payload.childDateDir');
  assertJournalId(payload.messageId, MESSAGE_ID_PATTERN, 'payload.messageId');
  assertJournalString(payload.text, 'payload.text', 2_000_000);
  if (payload.sender !== undefined && payload.sender !== 'me' && payload.sender !== 'bot') {
    throw storedDataError('mutation journal', 'payload.sender must be "me" or "bot"');
  }
  if (typeof payload.invalidatesSummary !== 'boolean') {
    throw storedDataError('mutation journal', 'payload.invalidatesSummary must be a boolean');
  }
  if (payload.invalidatedReason !== undefined) {
    assertJournalString(payload.invalidatedReason, 'payload.invalidatedReason', 120);
  }
}

function validateMessageDeleteMutationPayload(payload) {
  assertJournalId(payload.parentSessionId, SESSION_ID_PATTERN, 'payload.parentSessionId');
  assertJournalId(payload.childSessionId, SESSION_ID_PATTERN, 'payload.childSessionId');
  if (payload.parentSessionId === payload.childSessionId) {
    throw storedDataError('mutation journal', 'message delete parent and child IDs must be different');
  }
  assertJournalId(payload.parentDateDir, DATE_DIR_PATTERN, 'payload.parentDateDir');
  assertJournalId(payload.childDateDir, DATE_DIR_PATTERN, 'payload.childDateDir');
  assertJournalId(payload.messageId, MESSAGE_ID_PATTERN, 'payload.messageId');
  if (typeof payload.invalidatesSummary !== 'boolean') {
    throw storedDataError('mutation journal', 'payload.invalidatesSummary must be a boolean');
  }
  if (payload.invalidatedReason !== undefined) {
    assertJournalString(payload.invalidatedReason, 'payload.invalidatedReason', 120);
  }
}

const COMPACTED_LIFECYCLE_ACTIONS = new Set([
  'trash-pair',
  'trash-child',
  'restore-pair',
  'restore-child',
  'delete-pair',
  'delete-child'
]);

function validateSessionLocation(payload, prefix, { required = true } = {}) {
  const location = payload[`${prefix}Location`];
  if (!required && location === undefined) return;
  if (location !== 'active' && location !== 'trash') {
    throw storedDataError('mutation journal', `payload.${prefix}Location must be "active" or "trash"`);
  }
  const dateDir = payload[`${prefix}DateDir`];
  if (location === 'active') {
    assertJournalId(dateDir, DATE_DIR_PATTERN, `payload.${prefix}DateDir`);
  } else if (dateDir !== null && dateDir !== undefined) {
    throw storedDataError('mutation journal', `payload.${prefix}DateDir must be null for trash storage`);
  }
}

function validateSessionMetadataMutationPayload(payload) {
  assertJournalId(payload.targetSessionId, SESSION_ID_PATTERN, 'payload.targetSessionId');
  assertJournalId(payload.parentSessionId, SESSION_ID_PATTERN, 'payload.parentSessionId');
  validateSessionLocation(payload, 'parent');

  if (payload.childSessionId !== null && payload.childSessionId !== undefined) {
    assertJournalId(payload.childSessionId, SESSION_ID_PATTERN, 'payload.childSessionId');
    if (payload.childSessionId === payload.parentSessionId) {
      throw storedDataError('mutation journal', 'metadata parent and child IDs must be different');
    }
    validateSessionLocation(payload, 'child');
  } else {
    if (payload.childLocation !== undefined || payload.childDateDir !== undefined) {
      throw storedDataError('mutation journal', 'child location requires payload.childSessionId');
    }
  }

  const updates = payload.updates;
  if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
    throw storedDataError('mutation journal', 'payload.updates must be an object');
  }
  const keys = Object.keys(updates);
  if (keys.length === 0 || keys.some((key) => !['title', 'aiName', 'pinnedFolderId'].includes(key))) {
    throw storedDataError('mutation journal', 'payload.updates contains unsupported metadata fields');
  }
  assertJournalString(updates.title, 'payload.updates.title', 160, { optional: true });
  assertJournalString(updates.aiName, 'payload.updates.aiName', 80, { optional: true });
  if (updates.pinnedFolderId !== undefined && updates.pinnedFolderId !== null) {
    assertJournalId(updates.pinnedFolderId, FOLDER_ID_PATTERN, 'payload.updates.pinnedFolderId');
  }
}

function validateCompactedLifecycleMutationPayload(payload) {
  if (!COMPACTED_LIFECYCLE_ACTIONS.has(payload.action)) {
    throw storedDataError('mutation journal', 'payload.action is not a supported compacted lifecycle action');
  }
  assertJournalId(payload.parentSessionId, SESSION_ID_PATTERN, 'payload.parentSessionId');
  assertJournalId(payload.childSessionId, SESSION_ID_PATTERN, 'payload.childSessionId');
  if (payload.parentSessionId === payload.childSessionId) {
    throw storedDataError('mutation journal', 'lifecycle parent and child IDs must be different');
  }

  if (payload.action === 'restore-pair' || payload.action === 'restore-child') {
    assertJournalId(payload.requestedSessionId, SESSION_ID_PATTERN, 'payload.requestedSessionId');
    if (
      payload.requestedSessionId !== payload.parentSessionId &&
      payload.requestedSessionId !== payload.childSessionId
    ) {
      throw storedDataError('mutation journal', 'payload.requestedSessionId must reference the lifecycle pair');
    }
  }

  if (payload.action === 'trash-pair') {
    validateSessionLocation(payload, 'parent');
    validateSessionLocation(payload, 'child');
    if (payload.parentLocation !== 'active') {
      throw storedDataError('mutation journal', 'trash-pair parent must be active');
    }
  } else if (payload.action === 'trash-child') {
    if (payload.detached !== undefined) validateDetachEvidence(payload.detached);
    validateSessionLocation(payload, 'parent');
    validateSessionLocation(payload, 'child');
    if (payload.childLocation !== 'active') {
      throw storedDataError('mutation journal', 'trash-child target must be active');
    }
  } else if (payload.action === 'restore-pair') {
    assertJournalId(payload.parentRestoreDate, DATE_DIR_PATTERN, 'payload.parentRestoreDate');
    assertJournalId(payload.childRestoreDate, DATE_DIR_PATTERN, 'payload.childRestoreDate');
  } else if (payload.action === 'restore-child') {
    validateSessionLocation(payload, 'parent');
    if (payload.parentLocation !== 'active') {
      throw storedDataError('mutation journal', 'restore-child parent must be active');
    }
    assertJournalId(payload.childRestoreDate, DATE_DIR_PATTERN, 'payload.childRestoreDate');
  } else if (payload.action === 'delete-child') {
    validateSessionLocation(payload, 'parent', { required: false });
  }
}

function validateMutationJournal(mutation) {
  if (!mutation || typeof mutation !== 'object' || Array.isArray(mutation)) {
    throw storedDataError('mutation journal', 'document must be an object');
  }
  if (mutation.journalVersion !== JOURNAL_VERSION) {
    throw storedDataError('mutation journal', `unsupported journalVersion ${String(mutation.journalVersion)}`);
  }
  if (mutation.schemaVersion !== CURRENT_SCHEMA_VERSION) {
    throw storedDataError('mutation journal', `unsupported schemaVersion ${String(mutation.schemaVersion)}`);
  }
  if (!MUTATION_TYPES.has(mutation.type)) {
    throw storedDataError('mutation journal', 'type is not supported');
  }
  if (typeof mutation.startedAt !== 'string' || Number.isNaN(Date.parse(mutation.startedAt))) {
    throw storedDataError('mutation journal', 'startedAt must be a valid timestamp');
  }
  if (!mutation.payload || typeof mutation.payload !== 'object' || Array.isArray(mutation.payload)) {
    throw storedDataError('mutation journal', 'payload must be an object');
  }

  if (mutation.type === 'trash-session') {
    assertJournalId(mutation.payload.sessionId, SESSION_ID_PATTERN, 'payload.sessionId');
    assertJournalId(mutation.payload.sourceDateDir, DATE_DIR_PATTERN, 'payload.sourceDateDir');
  } else if (mutation.type === 'restore-session') {
    assertJournalId(mutation.payload.sessionId, SESSION_ID_PATTERN, 'payload.sessionId');
    assertJournalId(mutation.payload.restoreDate, DATE_DIR_PATTERN, 'payload.restoreDate');
  } else if (mutation.type === 'delete-folder') {
    assertJournalId(mutation.payload.folderId, FOLDER_ID_PATTERN, 'payload.folderId');
  } else if (mutation.type === 'permanent-delete-trash') {
    assertJournalId(mutation.payload.sessionId, SESSION_ID_PATTERN, 'payload.sessionId');
  } else if (mutation.type === 'upsert-compaction') {
    validateCompactionMutationPayload(mutation.payload, mutation.startedAt);
  } else if (mutation.type === 'mirror-compacted-message') {
    validateMirroredMessageMutationPayload(mutation.payload);
  } else if (mutation.type === 'update-session-message') {
    validateMessageUpdateMutationPayload(mutation.payload);
  } else if (mutation.type === 'delete-session-message') {
    validateMessageDeleteMutationPayload(mutation.payload);
  } else if (mutation.type === 'sync-session-metadata') {
    validateSessionMetadataMutationPayload(mutation.payload);
  } else if (mutation.type === 'compacted-session-lifecycle') {
    validateCompactedLifecycleMutationPayload(mutation.payload);
  }

  return mutation;
}

async function readPendingMutation() {
  try {
    return validateMutationJournal(await readJson(MUTATION_JOURNAL_FILE));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (error instanceof SyntaxError) {
      throw storedDataError('mutation journal', `${path.basename(MUTATION_JOURNAL_FILE)} contains malformed JSON`);
    }
    throw error;
  }
}

async function removeJournal() {
  try {
    await unlinkDataFile(MUTATION_JOURNAL_FILE, { missingOk: true });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

async function readSessionIfExists(filePath, options) {
  try {
    return await readSessionRecord(filePath, options);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function readDirectoryEntries(dirPath) {
  try {
    return await fs.readdir(dirPath, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function folderExistsUnlocked(folderId) {
  if (!folderId) return true;
  const document = await readFoldersDocument(FOLDERS_FILE);
  return document.folders.some((folder) => folder.id === folderId);
}

async function removeFolderRecord(folderId) {
  await withLock(FOLDERS_FILE, async () => {
    const document = await readFoldersDocument(FOLDERS_FILE);
    document.folders = document.folders.filter((folder) => folder.id !== folderId);
    await writeJson(FOLDERS_FILE, document);
  });
}

async function unpinFolderInDirectory(dirPath, folderId, { trashed = false } = {}) {
  const entries = await readDirectoryEntries(dirPath);

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;

    const filePath = path.join(dirPath, entry.name);
    await withLock(filePath, async () => {
      const session = await readSessionIfExists(filePath, { trashed });
      if (!session || session.pinnedFolderId !== folderId) return;
      session.pinnedFolderId = null;
      session.updatedAt = new Date().toISOString();
      await writeJson(filePath, session);
    });
  }
}

async function unpinFolderReferences(folderId) {
  const dateDirs = await listDateDirs();
  for (const dateDir of dateDirs) {
    await unpinFolderInDirectory(path.join(DATA_DIR, dateDir), folderId);
  }
  await unpinFolderInDirectory(TRASH_DIR, folderId, { trashed: true });
}

async function applyTrashSession(mutation) {
  const { sessionId, sourceDateDir } = mutation.payload;
  const sourceFile = path.join(DATA_DIR, sourceDateDir, `${sessionId}.json`);
  const trashFile = path.join(TRASH_DIR, `${sessionId}.json`);

  return withLock(sourceFile, async () => {
    const trashSession = await readSessionIfExists(trashFile, { expectedId: sessionId, trashed: true });
    let sourceSession = await readSessionIfExists(sourceFile, { expectedId: sessionId, trashed: false });

    if (!trashSession && !sourceSession) {
      throw storedDataError('mutation journal', `session ${sessionId} is missing from active and trash storage`);
    }

    if (!trashSession && sourceSession) {
      sourceSession = { ...sourceSession, deletedAt: mutation.startedAt };
      if (mutation.payload.detached) sourceSession.detached = mutation.payload.detached;
      await writeJson(trashFile, sourceSession);
      await checkpoint('trash-session:after-trash-write', mutation);
    }

    if (await unlinkDataFile(sourceFile, { missingOk: true })) {
      await checkpoint('trash-session:after-source-delete', mutation);
    }
    await clearActiveSessionIf(sessionId);
    await checkpoint('trash-session:after-state-clear', mutation);
  });
}

async function normalizeRestoredFolderReference(session) {
  return withLock(FOLDERS_FILE, async () => {
    if (session.pinnedFolderId && !(await folderExistsUnlocked(session.pinnedFolderId))) {
      session.pinnedFolderId = null;
    }
    return session;
  });
}

async function applyRestoreSession(mutation) {
  const { sessionId, restoreDate } = mutation.payload;
  const trashFile = path.join(TRASH_DIR, `${sessionId}.json`);
  const destinationFile = path.join(DATA_DIR, restoreDate, `${sessionId}.json`);

  return withLock(trashFile, async () =>
    withLock(destinationFile, async () => {
      const activeSession = await readSessionIfExists(destinationFile, { expectedId: sessionId, trashed: false });
      const trashSession = await readSessionIfExists(trashFile, { expectedId: sessionId, trashed: true });

      if (!activeSession && !trashSession) {
        throw storedDataError('mutation journal', `session ${sessionId} is missing from active and trash storage`);
      }

      let restored = activeSession;
      if (!restored && trashSession) {
        restored = await normalizeRestoredFolderReference({ ...trashSession });
        delete restored.deletedAt;
        restored.updatedAt = mutation.startedAt;
        await writeJson(destinationFile, restored);
        await checkpoint('restore-session:after-active-write', mutation);
      }

      if (await unlinkDataFile(trashFile, { missingOk: true })) {
        await checkpoint('restore-session:after-trash-delete', mutation);
      }

      return restored;
    })
  );
}

async function applyDeleteFolder(mutation) {
  const { folderId } = mutation.payload;
  await removeFolderRecord(folderId);
  await checkpoint('delete-folder:after-folder-delete', mutation);
  await unpinFolderReferences(folderId);
  await checkpoint('delete-folder:after-session-cleanup', mutation);
}

async function applyPermanentDeleteTrash(mutation) {
  const { sessionId } = mutation.payload;
  const trashFile = path.join(TRASH_DIR, `${sessionId}.json`);
  await withLock(trashFile, async () => {
    if (await unlinkDataFile(trashFile, { missingOk: true })) {
      await checkpoint('permanent-delete-trash:after-trash-delete', mutation);
    }
    await clearActiveSessionIf(sessionId);
    await checkpoint('permanent-delete-trash:after-state-clear', mutation);
  });
}

function sameCompactionPayload(left, right) {
  const leftVersion = left?.version === 2 ? 2 : 1;
  const rightVersion = right?.version === 2 ? 2 : 1;
  if (leftVersion !== rightVersion) return false;
  if (leftVersion === 2) {
    return (
      left?.requestId === right?.requestId &&
      left?.text === right?.text &&
      (left?.providerKey || '') === (right?.providerKey || '') &&
      JSON.stringify(left?.memory) === JSON.stringify(right?.memory) &&
      JSON.stringify(left?.snapshot) === JSON.stringify(right?.snapshot) &&
      left?.sourceMessageCount === right?.sourceMessageCount &&
      left?.throughMessageId === right?.throughMessageId
    );
  }
  return (
    left?.requestId === right?.requestId &&
    left?.text === right?.text &&
    (left?.providerKey || '') === (right?.providerKey || '') &&
    left?.sourceMessageCount === right?.sourceMessageCount &&
    left?.throughMessageId === right?.throughMessageId
  );
}

function compactionReplanError(code, message, details) {
  return appError(409, message, { code, action: 'replan', ...(details !== undefined ? { details } : {}) });
}

function compactionRequestPayloadMatches(stored, request) {
  if (!stored || stored.requestId !== request.requestId) return false;
  if ((stored.providerKey || '') !== (request.providerKey || '')) return false;
  if (request.version === 2) {
    if (stored.version !== 2) return false;
    return JSON.stringify(stored.memory) === JSON.stringify(request.memory);
  }
  if (stored.version === 2) return false;
  return stored.text === request.text;
}

function assertCompactionSnapshotMatchesParent(parent, snapshot) {
  const messages = Array.isArray(parent?.messages) ? parent.messages : [];
  const covered = snapshot?.coveredMessageCount;
  if (!Number.isInteger(covered) || covered < 1 || covered > messages.length) {
    throw storedDataError('mutation journal', 'compaction snapshot coverage is unavailable in the parent');
  }
  if (messages[covered - 1].id !== snapshot.lastCoveredMessageId) {
    throw storedDataError('mutation journal', 'compaction snapshot boundary does not match the parent');
  }
  let digest;
  try {
    digest = computeCoveredMessagesDigest(messages.slice(0, covered));
  } catch (error) {
    throw storedDataError('mutation journal', `compaction snapshot coverage is invalid: ${error.message}`);
  }
  if (digest !== snapshot.coveredDigest) {
    throw storedDataError('mutation journal', 'compaction snapshot digest does not match covered parent messages');
  }
  const cutoff = snapshot.plannedCutoff;
  if (
    !cutoff ||
    !Number.isInteger(cutoff.messageCount) ||
    cutoff.messageCount < covered ||
    cutoff.messageCount > messages.length ||
    messages[cutoff.messageCount - 1].id !== cutoff.lastMessageId
  ) {
    throw storedDataError('mutation journal', 'compaction snapshot planned cutoff does not match the parent');
  }
}

async function withOrderedLocks(filePaths, task) {
  const ordered = [...new Set(filePaths.map((filePath) => path.resolve(filePath)))].sort();
  const run = async (index) => {
    if (index >= ordered.length) return task();
    return withLock(ordered[index], () => run(index + 1));
  };
  return run(0);
}

function sessionLocation(found) {
  return found.trashed ? 'trash' : 'active';
}

function sessionFileForLocation(sessionId, location, dateDir) {
  return location === 'trash'
    ? path.join(TRASH_DIR, `${sessionId}.json`)
    : path.join(DATA_DIR, dateDir, `${sessionId}.json`);
}

async function readFoundSessionForLifecycle(found, sessionId) {
  return readSessionRecord(found.filePath, { expectedId: sessionId, trashed: found.trashed });
}

function addLocationPayload(payload, prefix, found) {
  payload[`${prefix}Location`] = sessionLocation(found);
  payload[`${prefix}DateDir`] = found.trashed ? null : found.dateDir;
}

async function prepareSessionMetadataPayload(sessionId, updates) {
  const targetFound = await findSessionFile(sessionId, true);
  if (!targetFound) throw appError(404, 'Session not found.');
  const target = await readFoundSessionForLifecycle(targetFound, sessionId);

  let parent = target;
  let parentFound = targetFound;
  let child = null;
  let childFound = null;

  if (target.kind === 'compacted') {
    if (updates.title !== undefined) {
      throw appError(409, 'Compacted session titles are derived from their parent session.');
    }
    parentFound = await findSessionFile(target.parentSessionId, true);
    if (!parentFound) throw storedDataError('session', 'compacted session parent is missing');
    parent = await readFoundSessionForLifecycle(parentFound, target.parentSessionId);
    if (parent.kind !== 'normal' || parent.compactedSessionId !== target.id) {
      throw storedDataError('session', 'compacted session relationship is inconsistent');
    }
    child = target;
    childFound = targetFound;
  } else if (target.compactedSessionId) {
    childFound = await findSessionFile(target.compactedSessionId, true);
    if (!childFound) throw storedDataError('session', 'compacted session child is missing');
    child = await readFoundSessionForLifecycle(childFound, target.compactedSessionId);
    if (child.kind !== 'compacted' || child.parentSessionId !== target.id) {
      throw storedDataError('session', 'compacted session relationship is inconsistent');
    }
  }

  if (updates.pinnedFolderId) {
    await withLock(FOLDERS_FILE, async () => {
      if (!(await folderExistsUnlocked(updates.pinnedFolderId))) throw appError(404, 'Folder not found.');
    });
  }

  const payload = {
    targetSessionId: target.id,
    parentSessionId: parent.id,
    childSessionId: child?.id || null,
    updates: { ...updates }
  };
  addLocationPayload(payload, 'parent', parentFound);
  if (childFound) addLocationPayload(payload, 'child', childFound);
  return payload;
}

async function applySyncSessionMetadata(mutation) {
  const {
    targetSessionId,
    parentSessionId,
    childSessionId,
    parentLocation,
    parentDateDir,
    childLocation,
    childDateDir,
    updates
  } = mutation.payload;
  const parentFile = sessionFileForLocation(parentSessionId, parentLocation, parentDateDir);
  const childFile = childSessionId ? sessionFileForLocation(childSessionId, childLocation, childDateDir) : null;

  return withOrderedLocks(childFile ? [parentFile, childFile] : [parentFile], async () => {
    const parent = await readSessionIfExists(parentFile, {
      expectedId: parentSessionId,
      trashed: parentLocation === 'trash'
    });
    if (!parent || parent.kind !== 'normal') {
      throw storedDataError('mutation journal', 'metadata parent session is missing or invalid');
    }

    let child = null;
    if (childSessionId) {
      child = await readSessionIfExists(childFile, {
        expectedId: childSessionId,
        trashed: childLocation === 'trash'
      });
      if (!child || child.kind !== 'compacted' || child.parentSessionId !== parent.id) {
        throw storedDataError('mutation journal', 'metadata compacted session relationship is inconsistent');
      }
      if (parent.compactedSessionId !== child.id) {
        throw storedDataError('mutation journal', 'metadata parent does not reference its compacted session');
      }
    }

    if (updates.title !== undefined) parent.title = updates.title;
    if (updates.aiName !== undefined) parent.aiName = updates.aiName;
    if (updates.pinnedFolderId !== undefined) parent.pinnedFolderId = updates.pinnedFolderId;
    parent.updatedAt = mutation.startedAt;
    await writeJson(parentFile, parent);
    await checkpoint('sync-session-metadata:after-parent-write', mutation);

    if (child) {
      child.title = compactedTitleFor(parent.title);
      child.aiName = parent.aiName;
      child.pinnedFolderId = parent.pinnedFolderId || null;
      child.updatedAt = mutation.startedAt;
      await writeJson(childFile, child);
      await checkpoint('sync-session-metadata:after-child-write', mutation);
    }

    return {
      session: targetSessionId === childSessionId ? child : parent,
      dateDir: targetSessionId === childSessionId ? childDateDir : parentDateDir,
      trashed: targetSessionId === childSessionId ? childLocation === 'trash' : parentLocation === 'trash'
    };
  });
}

async function prepareTrashMutationPlan(sessionId, sourceDateDir) {
  const sourceFile = path.join(DATA_DIR, sourceDateDir, `${sessionId}.json`);
  const target = await readSessionIfExists(sourceFile, { expectedId: sessionId, trashed: false });
  if (!target) throw appError(404, 'Session not found.');
  const existingTrash = await readSessionIfExists(path.join(TRASH_DIR, `${sessionId}.json`), {
    expectedId: sessionId,
    trashed: true
  });
  if (existingTrash) throw appError(409, 'Session already exists in trash.');

  if (target.kind === 'normal' && !target.compactedSessionId) {
    return { type: 'trash-session', payload: { sessionId, sourceDateDir } };
  }

  if (target.kind === 'normal') {
    const childFound = await findSessionFile(target.compactedSessionId, true);
    if (!childFound) throw storedDataError('session', 'compacted session child is missing');
    const child = await readFoundSessionForLifecycle(childFound, target.compactedSessionId);
    if (child.kind !== 'compacted' || child.parentSessionId !== target.id) {
      throw storedDataError('session', 'compacted session relationship is inconsistent');
    }
    if (!childFound.trashed) {
      const childTrash = await readSessionIfExists(path.join(TRASH_DIR, `${child.id}.json`), {
        expectedId: child.id,
        trashed: true
      });
      if (childTrash) throw appError(409, 'Compacted session already exists in trash.');
    }
    const payload = {
      action: 'trash-pair',
      parentSessionId: target.id,
      childSessionId: child.id
    };
    addLocationPayload(payload, 'parent', { trashed: false, dateDir: sourceDateDir });
    addLocationPayload(payload, 'child', childFound);
    return { type: 'compacted-session-lifecycle', payload };
  }

  const parentFound = await findSessionFile(target.parentSessionId, true);
  if (!parentFound) throw storedDataError('session', 'compacted session parent is missing');
  const parent = await readFoundSessionForLifecycle(parentFound, target.parentSessionId);
  if (parent.kind !== 'normal' || parent.compactedSessionId !== target.id) {
    throw storedDataError('session', 'compacted session relationship is inconsistent');
  }
  const payload = {
    action: 'trash-child',
    detached: detachEvidence(parent, target),
    parentSessionId: parent.id,
    childSessionId: target.id
  };
  addLocationPayload(payload, 'parent', parentFound);
  addLocationPayload(payload, 'child', { trashed: false, dateDir: sourceDateDir });
  return { type: 'compacted-session-lifecycle', payload };
}

function restoreDateForSession(session) {
  return dateFolderName(new Date(session.createdAt));
}

async function prepareRestoreMutationPlan(sessionId) {
  const trashFile = path.join(TRASH_DIR, `${sessionId}.json`);
  const target = await readSessionIfExists(trashFile, { expectedId: sessionId, trashed: true });
  if (!target) throw appError(404, 'Trashed session not found.');
  if (await findSessionFile(sessionId)) throw appError(409, 'Session already exists outside trash.');

  if (target.kind === 'normal' && !target.compactedSessionId) {
    return {
      type: 'restore-session',
      payload: { sessionId, restoreDate: restoreDateForSession(target) }
    };
  }

  if (target.kind === 'normal') {
    const childFound = await findSessionFile(target.compactedSessionId, true);
    if (!childFound) throw storedDataError('session', 'compacted session child is missing');
    const child = await readFoundSessionForLifecycle(childFound, target.compactedSessionId);
    if (child.kind !== 'compacted' || child.parentSessionId !== target.id) {
      throw storedDataError('session', 'compacted session relationship is inconsistent');
    }
    if (!childFound.trashed) {
      return {
        type: 'restore-session',
        payload: { sessionId, restoreDate: restoreDateForSession(target) }
      };
    }
    return {
      type: 'compacted-session-lifecycle',
      payload: {
        action: 'restore-pair',
        requestedSessionId: target.id,
        parentSessionId: target.id,
        childSessionId: child.id,
        parentRestoreDate: restoreDateForSession(target),
        childRestoreDate: restoreDateForSession(child)
      }
    };
  }

  const parentFound = await findSessionFile(target.parentSessionId, true);
  if (!parentFound) throw appError(409, 'Cannot restore compacted session because its parent is missing.');
  const parent = await readFoundSessionForLifecycle(parentFound, target.parentSessionId);
  if (parent.kind !== 'normal') throw storedDataError('session', 'compacted session parent is invalid');

  if (parentFound.trashed) {
    if (parent.compactedSessionId !== target.id) {
      throw appError(409, 'Cannot restore compacted session because its parent no longer references it.');
    }
    return {
      type: 'compacted-session-lifecycle',
      payload: {
        action: 'restore-pair',
        requestedSessionId: target.id,
        parentSessionId: parent.id,
        childSessionId: target.id,
        parentRestoreDate: restoreDateForSession(parent),
        childRestoreDate: restoreDateForSession(target)
      }
    };
  }

  if (parent.compactedSessionId && parent.compactedSessionId !== target.id) {
    throw appError(409, 'Parent session already has a different compacted session.');
  }
  // Fail before journaling if the trash file contains independent content.
  reconcileDetachedChild(parent, structuredClone(target), new Date().toISOString());
  const payload = {
    action: 'restore-child',
    requestedSessionId: target.id,
    parentSessionId: parent.id,
    childSessionId: target.id,
    childRestoreDate: restoreDateForSession(target)
  };
  addLocationPayload(payload, 'parent', parentFound);
  return { type: 'compacted-session-lifecycle', payload };
}

async function preparePermanentDeleteMutationPlan(sessionId) {
  const trashFile = path.join(TRASH_DIR, `${sessionId}.json`);
  const target = await readSessionIfExists(trashFile, { expectedId: sessionId, trashed: true });
  if (!target) throw appError(404, 'Trashed session not found.');

  if (target.kind === 'normal' && !target.compactedSessionId) {
    return { type: 'permanent-delete-trash', payload: { sessionId } };
  }

  if (target.kind === 'normal') {
    const childFound = await findSessionFile(target.compactedSessionId, true);
    if (!childFound) return { type: 'permanent-delete-trash', payload: { sessionId } };
    if (!childFound.trashed) {
      throw appError(409, 'Cannot permanently delete a parent while its compacted session is active.');
    }
    const child = await readFoundSessionForLifecycle(childFound, target.compactedSessionId);
    if (child.kind !== 'compacted' || child.parentSessionId !== target.id) {
      throw storedDataError('session', 'compacted session relationship is inconsistent');
    }
    return {
      type: 'compacted-session-lifecycle',
      payload: {
        action: 'delete-pair',
        parentSessionId: target.id,
        childSessionId: child.id
      }
    };
  }

  const parentFound = await findSessionFile(target.parentSessionId, true);
  const payload = {
    action: 'delete-child',
    parentSessionId: target.parentSessionId,
    childSessionId: target.id
  };
  if (parentFound) {
    const parent = await readFoundSessionForLifecycle(parentFound, target.parentSessionId);
    if (parent.kind !== 'normal') throw storedDataError('session', 'compacted session parent is invalid');
    if (parent.compactedSessionId === target.id) addLocationPayload(payload, 'parent', parentFound);
  }
  return { type: 'compacted-session-lifecycle', payload };
}

async function syncCompactedChildMetadata(parent, child, childFile, mutation) {
  child.title = compactedTitleFor(parent.title);
  child.aiName = parent.aiName;
  child.pinnedFolderId = parent.pinnedFolderId || null;
  child.updatedAt = mutation.startedAt;
  await writeJson(childFile, child);
}

async function applyCompactedSessionLifecycle(mutation) {
  const payload = mutation.payload;
  const { action, parentSessionId, childSessionId } = payload;

  if (action === 'trash-pair') {
    await applyTrashSession({
      ...mutation,
      payload: { sessionId: parentSessionId, sourceDateDir: payload.parentDateDir }
    });
    await checkpoint('compacted-lifecycle:after-parent-trash', mutation);
    if (payload.childLocation === 'active') {
      await applyTrashSession({
        ...mutation,
        payload: { sessionId: childSessionId, sourceDateDir: payload.childDateDir }
      });
    }
    await checkpoint('compacted-lifecycle:after-child-trash', mutation);
    return;
  }

  if (action === 'trash-child') {
    await applyTrashSession({
      ...mutation,
      payload: { sessionId: childSessionId, sourceDateDir: payload.childDateDir, detached: payload.detached }
    });
    await checkpoint('compacted-lifecycle:after-child-trash', mutation);
    const parentFile = sessionFileForLocation(parentSessionId, payload.parentLocation, payload.parentDateDir);
    await withLock(parentFile, async () => {
      const parent = await readSessionIfExists(parentFile, {
        expectedId: parentSessionId,
        trashed: payload.parentLocation === 'trash'
      });
      if (!parent) throw storedDataError('mutation journal', 'compacted session parent is missing');
      if (parent.compactedSessionId === childSessionId) {
        parent.compactedSessionId = null;
        parent.updatedAt = mutation.startedAt;
        await writeJson(parentFile, parent);
      }
    });
    await checkpoint('compacted-lifecycle:after-parent-detach', mutation);
    return;
  }

  if (action === 'restore-pair') {
    await applyRestoreSession({
      ...mutation,
      payload: { sessionId: parentSessionId, restoreDate: payload.parentRestoreDate }
    });
    await checkpoint('compacted-lifecycle:after-parent-restore', mutation);

    await applyRestoreSession({
      ...mutation,
      payload: { sessionId: childSessionId, restoreDate: payload.childRestoreDate }
    });
    await checkpoint('compacted-lifecycle:after-child-restore', mutation);

    const parentFile = path.join(DATA_DIR, payload.parentRestoreDate, `${parentSessionId}.json`);
    const childFile = path.join(DATA_DIR, payload.childRestoreDate, `${childSessionId}.json`);
    const restoredTarget = await withOrderedLocks([parentFile, childFile], async () => {
      const storedParent = await readSessionIfExists(parentFile, { expectedId: parentSessionId, trashed: false });
      const storedChild = await readSessionIfExists(childFile, { expectedId: childSessionId, trashed: false });
      if (!storedParent || !storedChild) {
        throw storedDataError('mutation journal', 'restored compacted pair is incomplete');
      }
      storedParent.compactedSessionId = childSessionId;
      storedParent.updatedAt = mutation.startedAt;
      await writeJson(parentFile, storedParent);
      await syncCompactedChildMetadata(storedParent, storedChild, childFile, mutation);
      return payload.requestedSessionId === childSessionId ? storedChild : storedParent;
    });
    await checkpoint('compacted-lifecycle:after-pair-sync', mutation);
    return restoredTarget;
  }

  if (action === 'restore-child') {
    await applyRestoreSession({
      ...mutation,
      payload: { sessionId: childSessionId, restoreDate: payload.childRestoreDate }
    });
    await checkpoint('compacted-lifecycle:after-child-restore', mutation);
    const parentFile = sessionFileForLocation(parentSessionId, payload.parentLocation, payload.parentDateDir);
    const childFile = path.join(DATA_DIR, payload.childRestoreDate, `${childSessionId}.json`);
    return withOrderedLocks([parentFile, childFile], async () => {
      const parent = await readSessionIfExists(parentFile, { expectedId: parentSessionId, trashed: false });
      const child = await readSessionIfExists(childFile, { expectedId: childSessionId, trashed: false });
      if (!parent || !child) throw storedDataError('mutation journal', 'restored compacted relationship is incomplete');
      if (parent.compactedSessionId && parent.compactedSessionId !== childSessionId) {
        throw storedDataError('mutation journal', 'parent references a different compacted session');
      }
      reconcileDetachedChild(parent, child, mutation.startedAt);
      parent.compactedSessionId = childSessionId;
      parent.updatedAt = mutation.startedAt;
      await writeJson(parentFile, parent);
      await syncCompactedChildMetadata(parent, child, childFile, mutation);
      await checkpoint('compacted-lifecycle:after-parent-reattach', mutation);
      return child;
    });
  }

  if (action === 'delete-pair') {
    await applyPermanentDeleteTrash({ ...mutation, payload: { sessionId: childSessionId } });
    await checkpoint('compacted-lifecycle:after-child-delete', mutation);
    await applyPermanentDeleteTrash({ ...mutation, payload: { sessionId: parentSessionId } });
    await checkpoint('compacted-lifecycle:after-parent-delete', mutation);
    return;
  }

  if (action === 'delete-child') {
    await applyPermanentDeleteTrash({ ...mutation, payload: { sessionId: childSessionId } });
    await checkpoint('compacted-lifecycle:after-child-delete', mutation);
    if (payload.parentLocation) {
      const parentFile = sessionFileForLocation(parentSessionId, payload.parentLocation, payload.parentDateDir);
      await withLock(parentFile, async () => {
        const parent = await readSessionIfExists(parentFile, {
          expectedId: parentSessionId,
          trashed: payload.parentLocation === 'trash'
        });
        if (parent?.compactedSessionId === childSessionId) {
          parent.compactedSessionId = null;
          parent.updatedAt = mutation.startedAt;
          await writeJson(parentFile, parent);
        }
      });
    }
    await checkpoint('compacted-lifecycle:after-parent-detach', mutation);
    return;
  }

  throw storedDataError('mutation journal', `unsupported compacted lifecycle action ${action}`);
}

function nextMessageSender(messages) {
  const lastSender = messages.at(-1)?.sender;
  if (lastSender === 'me') return 'bot';
  if (lastSender === 'bot') return 'me';
  return 'me';
}

function cloneMessage(message) {
  return { ...message };
}

function ensureMirroredMessage(session, message) {
  const idempotencyKey = message.clientIdempotencyKey;
  const existing = idempotencyKey
    ? session.messages.find((item) => item.clientIdempotencyKey === idempotencyKey)
    : session.messages.find((item) => item.id === message.id);

  if (existing) {
    if (existing.id !== message.id) {
      throw storedDataError('mutation journal', `message ${message.id} conflicts with an existing mirrored message`);
    }
    if (message.clientIdempotencyFingerprint) {
      if (
        existing.clientIdempotencyFingerprint &&
        existing.clientIdempotencyFingerprint !== message.clientIdempotencyFingerprint
      ) {
        throw storedDataError('mutation journal', `message ${message.id} has a conflicting idempotency fingerprint`);
      }
      if (!existing.clientIdempotencyFingerprint) {
        existing.clientIdempotencyFingerprint = message.clientIdempotencyFingerprint;
        return { message: existing, changed: true };
      }
    } else if (
      existing.sender !== message.sender ||
      existing.text !== message.text ||
      existing.createdAt !== message.createdAt ||
      (existing.source || '') !== (message.source || '') ||
      (existing.providerKey || '') !== (message.providerKey || '')
    ) {
      throw storedDataError('mutation journal', `message ${message.id} conflicts with stored message data`);
    }
    return { message: existing, changed: false };
  }

  if (session.messages.some((item) => item.id === message.id)) {
    throw storedDataError('mutation journal', `message id ${message.id} is already used by another message`);
  }

  const appended = cloneMessage(message);
  session.messages.push(appended);
  return { message: appended, changed: true };
}

async function applyMirrorCompactedMessage(mutation) {
  const { parentSessionId, childSessionId, parentDateDir, childDateDir, message, mirrorToChild, created } =
    mutation.payload;
  const parentFile = path.join(DATA_DIR, parentDateDir, `${parentSessionId}.json`);
  const childFile = path.join(DATA_DIR, childDateDir, `${childSessionId}.json`);

  return withOrderedLocks([parentFile, childFile], async () => {
    const parent = await readSessionIfExists(parentFile, { expectedId: parentSessionId, trashed: false });
    const child = await readSessionIfExists(childFile, { expectedId: childSessionId, trashed: false });
    if (!parent || parent.kind !== 'normal' || parent.compactedSessionId !== childSessionId) {
      throw storedDataError('mutation journal', 'mirrored message parent relationship is inconsistent');
    }
    if (!child || child.kind !== 'compacted' || child.parentSessionId !== parentSessionId) {
      throw storedDataError('mutation journal', 'mirrored message child relationship is inconsistent');
    }

    const parentResult = ensureMirroredMessage(parent, message);
    if (parentResult.changed) {
      parent.updatedAt = mutation.startedAt;
      await writeJson(parentFile, parent);
      await checkpoint('mirror-compacted-message:after-parent-write', mutation);
    }

    let responseMessage = parentResult.message;
    if (mirrorToChild) {
      const childResult = ensureMirroredMessage(child, message);
      responseMessage = childResult.message;
      if (childResult.changed) {
        child.updatedAt = mutation.startedAt;
        await writeJson(childFile, child);
        await checkpoint('mirror-compacted-message:after-child-write', mutation);
      }
    }

    return { message: responseMessage, created };
  });
}

function rememberDeletedKey(parent, messageId) {
  const key = parent.messages.find((item) => item.id === messageId)?.clientIdempotencyKey;
  if (!key) return;
  parent.deletedMessageKeys ??= [];
  parent.deletedMessageKeys.push(recordDigest(key));
}

function findIdempotentMessage(session, idempotencyKey) {
  if (!idempotencyKey) return null;
  return session.messages.find((message) => message.clientIdempotencyKey === idempotencyKey) || null;
}

function isMessageAtOrBeforeCompactionBoundary(parent, child, messageId) {
  const boundary = compactedBoundaryIndex(parent, child);
  if (boundary === null) {
    if (child.compaction.invalidatedAt) return true;
    throw storedDataError('session', 'compacted session boundary message is missing from its parent');
  }
  const messageIndex = parent.messages.findIndex((message) => message.id === messageId);
  if (messageIndex < 0) return false;
  return messageIndex < boundary;
}

async function resolveActivePairForMutation(sessionId) {
  const targetFound = await findSessionFile(sessionId);
  if (!targetFound) throw appError(404, 'Session not found.');
  const target = await readSessionRecord(targetFound.filePath, { expectedId: sessionId });

  if (target.kind === 'compacted') {
    const parentFound = await findSessionFile(target.parentSessionId);
    if (!parentFound) throw storedDataError('session', 'compacted session parent is missing');
    const parent = await readSessionRecord(parentFound.filePath, { expectedId: target.parentSessionId });
    if (parent.kind !== 'normal' || parent.compactedSessionId !== target.id) {
      throw storedDataError('session', 'compacted session relationship is inconsistent');
    }
    return { targetIsChild: true, parent, parentFound, child: target, childFound: targetFound };
  }

  if (!target.compactedSessionId) {
    return { single: true, target, targetFound };
  }

  const childFound = await findSessionFile(target.compactedSessionId, true);
  if (!childFound) throw storedDataError('session', 'compacted session child is missing');
  if (childFound.trashed) throw appError(409, 'Compacted session is currently in trash.');
  const child = await readSessionRecord(childFound.filePath, { expectedId: target.compactedSessionId });
  if (child.kind !== 'compacted' || child.parentSessionId !== target.id) {
    throw storedDataError('session', 'compacted session relationship is inconsistent');
  }
  return { targetIsChild: false, parent: target, parentFound: targetFound, child, childFound };
}

function buildNewMessage(request, sender, now) {
  const message = {
    id: id('msg'),
    sender,
    text: request.text,
    createdAt: now
  };
  if (request.idempotencyKey) {
    message.clientIdempotencyKey = request.idempotencyKey;
    message.clientIdempotencyFingerprint = request.idempotencyFingerprint;
  }
  if (request.source) message.source = request.source;
  if (request.providerKey) message.providerKey = request.providerKey;
  return message;
}

function prepareMirroredMessageForPair(pair, request) {
  const { parent, parentFound, child, childFound, targetIsChild } = pair;
  const childExisting = findIdempotentMessage(child, request.idempotencyKey);
  const parentExisting = findIdempotentMessage(parent, request.idempotencyKey);
  let childFingerprintAdded = false;
  let parentFingerprintAdded = false;

  if (request.idempotencyKey) {
    if (childExisting) {
      childFingerprintAdded = bindExistingMessageToPayload(
        childExisting,
        request.idempotencyPayload,
        request.idempotencyFingerprint
      );
    }
    if (parentExisting) {
      parentFingerprintAdded = bindExistingMessageToPayload(
        parentExisting,
        request.idempotencyPayload,
        request.idempotencyFingerprint
      );
    }
    if (childExisting && parentExisting && childExisting.id !== parentExisting.id) {
      throw storedDataError('session', 'mirrored idempotency key points to different parent and child messages');
    }
  }

  if (parentExisting && !childExisting && isMessageAtOrBeforeCompactionBoundary(parent, child, parentExisting.id)) {
    if (!parentFingerprintAdded) return { result: { message: parentExisting, created: false } };
    return {
      payload: {
        parentSessionId: parent.id,
        childSessionId: child.id,
        parentDateDir: parentFound.dateDir,
        childDateDir: childFound.dateDir,
        message: cloneMessage(parentExisting),
        mirrorToChild: false,
        created: false
      }
    };
  }

  if (childExisting || parentExisting) {
    const existing = childExisting || parentExisting;
    if (childExisting && parentExisting && !childFingerprintAdded && !parentFingerprintAdded) {
      return { result: { message: existing, created: false } };
    }
    return {
      payload: {
        parentSessionId: parent.id,
        childSessionId: child.id,
        parentDateDir: parentFound.dateDir,
        childDateDir: childFound.dateDir,
        message: cloneMessage(existing),
        mirrorToChild: true,
        created: false
      }
    };
  }

  const now = new Date().toISOString();
  const targetMessages = targetIsChild ? child.messages : parent.messages;
  const message = buildNewMessage(request, request.sender || nextMessageSender(targetMessages), now);
  return {
    payload: {
      parentSessionId: parent.id,
      childSessionId: child.id,
      parentDateDir: parentFound.dateDir,
      childDateDir: childFound.dateDir,
      message,
      mirrorToChild: true,
      created: true
    }
  };
}

async function addSessionMessageRecoverably(sessionId, request) {
  await ensureBaseFiles();
  return withLock(GLOBAL_MUTATION_LOCK, async () => {
    await recoverPendingMutationUnlocked();
    const resolved = await resolveActivePairForMutation(sessionId);

    const archive = resolved.single ? resolved.target : resolved.parent;
    if (request.idempotencyKey && archive.deletedMessageKeys?.includes(recordDigest(request.idempotencyKey))) {
      throw appError(409, 'This message was deleted. Use a new key for a new message.', { code: 'message_deleted' });
    }
    if (resolved.single) {
      const session = resolved.target;
      if (request.idempotencyKey) {
        const existing = session.messages.find((item) => item.clientIdempotencyKey === request.idempotencyKey);
        if (existing) {
          const fingerprintAdded = bindExistingMessageToPayload(
            existing,
            request.idempotencyPayload,
            request.idempotencyFingerprint
          );
          if (fingerprintAdded) {
            session.updatedAt = new Date().toISOString();
            await writeJson(resolved.targetFound.filePath, session);
          }
          return { message: existing, created: false };
        }
      }
      const now = new Date().toISOString();
      const nextMessage = buildNewMessage(request, request.sender || nextMessageSender(session.messages), now);
      session.messages.push(nextMessage);
      session.updatedAt = now;
      await writeJson(resolved.targetFound.filePath, session);
      return { message: nextMessage, created: true };
    }

    if (request.idempotencyKey) assertConsistentCopies(resolved.parent, resolved.child);
    const prepared = prepareMirroredMessageForPair(resolved, request);
    if (prepared.result) return prepared.result;

    const mutation = validateMutationJournal({
      journalVersion: JOURNAL_VERSION,
      schemaVersion: CURRENT_SCHEMA_VERSION,
      type: 'mirror-compacted-message',
      startedAt: new Date().toISOString(),
      payload: prepared.payload
    });
    await writeJson(MUTATION_JOURNAL_FILE, mutation);
    await checkpoint('mirror-compacted-message:after-journal-write', mutation);
    const result = await applyMirrorCompactedMessage(mutation);
    await removeJournal();
    return result;
  });
}

async function addCompactedSessionMessageRecoverably(sessionId, request) {
  return addSessionMessageRecoverably(sessionId, request);
}

function invalidateChildSummary(child, payload, startedAt) {
  if (!payload.invalidatesSummary) return false;
  let changed = false;
  if (!child.compaction.invalidatedAt) {
    child.compaction.invalidatedAt = startedAt;
    changed = true;
  }
  if (payload.invalidatedReason && child.compaction.invalidatedReason !== payload.invalidatedReason) {
    child.compaction.invalidatedReason = payload.invalidatedReason;
    changed = true;
  }
  if (changed) child.updatedAt = startedAt;
  return changed;
}

async function applyUpdateSessionMessage(mutation) {
  const { parentSessionId, childSessionId, parentDateDir, childDateDir, messageId, text, sender } = mutation.payload;
  const parentFile = path.join(DATA_DIR, parentDateDir, `${parentSessionId}.json`);
  const childFile = path.join(DATA_DIR, childDateDir, `${childSessionId}.json`);

  return withOrderedLocks([parentFile, childFile], async () => {
    const parent = await readSessionIfExists(parentFile, { expectedId: parentSessionId, trashed: false });
    const child = await readSessionIfExists(childFile, { expectedId: childSessionId, trashed: false });
    if (!parent || parent.kind !== 'normal' || parent.compactedSessionId !== childSessionId) {
      throw storedDataError('mutation journal', 'message update parent relationship is inconsistent');
    }
    if (!child || child.kind !== 'compacted' || child.parentSessionId !== parentSessionId) {
      throw storedDataError('mutation journal', 'message update child relationship is inconsistent');
    }

    let responseMessage = null;
    const parentMessage = parent.messages.find((message) => message.id === messageId);
    const childMessage = child.messages.find((message) => message.id === messageId);
    if (!parentMessage && !childMessage) {
      throw storedDataError('mutation journal', `message ${messageId} is missing during update recovery`);
    }

    if (parentMessage) {
      parentMessage.text = text;
      if (sender !== undefined) parentMessage.sender = sender;
      parentMessage.updatedAt = mutation.startedAt;
      parent.updatedAt = mutation.startedAt;
      responseMessage = parentMessage;
      await writeJson(parentFile, parent);
      await checkpoint('update-session-message:after-parent-write', mutation);
    }

    let childChanged = invalidateChildSummary(child, mutation.payload, mutation.startedAt);
    if (childMessage) {
      childMessage.text = text;
      if (sender !== undefined) childMessage.sender = sender;
      childMessage.updatedAt = mutation.startedAt;
      child.updatedAt = mutation.startedAt;
      responseMessage = responseMessage || childMessage;
      childChanged = true;
    }
    if (childChanged) {
      await writeJson(childFile, child);
      await checkpoint('update-session-message:after-child-write', mutation);
    }

    return responseMessage;
  });
}

async function applyDeleteSessionMessage(mutation) {
  const { parentSessionId, childSessionId, parentDateDir, childDateDir, messageId } = mutation.payload;
  const parentFile = path.join(DATA_DIR, parentDateDir, `${parentSessionId}.json`);
  const childFile = path.join(DATA_DIR, childDateDir, `${childSessionId}.json`);

  return withOrderedLocks([parentFile, childFile], async () => {
    const parent = await readSessionIfExists(parentFile, { expectedId: parentSessionId, trashed: false });
    const child = await readSessionIfExists(childFile, { expectedId: childSessionId, trashed: false });
    if (!parent || parent.kind !== 'normal' || parent.compactedSessionId !== childSessionId) {
      throw storedDataError('mutation journal', 'message delete parent relationship is inconsistent');
    }
    if (!child || child.kind !== 'compacted' || child.parentSessionId !== parentSessionId) {
      throw storedDataError('mutation journal', 'message delete child relationship is inconsistent');
    }

    rememberDeletedKey(parent, messageId);
    const parentBefore = parent.messages.length;
    parent.messages = parent.messages.filter((message) => message.id !== messageId);
    if (parent.messages.length !== parentBefore) {
      parent.updatedAt = mutation.startedAt;
      await writeJson(parentFile, parent);
      await checkpoint('delete-session-message:after-parent-write', mutation);
    }

    const childBefore = child.messages.length;
    child.messages = child.messages.filter((message) => message.id !== messageId);
    let childChanged = child.messages.length !== childBefore;
    if (childChanged) child.updatedAt = mutation.startedAt;
    if (invalidateChildSummary(child, mutation.payload, mutation.startedAt)) childChanged = true;
    if (childChanged) {
      await writeJson(childFile, child);
      await checkpoint('delete-session-message:after-child-write', mutation);
    }
  });
}

async function preparePairedMessageUpdate(sessionId, messageId, updates) {
  const resolved = await resolveActivePairForMutation(sessionId);
  if (resolved.single) return { single: true, resolved };
  const { parent, parentFound, child, childFound, targetIsChild } = resolved;
  assertConsistentCopies(parent, child);
  const target = targetIsChild ? child : parent;
  if (!target.messages.some((message) => message.id === messageId)) {
    throw appError(404, 'Message not found.');
  }
  const parentIndex = parent.messages.findIndex((message) => message.id === messageId);
  const boundary = compactedBoundaryIndex(parent, child);
  const invalidatesSummary = parentIndex >= 0 && boundary !== null && parentIndex < boundary;
  return {
    single: false,
    payload: {
      parentSessionId: parent.id,
      childSessionId: child.id,
      parentDateDir: parentFound.dateDir,
      childDateDir: childFound.dateDir,
      messageId,
      text: updates.text,
      ...(updates.sender ? { sender: updates.sender } : {}),
      invalidatesSummary,
      ...(invalidatesSummary ? { invalidatedReason: 'prefix-edited' } : {})
    }
  };
}

async function preparePairedMessageDelete(sessionId, messageId) {
  const resolved = await resolveActivePairForMutation(sessionId);
  if (resolved.single) return { single: true, resolved };
  const { parent, parentFound, child, childFound, targetIsChild } = resolved;
  assertConsistentCopies(parent, child);
  const target = targetIsChild ? child : parent;
  if (!target.messages.some((message) => message.id === messageId)) {
    throw appError(404, 'Message not found.');
  }
  const parentIndex = parent.messages.findIndex((message) => message.id === messageId);
  const boundary = compactedBoundaryIndex(parent, child);
  const invalidatesSummary = parentIndex >= 0 && boundary !== null && parentIndex < boundary;
  return {
    single: false,
    payload: {
      parentSessionId: parent.id,
      childSessionId: child.id,
      parentDateDir: parentFound.dateDir,
      childDateDir: childFound.dateDir,
      messageId,
      invalidatesSummary,
      ...(invalidatesSummary ? { invalidatedReason: 'prefix-deleted' } : {})
    }
  };
}

async function updateSessionMessageRecoverably(sessionId, messageId, updates) {
  await ensureBaseFiles();
  return withLock(GLOBAL_MUTATION_LOCK, async () => {
    await recoverPendingMutationUnlocked();
    const prepared = await preparePairedMessageUpdate(sessionId, messageId, updates);
    if (prepared.single) {
      const { target, targetFound } = prepared.resolved;
      const existing = target.messages.find((message) => message.id === messageId);
      if (!existing) throw appError(404, 'Message not found.');
      existing.text = updates.text;
      if (updates.sender) existing.sender = updates.sender;
      const now = new Date().toISOString();
      existing.updatedAt = now;
      target.updatedAt = now;
      await writeJson(targetFound.filePath, target);
      return existing;
    }

    const mutation = validateMutationJournal({
      journalVersion: JOURNAL_VERSION,
      schemaVersion: CURRENT_SCHEMA_VERSION,
      type: 'update-session-message',
      startedAt: new Date().toISOString(),
      payload: prepared.payload
    });
    await writeJson(MUTATION_JOURNAL_FILE, mutation);
    await checkpoint('update-session-message:after-journal-write', mutation);
    const result = await applyUpdateSessionMessage(mutation);
    await removeJournal();
    return result;
  });
}

async function deleteSessionMessageRecoverably(sessionId, messageId) {
  await ensureBaseFiles();
  return withLock(GLOBAL_MUTATION_LOCK, async () => {
    await recoverPendingMutationUnlocked();
    const prepared = await preparePairedMessageDelete(sessionId, messageId);
    if (prepared.single) {
      const { target, targetFound } = prepared.resolved;
      rememberDeletedKey(target, messageId);
      const originalLength = target.messages.length;
      target.messages = target.messages.filter((message) => message.id !== messageId);
      if (target.messages.length === originalLength) throw appError(404, 'Message not found.');
      target.updatedAt = new Date().toISOString();
      await writeJson(targetFound.filePath, target);
      return;
    }

    const mutation = validateMutationJournal({
      journalVersion: JOURNAL_VERSION,
      schemaVersion: CURRENT_SCHEMA_VERSION,
      type: 'delete-session-message',
      startedAt: new Date().toISOString(),
      payload: prepared.payload
    });
    await writeJson(MUTATION_JOURNAL_FILE, mutation);
    await checkpoint('delete-session-message:after-journal-write', mutation);
    await applyDeleteSessionMessage(mutation);
    await removeJournal();
  });
}

async function applyUpsertCompaction(mutation) {
  const { parentSessionId, childSessionId, parentDateDir, childDateDir, compaction } = mutation.payload;
  const parentFile = path.join(DATA_DIR, parentDateDir, `${parentSessionId}.json`);
  const childFile = path.join(DATA_DIR, childDateDir, `${childSessionId}.json`);

  return withOrderedLocks([parentFile, childFile], async () => {
    const parent = await readSessionIfExists(parentFile, { expectedId: parentSessionId, trashed: false });
    if (!parent) throw storedDataError('mutation journal', `parent session ${parentSessionId} is missing`);
    if (parent.kind !== 'normal') {
      throw storedDataError('mutation journal', `parent session ${parentSessionId} is not a normal session`);
    }
    if (parent.compactedSessionId && parent.compactedSessionId !== childSessionId) {
      throw storedDataError(
        'mutation journal',
        `parent session ${parentSessionId} references a different compacted session`
      );
    }

    let child = await readSessionIfExists(childFile, { expectedId: childSessionId, trashed: false });
    const created = !child;
    let replaced = false;

    if (compaction.version === 2) {
      if (child) {
        if (child.kind !== 'compacted' || child.parentSessionId !== parentSessionId) {
          throw storedDataError(
            'mutation journal',
            `compacted session ${childSessionId} has an inconsistent parent relationship`
          );
        }
        if (child.compaction?.requestId === compaction.requestId) {
          if (!sameCompactionPayload(child.compaction, compaction)) {
            throw storedDataError(
              'mutation journal',
              `compaction request ${compaction.requestId} conflicts with stored data`
            );
          }
          // An identical retry must not reset newer child state. Recovery after
          // a child write still completes the missing parent link.
          if (parent.compactedSessionId !== childSessionId) {
            parent.compactedSessionId = childSessionId;
            parent.updatedAt = mutation.startedAt;
            await writeJson(parentFile, parent);
            await checkpoint('upsert-compaction:after-parent-write', mutation);
          }
          return { session: child, dateDir: childDateDir, created: false, replaced: false };
        }
        replaced = true;
      }

      assertCompactionSnapshotMatchesParent(parent, compaction.snapshot);
      const createdAt = mutation.startedAt;
      const base = child || {
        schemaVersion: CURRENT_SESSION_SCHEMA_VERSION,
        id: childSessionId,
        createdAt: mutation.startedAt
      };
      const desiredChild = {
        ...base,
        id: childSessionId,
        schemaVersion: base.schemaVersion ?? CURRENT_SESSION_SCHEMA_VERSION,
        title: compactedTitleFor(parent.title),
        aiName: parent.aiName,
        createdAt: base.createdAt,
        updatedAt: mutation.startedAt,
        pinnedFolderId: parent.pinnedFolderId || null,
        kind: 'compacted',
        parentSessionId,
        compaction: { ...compaction, createdAt },
        messages: suffixMessagesForCoverage(parent, compaction.snapshot.coveredMessageCount)
      };
      if (mutation.payload.conflictBackup) {
        const digest = mutation.payload.conflictBackup;
        if (recordDigest(child) !== digest) throw appError(409, 'Conflicting child changed before backup.');
        const backup = path.join(DATA_DIR, '.compaction-conflicts', childSessionId + '-' + digest.slice(7) + '.json');
        await writeJson(backup, child);
      }
      await writeJson(childFile, desiredChild);
      await checkpoint('upsert-compaction:after-child-write', mutation);
      child = desiredChild;

      if (parent.compactedSessionId !== childSessionId) {
        parent.compactedSessionId = childSessionId;
        parent.updatedAt = mutation.startedAt;
        await writeJson(parentFile, parent);
        await checkpoint('upsert-compaction:after-parent-write', mutation);
      }

      return { session: child, dateDir: childDateDir, created, replaced };
    }

    if (child) {
      if (child.kind !== 'compacted' || child.parentSessionId !== parentSessionId) {
        throw storedDataError(
          'mutation journal',
          `compacted session ${childSessionId} has an inconsistent parent relationship`
        );
      }

      if (child.compaction?.requestId === compaction.requestId) {
        if (!sameCompactionPayload(child.compaction, compaction)) {
          throw storedDataError(
            'mutation journal',
            `compaction request ${compaction.requestId} conflicts with stored data`
          );
        }
      } else {
        child = {
          ...child,
          title: compactedTitleFor(parent.title),
          aiName: parent.aiName,
          pinnedFolderId: parent.pinnedFolderId || null,
          updatedAt: mutation.startedAt,
          compaction: { ...compaction, createdAt: mutation.startedAt },
          messages: []
        };
        await writeJson(childFile, child);
        replaced = true;
        await checkpoint('upsert-compaction:after-child-write', mutation);
      }
    } else {
      child = {
        schemaVersion: CURRENT_SESSION_SCHEMA_VERSION,
        id: childSessionId,
        title: compactedTitleFor(parent.title),
        aiName: parent.aiName,
        createdAt: mutation.startedAt,
        updatedAt: mutation.startedAt,
        pinnedFolderId: parent.pinnedFolderId || null,
        kind: 'compacted',
        parentSessionId,
        compaction: { ...compaction, createdAt: mutation.startedAt },
        messages: []
      };
      await writeJson(childFile, child);
      await checkpoint('upsert-compaction:after-child-write', mutation);
    }

    if (parent.compactedSessionId !== childSessionId) {
      parent.compactedSessionId = childSessionId;
      parent.updatedAt = mutation.startedAt;
      await writeJson(parentFile, parent);
      await checkpoint('upsert-compaction:after-parent-write', mutation);
    }

    return { session: child, dateDir: childDateDir, created, replaced };
  });
}

async function applyMutation(mutation) {
  if (mutation.type === 'trash-session') return applyTrashSession(mutation);
  if (mutation.type === 'restore-session') return applyRestoreSession(mutation);
  if (mutation.type === 'delete-folder') return applyDeleteFolder(mutation);
  if (mutation.type === 'permanent-delete-trash') return applyPermanentDeleteTrash(mutation);
  if (mutation.type === 'upsert-compaction') return applyUpsertCompaction(mutation);
  if (mutation.type === 'mirror-compacted-message') return applyMirrorCompactedMessage(mutation);
  if (mutation.type === 'update-session-message') return applyUpdateSessionMessage(mutation);
  if (mutation.type === 'delete-session-message') return applyDeleteSessionMessage(mutation);
  if (mutation.type === 'sync-session-metadata') return applySyncSessionMetadata(mutation);
  if (mutation.type === 'compacted-session-lifecycle') return applyCompactedSessionLifecycle(mutation);
  throw storedDataError('mutation journal', `unsupported operation ${mutation.type}`);
}

async function recoverPendingMutationUnlocked() {
  const pending = await readPendingMutation();
  if (!pending) return null;
  const result = await applyMutation(pending);
  await removeJournal();
  if (pending.type === 'upsert-compaction' && pending.payload.planId) {
    deleteCompactionPlan(pending.payload.planId);
  }
  return { mutation: pending, result };
}

async function recoverPendingMutation() {
  await ensureBaseFiles();
  return withLock(GLOBAL_MUTATION_LOCK, recoverPendingMutationUnlocked);
}

async function withMutationConsistency(task) {
  await ensureBaseFiles();
  return withLock(GLOBAL_MUTATION_LOCK, async () => {
    await recoverPendingMutationUnlocked();
    return task();
  });
}

async function runRecoverableMutationPlan(planFactory, apply = applyMutation) {
  await ensureBaseFiles();
  return withLock(GLOBAL_MUTATION_LOCK, async () => {
    await recoverPendingMutationUnlocked();
    const plan = await planFactory();
    const mutation = validateMutationJournal({
      journalVersion: JOURNAL_VERSION,
      schemaVersion: CURRENT_SCHEMA_VERSION,
      type: plan.type,
      startedAt: new Date().toISOString(),
      payload: plan.payload
    });
    await writeJson(MUTATION_JOURNAL_FILE, mutation);
    await checkpoint(`${plan.type}:after-journal-write`, mutation);
    const result = await apply(mutation);
    await removeJournal();
    return result;
  });
}

async function runRecoverableMutation(type, payloadOrFactory, apply = applyMutation) {
  return runRecoverableMutationPlan(
    async () => ({
      type,
      payload: typeof payloadOrFactory === 'function' ? await payloadOrFactory() : payloadOrFactory
    }),
    apply
  );
}

async function syncSessionMetadataRecoverably(sessionId, updates) {
  return runRecoverableMutation('sync-session-metadata', () => prepareSessionMetadataPayload(sessionId, updates));
}

async function moveSessionToTrashRecoverably(sessionId, sourceDateDir) {
  return runRecoverableMutationPlan(() => prepareTrashMutationPlan(sessionId, sourceDateDir));
}

async function restoreSessionRecoverably(sessionId) {
  return runRecoverableMutationPlan(() => prepareRestoreMutationPlan(sessionId));
}

async function deleteFolderRecoverably(folderId) {
  return runRecoverableMutation('delete-folder', { folderId });
}

async function permanentlyDeleteTrashRecoverably(sessionId) {
  return runRecoverableMutationPlan(() => preparePermanentDeleteMutationPlan(sessionId));
}

async function resolveCompactionRelationship(sessionId) {
  const targetFound = await findSessionFile(sessionId, true);
  if (!targetFound) throw appError(404, 'Session not found.');
  if (targetFound.trashed) {
    throw compactionReplanError('session_trashed', 'Cannot compact a session that is in trash.');
  }
  const target = await readSessionRecord(targetFound.filePath, { expectedId: sessionId, trashed: false });

  if (target.kind === 'normal') {
    let childFound = null;
    let child = null;
    let childSessionId = target.compactedSessionId;

    if (childSessionId) {
      childFound = await findSessionFile(childSessionId, true);
      if (!childFound) throw storedDataError('session', 'compacted session child is missing');
      if (childFound.trashed) {
        throw compactionReplanError('compacted_trashed', 'Compacted session is currently in trash.');
      }
      child = await readSessionRecord(childFound.filePath, {
        expectedId: childSessionId,
        trashed: false
      });
      if (child.kind !== 'compacted' || child.parentSessionId !== target.id) {
        throw storedDataError('session', 'compacted session relationship is inconsistent');
      }
    } else {
      childSessionId = id('chat');
    }

    return {
      parent: target,
      parentFound: targetFound,
      parentDateDir: targetFound.dateDir,
      child,
      childFound,
      childSessionId
    };
  }

  const parentFound = await findSessionFile(target.parentSessionId, true);
  if (!parentFound) throw storedDataError('session', 'compacted session parent is missing');
  if (parentFound.trashed) {
    throw compactionReplanError('session_trashed', 'Cannot compact a session whose parent is in trash.');
  }
  const parent = await readSessionRecord(parentFound.filePath, {
    expectedId: target.parentSessionId,
    trashed: false
  });
  if (parent.kind !== 'normal' || parent.compactedSessionId !== target.id) {
    throw storedDataError('session', 'compacted session relationship is inconsistent');
  }

  return {
    parent,
    parentFound,
    parentDateDir: parentFound.dateDir,
    child: target,
    childFound: targetFound,
    childSessionId: target.id
  };
}

async function upsertCompactedSessionRecoverably(sessionId, request) {
  const version = request.version === 2 ? 2 : 1;
  let consumedPlanId = null;
  const result = await runRecoverableMutation('upsert-compaction', async () => {
    const relationship = await resolveCompactionRelationship(sessionId);
    const { parent, parentDateDir, child, childFound, childSessionId } = relationship;

    if (version === 1) {
      if (child && compactionVersion(child) === 2) {
        throw appError(409, 'Compaction state uses v2 memory and must be updated with a compaction plan.', {
          code: 'v2_compaction_requires_plan',
          action: 'replan'
        });
      }

      if (child?.compaction?.requestId === request.requestId) {
        const sameRequest =
          child.compaction.text === request.text &&
          (child.compaction.providerKey || '') === (request.providerKey || '');
        if (!sameRequest) {
          throw appError(409, 'Compaction request ID was already used with different content.');
        }

        return {
          parentSessionId: parent.id,
          childSessionId,
          parentDateDir,
          childDateDir: childFound?.dateDir || parentDateDir,
          compaction: {
            text: child.compaction.text,
            requestId: child.compaction.requestId,
            ...(child.compaction.providerKey ? { providerKey: child.compaction.providerKey } : {}),
            sourceMessageCount: child.compaction.sourceMessageCount,
            throughMessageId: child.compaction.throughMessageId
          }
        };
      }

      if (!Array.isArray(parent.messages) || parent.messages.length === 0) {
        throw appError(409, 'Cannot compact a session with no messages.');
      }

      if (child) assertConsistentCopies(parent, child);
      const throughMessage = parent.messages.at(-1);
      return {
        parentSessionId: parent.id,
        childSessionId,
        parentDateDir,
        childDateDir: childFound?.dateDir || parentDateDir,
        compaction: {
          text: request.text,
          requestId: request.requestId,
          ...(request.providerKey ? { providerKey: request.providerKey } : {}),
          sourceMessageCount: parent.messages.length,
          throughMessageId: throughMessage.id
        }
      };
    }

    // V2: committed request identity is checked before plan expiry/state so an
    // identical retry succeeds or conflicts even after the plan is gone.
    if (child && child.compaction?.requestId === request.requestId) {
      if (!compactionRequestPayloadMatches(child.compaction, request)) {
        throw appError(409, 'Compaction request ID was already used with different content.', {
          code: 'request_conflict',
          action: 'replan'
        });
      }
      return {
        parentSessionId: parent.id,
        childSessionId,
        parentDateDir,
        childDateDir: childFound?.dateDir || parentDateDir,
        compaction: {
          version: 2,
          memory: child.compaction.memory,
          snapshot: child.compaction.snapshot,
          text: child.compaction.text,
          requestId: child.compaction.requestId,
          ...(child.compaction.providerKey ? { providerKey: child.compaction.providerKey } : {}),
          sourceMessageCount: child.compaction.sourceMessageCount,
          throughMessageId: child.compaction.throughMessageId
        }
      };
    }

    if (!request.planId) {
      throw compactionReplanError('plan_missing', 'A compaction plan is required before saving v2 memory.');
    }
    const planState = getCompactionPlan(request.planId);
    if (planState.status === 'expired') {
      throw compactionReplanError('plan_expired', 'Compaction plan has expired; plan again before saving.');
    }
    if (planState.status === 'missing') {
      throw compactionReplanError('plan_not_found', 'Compaction plan was not found; plan again before saving.');
    }
    const plan = planState.plan;
    if (!plan.snapshot || plan.status !== 'ready') {
      throw compactionReplanError('plan_not_ready', 'Compaction plan has no committable batch; plan again.');
    }
    if (plan.parentSessionId !== parent.id) {
      throw compactionReplanError('plan_session_mismatch', 'Compaction plan belongs to a different session.');
    }
    if (plan.requestId !== null && plan.requestId !== request.requestId) {
      throw compactionReplanError('plan_request_mismatch', 'Compaction request ID does not match its plan.');
    }
    if (plan.providerKey && plan.providerKey !== (request.providerKey || '')) {
      throw compactionReplanError('plan_provider_mismatch', 'Compaction provider key does not match its plan.');
    }

    const snapshot = plan.snapshot;
    if (snapshot.parentSessionId !== parent.id) {
      throw compactionReplanError('plan_session_mismatch', 'Compaction plan snapshot belongs to a different session.');
    }

    if (snapshot.baseChildRevision === null) {
      if (child) {
        throw compactionReplanError('stale_base_revision', 'A newer compaction exists; plan again before saving.');
      }
    } else {
      if (!child) {
        throw compactionReplanError('stale_base_revision', 'The compacted session changed; plan again before saving.');
      }
      if (!childRevisionMatches(child, snapshot.baseChildRevision)) {
        throw compactionReplanError(
          'stale_base_revision',
          'The compacted session changed after planning; plan again before saving.'
        );
      }
    }

    if (child && !plan.allowLegacyConflict) assertConsistentCopies(parent, child);

    const cutoff = snapshot.plannedCutoff;
    const parentMessages = Array.isArray(parent.messages) ? parent.messages : [];
    let stalePrefix = false;
    if (
      !Number.isInteger(cutoff?.messageCount) ||
      cutoff.messageCount < snapshot.coveredMessageCount ||
      cutoff.messageCount > parentMessages.length ||
      parentMessages[cutoff.messageCount - 1]?.id !== cutoff.lastMessageId
    ) {
      stalePrefix = true;
    } else {
      try {
        if (computeCoveredMessagesDigest(parentMessages.slice(0, cutoff.messageCount)) !== plan.plannedDigest) {
          stalePrefix = true;
        }
      } catch {
        stalePrefix = true;
      }
    }
    if (!stalePrefix) {
      if (
        snapshot.coveredMessageCount < 1 ||
        snapshot.coveredMessageCount > parentMessages.length ||
        parentMessages[snapshot.coveredMessageCount - 1]?.id !== snapshot.lastCoveredMessageId
      ) {
        stalePrefix = true;
      } else {
        try {
          if (
            computeCoveredMessagesDigest(parentMessages.slice(0, snapshot.coveredMessageCount)) !==
            snapshot.coveredDigest
          ) {
            stalePrefix = true;
          }
        } catch {
          stalePrefix = true;
        }
      }
    }
    if (stalePrefix) {
      throw compactionReplanError(
        'stale_plan_prefix',
        'Conversation messages changed after planning; plan again before saving.'
      );
    }

    consumedPlanId = plan.id;
    return {
      parentSessionId: parent.id,
      childSessionId,
      parentDateDir,
      childDateDir: childFound?.dateDir || parentDateDir,
      planId: plan.id,
      ...(child && plan.allowLegacyConflict && detectCompactedCopyConflicts(parent, child).length
        ? { conflictBackup: recordDigest(child) }
        : {}),
      compaction: {
        version: 2,
        memory: request.memory,
        snapshot,
        text: renderCompactionMemoryMarkdown(request.memory),
        requestId: request.requestId,
        ...(request.providerKey ? { providerKey: request.providerKey } : {}),
        sourceMessageCount: snapshot.coveredMessageCount,
        throughMessageId: snapshot.lastCoveredMessageId
      }
    };
  });

  if (consumedPlanId) deleteCompactionPlan(consumedPlanId);
  return result;
}

function setMutationFailureInjectorForTests(injector) {
  failureInjectorForTests = typeof injector === 'function' ? injector : null;
}

module.exports = {
  recoverPendingMutation,
  withMutationConsistency,
  resolveCompactionRelationship,
  moveSessionToTrashRecoverably,
  restoreSessionRecoverably,
  deleteFolderRecoverably,
  permanentlyDeleteTrashRecoverably,
  syncSessionMetadataRecoverably,
  upsertCompactedSessionRecoverably,
  addCompactedSessionMessageRecoverably,
  updateSessionMessageRecoverably,
  deleteSessionMessageRecoverably,
  setMutationFailureInjectorForTests
};
