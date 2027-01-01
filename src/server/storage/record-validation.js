const path = require('path');
const { validatePinnedMemory } = require('../services/pinned-memory');
const {
  SESSION_ID_PATTERN,
  MAX_MESSAGE_LENGTH,
  MESSAGE_ID_PATTERN,
  FOLDER_ID_PATTERN,
  IDEMPOTENCY_KEY_PATTERN,
  IDEMPOTENCY_FINGERPRINT_PATTERN,
  COMPACTION_REQUEST_ID_PATTERN,
  CURRENT_SCHEMA_VERSION,
  CURRENT_SESSION_SCHEMA_VERSION
} = require('../config');
const { appError } = require('../errors');
const {
  COMPACTION_MEMORY_VERSION,
  renderCompactionMemoryMarkdown,
  validateCompactionMemory,
  validateCompactionSnapshot
} = require('../services/compaction-contract');
const { CHECKPOINT_LIMIT } = require('../services/compaction-checkpoints');
const { readJson } = require('./file-store');

function storedDataError(kind, detail) {
  const suffix = detail ? `: ${detail}` : '';
  return appError(500, `Stored ${kind} data is invalid${suffix}.`);
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function assertPlainObject(value, kind, label = kind) {
  if (!isPlainObject(value)) throw storedDataError(kind, `${label} must be an object`);
}

function assertSchemaVersion(value, kind) {
  if (value === undefined) return;
  if (value !== CURRENT_SCHEMA_VERSION) {
    throw storedDataError(kind, `unsupported schemaVersion ${String(value)}`);
  }
}

function assertTimestamp(value, kind, label, { nullable = false, optional = false } = {}) {
  if (optional && value === undefined) return;
  if (nullable && value === null) return;
  if (typeof value !== 'string' || !value.trim() || Number.isNaN(Date.parse(value))) {
    throw storedDataError(kind, `${label} must be a valid timestamp`);
  }
}

function assertOptionalString(value, kind, label, maxLength) {
  if (value === undefined) return;
  if (typeof value !== 'string' || value.length > maxLength) {
    throw storedDataError(kind, `${label} must be a string no longer than ${maxLength} characters`);
  }
}

function assertRequiredString(value, kind, label, maxLength) {
  if (typeof value !== 'string' || !value.trim() || value.length > maxLength) {
    throw storedDataError(kind, `${label} must be a non-empty string no longer than ${maxLength} characters`);
  }
}

function assertPattern(value, pattern, kind, label, { nullable = false, optional = false } = {}) {
  if (optional && value === undefined) return;
  if (nullable && value === null) return;
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw storedDataError(kind, `${label} has an invalid format`);
  }
}

function validateMessageRecord(message, index, seenIds) {
  const kind = 'session';
  const label = `messages[${index}]`;
  assertPlainObject(message, kind, label);
  assertPattern(message.id, MESSAGE_ID_PATTERN, kind, `${label}.id`);
  if (seenIds.has(message.id)) throw storedDataError(kind, `${label}.id is duplicated`);
  seenIds.add(message.id);

  if (message.sender !== 'me' && message.sender !== 'bot') {
    throw storedDataError(kind, `${label}.sender must be "me" or "bot"`);
  }
  assertRequiredString(message.text, kind, `${label}.text`, MAX_MESSAGE_LENGTH);
  assertTimestamp(message.createdAt, kind, `${label}.createdAt`);
  assertTimestamp(message.updatedAt, kind, `${label}.updatedAt`, { optional: true });
  assertPattern(message.clientIdempotencyKey, IDEMPOTENCY_KEY_PATTERN, kind, `${label}.clientIdempotencyKey`, {
    optional: true
  });
  assertPattern(
    message.clientIdempotencyFingerprint,
    IDEMPOTENCY_FINGERPRINT_PATTERN,
    kind,
    `${label}.clientIdempotencyFingerprint`,
    { optional: true }
  );
  if (message.clientIdempotencyFingerprint && !message.clientIdempotencyKey) {
    throw storedDataError(kind, `${label}.clientIdempotencyFingerprint requires a clientIdempotencyKey`);
  }
  assertOptionalString(message.source, kind, `${label}.source`, 80);
  assertOptionalString(message.providerKey, kind, `${label}.providerKey`, 80);
}

function migrateLegacySessionRecord(session) {
  const legacyVersion = session.schemaVersion;
  if (legacyVersion !== undefined && legacyVersion !== 1) return false;

  for (const field of ['kind', 'compactedSessionId', 'parentSessionId', 'compaction']) {
    if (session[field] !== undefined) {
      throw storedDataError('session', `legacy records must not contain ${field}`);
    }
  }

  session.schemaVersion = CURRENT_SESSION_SCHEMA_VERSION;
  session.kind = 'normal';
  session.compactedSessionId = null;
  return true;
}

function validateCompactionRecord(compaction, { parentSessionId } = {}) {
  const kind = 'session';
  assertPlainObject(compaction, kind, 'compaction');
  const version = compaction.version === undefined ? 1 : compaction.version;
  if (version !== 1 && version !== COMPACTION_MEMORY_VERSION) {
    throw storedDataError(kind, `compaction uses unsupported compaction version ${String(compaction.version)}`);
  }
  if (version === 1) {
    for (const field of ['memory', 'snapshot']) {
      if (compaction[field] !== undefined) {
        throw storedDataError(kind, `legacy compaction must not contain ${field}`);
      }
    }
  }

  assertPattern(compaction.coveredDigest, IDEMPOTENCY_FINGERPRINT_PATTERN, kind, 'compaction.coveredDigest', {
    optional: true
  });
  assertRequiredString(compaction.text, kind, 'compaction.text', 2_000_000);
  if (version === COMPACTION_MEMORY_VERSION) {
    let memory;
    try {
      memory = validateCompactionMemory(compaction.memory);
    } catch (error) {
      throw storedDataError(kind, `compaction.memory is invalid: ${error.message}`);
    }
    if (JSON.stringify(memory) !== JSON.stringify(compaction.memory)) {
      throw storedDataError(kind, 'compaction.memory must use normalized field order and trimmed strings');
    }
    if (compaction.text !== renderCompactionMemoryMarkdown(memory)) {
      throw storedDataError(kind, 'compaction.text does not match deterministic memory Markdown');
    }

    let snapshot;
    try {
      snapshot = validateCompactionSnapshot(compaction.snapshot);
    } catch (error) {
      throw storedDataError(kind, `compaction.snapshot is invalid: ${error.message}`);
    }
    if (parentSessionId && snapshot.parentSessionId !== parentSessionId) {
      throw storedDataError(kind, 'compaction.snapshot.parentSessionId does not match the session parentSessionId');
    }
    if (compaction.sourceMessageCount !== snapshot.coveredMessageCount) {
      throw storedDataError(kind, 'compaction.sourceMessageCount must match compaction.snapshot.coveredMessageCount');
    }
    if (compaction.throughMessageId !== snapshot.lastCoveredMessageId) {
      throw storedDataError(kind, 'compaction.throughMessageId must match compaction.snapshot.lastCoveredMessageId');
    }
  }

  if (compaction.invalidatedAt !== undefined) {
    assertTimestamp(compaction.invalidatedAt, kind, 'compaction.invalidatedAt');
  }
  if (compaction.invalidatedReason !== undefined) {
    assertRequiredString(compaction.invalidatedReason, kind, 'compaction.invalidatedReason', 120);
    if (compaction.invalidatedAt === undefined) {
      throw storedDataError(kind, 'compaction.invalidatedReason requires compaction.invalidatedAt');
    }
  }

  assertPattern(compaction.restoredFrom, COMPACTION_REQUEST_ID_PATTERN, kind, 'compaction.restoredFrom', {
    optional: true
  });
  assertPattern(compaction.requestId, COMPACTION_REQUEST_ID_PATTERN, kind, 'compaction.requestId');
  assertTimestamp(compaction.createdAt, kind, 'compaction.createdAt');
  assertOptionalString(compaction.providerKey, kind, 'compaction.providerKey', 80);
  if (!Number.isInteger(compaction.sourceMessageCount) || compaction.sourceMessageCount < 1) {
    throw storedDataError(kind, 'compaction.sourceMessageCount must be a positive integer');
  }
  assertPattern(compaction.throughMessageId, MESSAGE_ID_PATTERN, kind, 'compaction.throughMessageId');
}

function validateSessionRelationship(session) {
  const kind = 'session';

  if (session.kind !== 'normal' && session.kind !== 'compacted') {
    throw storedDataError(kind, 'kind must be "normal" or "compacted"');
  }

  if (session.kind === 'normal') {
    assertPattern(session.compactedSessionId, SESSION_ID_PATTERN, kind, 'compactedSessionId', { nullable: true });
    if (session.compactedSessionId === session.id) {
      throw storedDataError(kind, 'compactedSessionId must reference a different session');
    }
    if (session.parentSessionId !== undefined) {
      throw storedDataError(kind, 'normal sessions must not contain parentSessionId');
    }
    if (session.compaction !== undefined) {
      throw storedDataError(kind, 'normal sessions must not contain compaction');
    }
    return;
  }

  assertPattern(session.parentSessionId, SESSION_ID_PATTERN, kind, 'parentSessionId');
  if (session.parentSessionId === session.id) {
    throw storedDataError(kind, 'parentSessionId must reference a different session');
  }
  if (session.compactedSessionId !== undefined) {
    throw storedDataError(kind, 'compacted sessions must not contain compactedSessionId');
  }
  validateCompactionRecord(session.compaction, { parentSessionId: session.parentSessionId });
}

function validateDetachEvidence(evidence) {
  assertPlainObject(evidence, 'session', 'detached');
  assertPattern(evidence.sharedRevision, /^rev:\d+:[a-f0-9]{64}$/, 'session', 'detached.sharedRevision', {
    optional: true
  });
  assertPattern(evidence.prefixDigest, IDEMPOTENCY_FINGERPRINT_PATTERN, 'session', 'detached.prefixDigest', {
    optional: true
  });
}

function validateSessionRecord(session, expectedId, { trashed = false } = {}) {
  const kind = 'session';
  assertPlainObject(session, kind);
  if (!migrateLegacySessionRecord(session) && session.schemaVersion !== CURRENT_SESSION_SCHEMA_VERSION) {
    throw storedDataError(kind, `unsupported schemaVersion ${String(session.schemaVersion)}`);
  }
  assertPattern(session.id, SESSION_ID_PATTERN, kind, 'id');

  if (expectedId && session.id !== expectedId) {
    throw storedDataError(kind, `record id ${session.id} does not match filename id ${expectedId}`);
  }

  assertRequiredString(session.title, kind, 'title', 160);
  assertRequiredString(session.aiName, kind, 'aiName', 80);
  assertTimestamp(session.createdAt, kind, 'createdAt');
  assertTimestamp(session.updatedAt, kind, 'updatedAt');
  assertPattern(session.pinnedFolderId, FOLDER_ID_PATTERN, kind, 'pinnedFolderId', {
    nullable: true,
    optional: true
  });
  validateSessionRelationship(session);
  if (session.checkpoints !== undefined) {
    if (
      session.kind !== 'compacted' ||
      !Array.isArray(session.checkpoints) ||
      session.checkpoints.length > CHECKPOINT_LIMIT
    ) {
      throw storedDataError(kind, 'invalid checkpoints');
    }
    const revisions = new Set([session.compaction.requestId]);
    for (const revision of session.checkpoints) {
      assertPlainObject(revision, kind, 'checkpoint');
      assertPattern(revision.id, COMPACTION_REQUEST_ID_PATTERN, kind, 'checkpoint.id');
      if (revisions.has(revision.id)) throw storedDataError(kind, 'duplicate checkpoint');
      revisions.add(revision.id);
      assertTimestamp(revision.createdAt, kind, 'checkpoint.createdAt');
      assertOptionalString(revision.providerKey, kind, 'checkpoint.providerKey', 80);
      assertPattern(revision.coveredDigest, IDEMPOTENCY_FINGERPRINT_PATTERN, kind, 'checkpoint.coveredDigest');
      assertPattern(revision.lastCoveredMessageId, MESSAGE_ID_PATTERN, kind, 'checkpoint.lastCoveredMessageId');
      if (!Number.isSafeInteger(revision.coveredMessageCount) || revision.coveredMessageCount < 1) {
        throw storedDataError(kind, 'invalid checkpoint coverage');
      }
      if (revision.memory === undefined) {
        assertRequiredString(revision.text, kind, 'checkpoint.text', 2_000_000);
      } else {
        try {
          if (
            revision.text !== undefined ||
            JSON.stringify(validateCompactionMemory(revision.memory)) !== JSON.stringify(revision.memory)
          ) {
            throw new Error('checkpoint memory is not canonical');
          }
        } catch {
          throw storedDataError(kind, 'invalid checkpoint memory');
        }
      }
    }
  }
  if (session.detachedCompactedSessionIds !== undefined) {
    const ids = session.detachedCompactedSessionIds;
    if (
      session.kind !== 'normal' ||
      !Array.isArray(ids) ||
      new Set(ids).size !== ids.length ||
      ids.includes(session.id)
    ) {
      throw storedDataError(kind, 'invalid detachedCompactedSessionIds');
    }
    for (const childId of ids) assertPattern(childId, SESSION_ID_PATTERN, kind, 'detachedCompactedSessionIds');
  }
  if (session.compactionRequestIds !== undefined) {
    if (session.kind !== 'normal' || !Array.isArray(session.compactionRequestIds))
      throw storedDataError(kind, 'invalid compactionRequestIds');
    for (const requestId of session.compactionRequestIds)
      assertPattern(requestId, COMPACTION_REQUEST_ID_PATTERN, kind, 'compactionRequestIds');
  }
  if (session.deletedMessageKeys !== undefined) {
    if (session.kind !== 'normal' || !Array.isArray(session.deletedMessageKeys))
      throw storedDataError(kind, 'invalid deletedMessageKeys');
    for (const key of session.deletedMessageKeys)
      assertPattern(key, IDEMPOTENCY_FINGERPRINT_PATTERN, kind, 'deletedMessageKeys');
  }
  if (session.detached !== undefined) validateDetachEvidence(session.detached);
  if (session.pairedTrashEvidence !== undefined) validateDetachEvidence(session.pairedTrashEvidence);

  if (!Array.isArray(session.messages)) throw storedDataError(kind, 'messages must be an array');
  const messageIds = new Set();
  session.messages.forEach((message, index) => validateMessageRecord(message, index, messageIds));

  if (!validatePinnedMemory(session, messageIds)) throw storedDataError(kind, 'invalid pinned memory');

  assertTimestamp(session.deletedAt, kind, 'deletedAt', { optional: !trashed });
  if (!trashed && session.deletedAt !== undefined) {
    throw storedDataError(kind, 'active records must not contain deletedAt');
  }

  return session;
}

function validateFoldersDocument(document) {
  const kind = 'folder';
  assertPlainObject(document, kind, 'document');
  assertSchemaVersion(document.schemaVersion, kind);
  document.schemaVersion = CURRENT_SCHEMA_VERSION;
  if (!Array.isArray(document.folders)) throw storedDataError(kind, 'folders must be an array');

  const folderIds = new Set();
  document.folders.forEach((folder, index) => {
    const label = `folders[${index}]`;
    assertPlainObject(folder, kind, label);
    assertPattern(folder.id, FOLDER_ID_PATTERN, kind, `${label}.id`);
    if (folderIds.has(folder.id)) throw storedDataError(kind, `${label}.id is duplicated`);
    folderIds.add(folder.id);
    assertRequiredString(folder.name, kind, `${label}.name`, 80);
    assertTimestamp(folder.createdAt, kind, `${label}.createdAt`);
    assertTimestamp(folder.updatedAt, kind, `${label}.updatedAt`, { optional: true });
  });

  return document;
}

function validateStateDocument(document) {
  const kind = 'application state';
  assertPlainObject(document, kind, 'document');
  assertSchemaVersion(document.schemaVersion, kind);
  document.schemaVersion = CURRENT_SCHEMA_VERSION;
  assertPattern(document.activeSessionId, SESSION_ID_PATTERN, kind, 'activeSessionId', { nullable: true });
  assertTimestamp(document.updatedAt, kind, 'updatedAt', { nullable: true });
  return document;
}

async function readValidatedJson(filePath, validator, kind) {
  let document;
  try {
    document = await readJson(filePath);
  } catch (error) {
    if (error instanceof SyntaxError) throw storedDataError(kind, `${path.basename(filePath)} contains malformed JSON`);
    throw error;
  }
  return validator(document);
}

function sessionIdFromFilePath(filePath) {
  const filename = path.basename(filePath);
  if (!filename.endsWith('.json')) throw storedDataError('session', 'filename must end in .json');
  const sessionId = filename.slice(0, -'.json'.length);
  assertPattern(sessionId, SESSION_ID_PATTERN, 'session', 'filename id');
  return sessionId;
}

async function readSessionRecord(filePath, options = {}) {
  const expectedId = options.expectedId || sessionIdFromFilePath(filePath);
  return readValidatedJson(
    filePath,
    (session) => validateSessionRecord(session, expectedId, { trashed: Boolean(options.trashed) }),
    'session'
  );
}

async function readFoldersDocument(filePath) {
  return readValidatedJson(filePath, validateFoldersDocument, 'folder');
}

async function readStateDocument(filePath) {
  return readValidatedJson(filePath, validateStateDocument, 'application state');
}

module.exports = {
  validateDetachEvidence,
  CURRENT_SCHEMA_VERSION,
  CURRENT_SESSION_SCHEMA_VERSION,
  storedDataError,
  isPlainObject,
  validateCompactionRecord,
  validateSessionRecord,
  validateFoldersDocument,
  validateStateDocument,
  readSessionRecord,
  readFoldersDocument,
  readStateDocument
};
