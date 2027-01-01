const { applyPinChange, resolvePinnedMemory } = require('./pinned-memory');
const fs = require('fs/promises');
const { createHash } = require('node:crypto');
const path = require('path');
const {
  DATA_DIR,
  TRASH_DIR,
  SESSION_ID_PATTERN,
  MESSAGE_ID_PATTERN,
  COMPACTION_REQUEST_ID_PATTERN
} = require('../config');
const { appError } = require('../errors');
const { id, dateFolderName } = require('../ids');
const {
  cleanName,
  cleanText,
  normalizeIdempotencyKey,
  optionalFolderId,
  optionalMessageSender,
  validateMessageText,
  validateId
} = require('../validation');
const { requireExistingFolderId } = require('../storage/folder-store');
const { collectSessionSummaries } = require('../storage/session-store');
const { findSessionFile, writeJson, ensureBaseFiles } = require('../storage/file-store');
const {
  withMutationConsistency,
  moveSessionToTrashRecoverably,
  restoreSessionRecoverably,
  permanentlyDeleteTrashRecoverably,
  syncSessionMetadataRecoverably,
  upsertCompactedSessionRecoverably,
  readCheckpointHistory,
  restoreCheckpointRecoverably,
  addCompactedSessionMessageRecoverably,
  updateSessionMessageRecoverably,
  deleteSessionMessageRecoverably
} = require('../storage/mutation-coordinator');
const {
  createCompactionPlanForSession,
  checkAutomaticCompactionBatch,
  nextCompactionBatch
} = require('./compaction-plan-service');
const { COMPACTION_PLAN_ID_PATTERN, validateCompactionMemory } = require('./compaction-contract');
const { CURRENT_SESSION_SCHEMA_VERSION, readSessionRecord } = require('../storage/record-validation');
const { botNameForSession, summarizeSession } = require('./session-format');
const { projectTrashedCompaction, verifyTrashedMemory } = require('./compaction-state');
const { buildSessionExportResponse } = require('./export-service');
const { createMessageRequestPayload, fingerprintMessageRequest } = require('./message-idempotency');

async function listSessions() {
  return withMutationConsistency(collectSessionSummaries);
}

async function recentChats(limit) {
  return (await listSessions()).slice(0, limit);
}

function readFoundSession(found, expectedId) {
  return readSessionRecord(found.filePath, { expectedId, trashed: found.trashed });
}

function normalizeCompactionRequest(body) {
  const hasMemory = Object.prototype.hasOwnProperty.call(body, 'memory');
  const hasPlanId = Object.prototype.hasOwnProperty.call(body, 'planId');

  if (hasMemory || hasPlanId) {
    if (Object.prototype.hasOwnProperty.call(body, 'compactedMessage')) {
      throw appError(400, 'Compaction memory requests must not include compactedMessage.');
    }
    if (!hasMemory) throw appError(400, 'Compaction memory is required.');
    let memory;
    try {
      memory = validateCompactionMemory(body.memory);
    } catch (error) {
      throw appError(400, error.message);
    }
    const requestId = validateId(body.requestId, COMPACTION_REQUEST_ID_PATTERN, 'Compaction request ID');
    const providerKey = Object.prototype.hasOwnProperty.call(body, 'providerKey')
      ? cleanName(body.providerKey, 80, 'Provider key')
      : '';
    const planId = hasPlanId ? validateId(body.planId, COMPACTION_PLAN_ID_PATTERN, 'Compaction plan ID') : null;
    return { version: 2, memory, requestId, providerKey, planId };
  }

  const text = cleanText(body.compactedMessage, 'Compacted message');
  if (!text) throw appError(400, 'Compacted message is required.');
  if (text.length > 2_000_000) throw appError(400, 'Compacted message is too long.');

  const requestId = validateId(body.requestId, COMPACTION_REQUEST_ID_PATTERN, 'Compaction request ID');
  const providerKey = Object.prototype.hasOwnProperty.call(body, 'providerKey')
    ? cleanName(body.providerKey, 80, 'Provider key')
    : '';

  return { version: 1, text, requestId, providerKey };
}

async function planSessionCompaction(sessionId, body = {}) {
  const safeSessionId = validateId(sessionId, SESSION_ID_PATTERN, 'Session ID');
  const options = {};
  if (Object.prototype.hasOwnProperty.call(body, 'requestId')) {
    options.requestId = validateId(body.requestId, COMPACTION_REQUEST_ID_PATTERN, 'Compaction request ID');
  }
  if (Object.prototype.hasOwnProperty.call(body, 'providerKey')) {
    options.providerKey = cleanName(body.providerKey, 80, 'Provider key');
  }
  if (Object.prototype.hasOwnProperty.call(body, 'rebuildFromParent')) {
    if (typeof body.rebuildFromParent !== 'boolean') {
      throw appError(400, 'rebuildFromParent must be a boolean.');
    }
    options.rebuildFromParent = body.rebuildFromParent;
  }
  if (body.requireActive !== undefined && typeof body.requireActive !== 'boolean') {
    throw appError(400, 'requireActive must be a boolean.');
  }
  if (body.requireActive === true) options.activeSessionId = safeSessionId;
  if (body.previewOnly !== undefined && typeof body.previewOnly !== 'boolean') {
    throw appError(400, 'previewOnly must be a boolean.');
  }
  options.previewOnly = body.previewOnly;
  options.preferences = body.preferences;
  options.providerBudget = body.providerBudget;
  if (body.automaticObservedTokens !== undefined) {
    if (
      !Number.isSafeInteger(body.automaticObservedTokens) ||
      body.automaticObservedTokens < 1 ||
      !Number.isSafeInteger(body.providerBudget) ||
      body.preferences === undefined ||
      !options.activeSessionId ||
      options.rebuildFromParent
    ) {
      throw appError(
        400,
        'Automatic planning requires observed usage, a provider budget, saved preferences and the active session.'
      );
    }
    options.automaticObservedTokens = body.automaticObservedTokens;
  }
  return createCompactionPlanForSession(safeSessionId, options);
}

async function checkSessionCompaction(sessionId, body) {
  const safeSessionId = validateId(sessionId, SESSION_ID_PATTERN, 'Session ID');
  return checkAutomaticCompactionBatch(safeSessionId, {
    requestId: validateId(body.requestId, COMPACTION_REQUEST_ID_PATTERN, 'Compaction request ID'),
    providerKey: cleanName(body.providerKey, 80, 'Provider key'),
    planId: validateId(body.planId, COMPACTION_PLAN_ID_PATTERN, 'Compaction plan ID'),
    exchangeMessageId: validateId(body.exchangeMessageId, MESSAGE_ID_PATTERN, 'Assistant message ID'),
    promptMessageId: validateId(body.promptMessageId, MESSAGE_ID_PATTERN, 'User message ID')
  });
}

async function advanceSessionCompaction(sessionId, body) {
  const safeSessionId = validateId(sessionId, SESSION_ID_PATTERN, 'Session ID');
  if (
    ['preferences', 'providerBudget', 'previewOnly', 'automaticObservedTokens'].some((key) => Object.hasOwn(body, key))
  ) {
    throw appError(400, 'Compaction settings are fixed for this plan. Start a new plan to change them.');
  }
  const request = normalizeCompactionRequest(body);
  if (request.version !== 2 || !request.planId) throw appError(400, 'A plan ID and structured memory are required.');
  return nextCompactionBatch(safeSessionId, request);
}

async function upsertCompactedSession(sessionId, body) {
  const safeSessionId = validateId(sessionId, SESSION_ID_PATTERN, 'Session ID');
  const request = normalizeCompactionRequest(body);
  const result = await upsertCompactedSessionRecoverably(safeSessionId, request);
  return {
    session: summarizeSession(result.session, result.dateDir),
    created: result.created,
    replaced: result.replaced
  };
}

function getCheckpointHistory(sessionId, revisionId) {
  return readCheckpointHistory(
    validateId(sessionId, SESSION_ID_PATTERN, 'Session ID'),
    revisionId === undefined ? undefined : validateId(revisionId, COMPACTION_REQUEST_ID_PATTERN, 'Revision ID')
  );
}

async function restoreCheckpoint(sessionId, revisionId, body) {
  if (body.acceptOverBudget !== undefined && typeof body.acceptOverBudget !== 'boolean') {
    throw appError(400, 'acceptOverBudget must be a boolean.');
  }
  const result = await restoreCheckpointRecoverably(
    validateId(sessionId, SESSION_ID_PATTERN, 'Session ID'),
    validateId(revisionId, COMPACTION_REQUEST_ID_PATTERN, 'Revision ID'),
    {
      requestId: validateId(body.requestId, COMPACTION_REQUEST_ID_PATTERN, 'Restore request ID'),
      expectedRevision: validateId(body.expectedRevision, COMPACTION_REQUEST_ID_PATTERN, 'Current revision ID'),
      acceptOverBudget: body.acceptOverBudget === true
    }
  );
  return summarizeSession(result.session, result.dateDir);
}

async function createSession(body) {
  const title = cleanName(body.title, 160, 'Session title');
  if (!title) throw appError(400, 'Session title is required.');

  return withMutationConsistency(async () => {
    const pinnedFolderId = await requireExistingFolderId(optionalFolderId(body.pinnedFolderId));
    const now = new Date().toISOString();
    const session = {
      schemaVersion: CURRENT_SESSION_SCHEMA_VERSION,
      id: id('chat'),
      title,
      aiName: cleanName(body.aiName, 80, 'AI bot name') || 'AI Bot',
      createdAt: now,
      updatedAt: now,
      pinnedFolderId,
      kind: 'normal',
      compactedSessionId: null,
      messages: []
    };

    const dateDir = dateFolderName();
    await writeJson(path.join(DATA_DIR, dateDir, `${session.id}.json`), session);
    return summarizeSession(session, dateDir);
  });
}

async function updateSessionMetadata(sessionId, body) {
  const safeSessionId = validateId(sessionId, SESSION_ID_PATTERN, 'Session ID');
  const hasTitle = Object.prototype.hasOwnProperty.call(body, 'title');
  const hasAiName = Object.prototype.hasOwnProperty.call(body, 'aiName');

  if (!hasTitle && !hasAiName) throw appError(400, 'Nothing to update.');

  const title = hasTitle ? cleanName(body.title, 160, 'Session title') : null;
  const aiName = hasAiName ? cleanName(body.aiName, 80, 'AI bot name') : null;

  if (hasTitle && !title) throw appError(400, 'Session title is required.');
  if (hasAiName && !aiName) throw appError(400, 'AI bot name is required.');

  const updates = {};
  if (hasTitle) updates.title = title;
  if (hasAiName) updates.aiName = aiName;

  const result = await syncSessionMetadataRecoverably(safeSessionId, updates);
  return {
    ...summarizeSession(result.session, result.dateDir, result.trashed),
    aiName: botNameForSession(result.session)
  };
}

async function updateBotName(sessionId, body) {
  const safeSessionId = validateId(sessionId, SESSION_ID_PATTERN, 'Session ID');
  const aiName = cleanName(body.aiName, 80, 'AI bot name');
  if (!aiName) throw appError(400, 'AI bot name is required.');

  const result = await syncSessionMetadataRecoverably(safeSessionId, { aiName });
  return {
    ...summarizeSession(result.session, result.dateDir, result.trashed),
    aiName: result.session.aiName
  };
}

// Acquire the coordinator once for the entire lookup, read and continuation check.
function withSessionRead(sessionId, consume) {
  const safeSessionId = validateId(sessionId, SESSION_ID_PATTERN, 'Session ID');
  return withMutationConsistency(async () => {
    const found = await findSessionFile(safeSessionId, true);
    if (!found) throw appError(404, 'Session not found.');
    return consume(await readFoundSession(found, safeSessionId), found);
  });
}

async function findCompactionParent(session) {
  if (session.kind !== 'compacted') return {};
  const found = await findSessionFile(session.parentSessionId, true);
  const parent = found && (await readFoundSession(found, session.parentSessionId));
  return { parent: parent?.kind === 'normal' ? parent : null, parentFound: found };
}

function unavailableTrashedCompaction(session, reason) {
  return appError(409, 'The compacted conversation in Trash needs a verifiable original archive.', {
    code: 'compaction_invalidated',
    action: 'rebuild_from_parent',
    details: { parentSessionId: session.parentSessionId, reason }
  });
}

async function getSessionExport(sessionId, options = {}) {
  const safeSessionId = validateId(sessionId, SESSION_ID_PATTERN, 'Session ID');
  const scope = options.scope === undefined ? 'continuation' : options.scope;
  if (scope !== 'continuation' && scope !== 'archive') {
    throw appError(400, 'Export scope must be "continuation" or "archive".');
  }

  return withSessionRead(safeSessionId, async (session, found) => {
    const { parent, parentFound } = await findCompactionParent(session);

    if (scope === 'archive' && session.kind === 'compacted') {
      if (!parent) {
        throw appError(409, 'The original archive is missing. Restore the original chat before exporting it.', {
          code: 'compaction_invalidated',
          action: 'rebuild_from_parent',
          details: { parentSessionId: session.parentSessionId || null, reason: 'parent-missing' }
        });
      }
      return buildSessionExportResponse(parent, parentFound.dateDir, parentFound.trashed, { scope: 'archive' });
    }

    if (found.trashed && session.kind === 'compacted' && (!parent || !verifyTrashedMemory(parent, session))) {
      throw unavailableTrashedCompaction(session, parent ? 'trash-coverage-unverified' : 'parent-missing');
    }
    const result = buildSessionExportResponse(session, found.dateDir, found.trashed, {
      scope,
      includePins: !found.trashed && !parentFound?.trashed,
      ...(session.kind === 'compacted' ? { parent } : {})
    });
    if (options.handoff === undefined && !options.prepareTransfer) return result;
    if (found.trashed || parentFound?.trashed || scope !== 'continuation' || !result.text) {
      throw appError(409, 'This conversation is unavailable for continuation.');
    }
    const revision = createHash('sha256')
      .update(JSON.stringify([session, result]))
      .digest('hex');
    if (options.prepareTransfer) return { ...result, revision };
    if (options.handoff === 'prepare')
      return {
        revision,
        ...(result.context.pinnedContextCount
          ? {
              text: result.text,
              context: result.context,
              sourceSessionIds: [
                session.id,
                session.kind === 'compacted' ? parent?.id : session.compactedSessionId
              ].filter(Boolean)
            }
          : {})
      };
    if (options.handoff !== revision) throw appError(409, 'The continuation changed. Prepare it again.');
    return { ...result, revision };
  });
}

async function withPinOwner(sessionId, consume) {
  return withSessionRead(sessionId, async (session, found) => {
    if (found.trashed || session.detached) throw appError(409, 'Restore the conversation before managing pins.');
    if (session.kind === 'normal') return consume(session, found);
    const { parent, parentFound } = await findCompactionParent(session);
    if (!parent || parentFound.trashed || parent.compactedSessionId !== session.id) {
      throw appError(409, 'The compacted chat has no active original archive.');
    }
    return consume(parent, parentFound);
  });
}

function getPinnedMemory(sessionId) {
  return withPinOwner(sessionId, (parent) => ({ ...resolvePinnedMemory(parent), aiName: botNameForSession(parent) }));
}

function mutatePinnedMemory(sessionId, body) {
  return withPinOwner(sessionId, async (parent, found) => {
    if (applyPinChange(parent, body)) {
      parent.updatedAt = new Date().toISOString();
      await writeJson(found.filePath, parent);
    }
    return { ...resolvePinnedMemory(parent), aiName: botNameForSession(parent) };
  });
}

async function readSession(sessionId) {
  return withSessionRead(sessionId, async (session, found) => {
    if (found.trashed && session.kind === 'compacted') {
      const { parent } = await findCompactionParent(session);
      if (!parent) throw unavailableTrashedCompaction(session, 'parent-missing');
      session = projectTrashedCompaction(parent, session);
    }
    const response = { ...session, aiName: botNameForSession(session), trashed: found.trashed };
    delete response.checkpoints;
    delete response.pinnedMemory;
    return response;
  });
}

function normalizeMessageRequest(body, rawIdempotencyKey) {
  const text = validateMessageText(cleanText(body.text, 'Message text'));

  const sender = optionalMessageSender(body.sender);
  const source = Object.prototype.hasOwnProperty.call(body, 'source')
    ? cleanName(body.source, 80, 'Message source')
    : '';
  const providerKey = Object.prototype.hasOwnProperty.call(body, 'providerKey')
    ? cleanName(body.providerKey, 80, 'Provider key')
    : '';
  const idempotencyKey = normalizeIdempotencyKey(rawIdempotencyKey || body.idempotencyKey);
  const idempotencyPayload = createMessageRequestPayload({ text, sender, source, providerKey });
  const idempotencyFingerprint = idempotencyKey ? fingerprintMessageRequest(idempotencyPayload) : '';

  return {
    text,
    sender,
    source,
    providerKey,
    idempotencyKey,
    idempotencyPayload,
    idempotencyFingerprint
  };
}

async function addMessage(sessionId, body, rawIdempotencyKey) {
  const safeSessionId = validateId(sessionId, SESSION_ID_PATTERN, 'Session ID');
  const request = normalizeMessageRequest(body, rawIdempotencyKey);
  return addCompactedSessionMessageRecoverably(safeSessionId, request);
}

async function updateMessage(sessionId, messageId, body) {
  const safeSessionId = validateId(sessionId, SESSION_ID_PATTERN, 'Session ID');
  const safeMessageId = validateId(messageId, MESSAGE_ID_PATTERN, 'Message ID');
  const text = validateMessageText(cleanText(body.text, 'Message text'));
  const sender = optionalMessageSender(body.sender);
  return updateSessionMessageRecoverably(safeSessionId, safeMessageId, {
    text,
    ...(sender ? { sender } : {})
  });
}

async function deleteMessage(sessionId, messageId) {
  const safeSessionId = validateId(sessionId, SESSION_ID_PATTERN, 'Session ID');
  const safeMessageId = validateId(messageId, MESSAGE_ID_PATTERN, 'Message ID');
  await deleteSessionMessageRecoverably(safeSessionId, safeMessageId);
}

async function pinSession(sessionId, body) {
  const safeSessionId = validateId(sessionId, SESSION_ID_PATTERN, 'Session ID');
  const pinnedFolderId = optionalFolderId(body.pinnedFolderId);
  const result = await syncSessionMetadataRecoverably(safeSessionId, { pinnedFolderId });
  return summarizeSession(result.session, result.dateDir, result.trashed);
}

async function moveSessionToTrash(sessionId) {
  const safeSessionId = validateId(sessionId, SESSION_ID_PATTERN, 'Session ID');
  const found = await findSessionFile(safeSessionId);
  if (!found) throw appError(404, 'Session not found.');
  await moveSessionToTrashRecoverably(safeSessionId, found.dateDir);
}

async function listTrash() {
  await ensureBaseFiles();
  const files = await fs.readdir(TRASH_DIR).catch(() => []);
  const sessions = [];
  for (const file of files.filter((f) => f.endsWith('.json'))) {
    const session = await readSessionRecord(path.join(TRASH_DIR, file), { trashed: true });
    if (session.kind === 'compacted' && !(await findSessionFile(session.parentSessionId, true))) continue;
    sessions.push(summarizeSession(session, null, true));
  }
  sessions.sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0));
  return sessions;
}

async function restoreSessionFromTrash(sessionId) {
  const safeSessionId = validateId(sessionId, SESSION_ID_PATTERN, 'Session ID');
  const restored = await restoreSessionRecoverably(safeSessionId);
  const restoreDate = dateFolderName(new Date(restored.createdAt));
  return summarizeSession(restored, restoreDate);
}

async function permanentlyDeleteTrashedSession(sessionId) {
  const safeSessionId = validateId(sessionId, SESSION_ID_PATTERN, 'Session ID');
  await permanentlyDeleteTrashRecoverably(safeSessionId);
}

module.exports = {
  listSessions,
  recentChats,
  createSession,
  upsertCompactedSession,
  getCheckpointHistory,
  restoreCheckpoint,
  planSessionCompaction,
  checkSessionCompaction,
  advanceSessionCompaction,
  updateSessionMetadata,
  updateBotName,
  getSessionExport,
  readSession,
  getPinnedMemory,
  mutatePinnedMemory,
  addMessage,
  updateMessage,
  deleteMessage,
  pinSession,
  moveSessionToTrash,
  listTrash,
  restoreSessionFromTrash,
  permanentlyDeleteTrashedSession
};
