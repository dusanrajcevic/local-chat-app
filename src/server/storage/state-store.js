const { appError } = require('../errors');
const { STATE_FILE } = require('../config');
const { ensureBaseFiles, writeJson, withLock } = require('./file-store');
const { CURRENT_SCHEMA_VERSION, readStateDocument } = require('./record-validation');

async function getAppState() {
  await ensureBaseFiles();
  return readStateDocument(STATE_FILE);
}

async function assertActiveSession(expectedSessionId, state = null) {
  if (
    expectedSessionId !== undefined &&
    ((state || (await getAppState())).activeSessionId ?? null) !== expectedSessionId
  ) {
    throw appError(409, 'The active Local Chat session changed. Try again.', { code: 'active_session_changed' });
  }
}

async function setActiveSessionId(sessionId, expectedSessionId) {
  return withLock(STATE_FILE, async () => {
    const state = await getAppState();
    await assertActiveSession(expectedSessionId, state);
    state.schemaVersion = CURRENT_SCHEMA_VERSION;
    state.activeSessionId = sessionId || null;
    state.updatedAt = new Date().toISOString();
    await writeJson(STATE_FILE, state);
    return state;
  });
}

async function clearActiveSessionIf(sessionId) {
  return withLock(STATE_FILE, async () => {
    const state = await getAppState();
    if (state.activeSessionId !== sessionId) return state;
    state.schemaVersion = CURRENT_SCHEMA_VERSION;
    state.activeSessionId = null;
    state.updatedAt = new Date().toISOString();
    await writeJson(STATE_FILE, state);
    return state;
  });
}

module.exports = { assertActiveSession, getAppState, setActiveSessionId, clearActiveSessionIf };
