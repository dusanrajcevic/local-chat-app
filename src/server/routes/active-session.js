const { SESSION_ID_PATTERN } = require('../config');
const { appError } = require('../errors');
const { requireJsonObjectBody } = require('../middleware/request-body');
const { validateId } = require('../validation');
const { asyncRoute } = require('./helpers');
const { getAppState, setActiveSessionId } = require('../storage/state-store');
const { findSessionFile } = require('../storage/file-store');
const { readSessionRecord } = require('../storage/record-validation');
const { summarizeSession, withSharedPinRevision } = require('../services/session-format');

async function summarizeActiveSession(session, dateDir) {
  const summary = summarizeSession(session, dateDir);
  if (summary.kind !== 'compacted') return summary;
  const found = await findSessionFile(summary.parentSessionId);
  if (!found) return summary;
  const parent = await readSessionRecord(found.filePath, { expectedId: summary.parentSessionId });
  return withSharedPinRevision(summary, summarizeSession(parent, found.dateDir));
}

function registerActiveSessionRoutes(app) {
  app.get(
    '/api/active-session',
    asyncRoute(async (req, res) => {
      const state = await getAppState();
      const activeSessionId = state.activeSessionId || null;

      if (!activeSessionId) {
        return res.json({ sessionId: null, session: null, updatedAt: state.updatedAt || null });
      }

      const found = await findSessionFile(activeSessionId);
      if (!found) {
        await setActiveSessionId(null);
        return res.json({ sessionId: null, session: null, updatedAt: state.updatedAt || null });
      }

      const session = await readSessionRecord(found.filePath, { expectedId: activeSessionId });
      res.json({
        sessionId: activeSessionId,
        session: await summarizeActiveSession(session, found.dateDir),
        updatedAt: state.updatedAt || null
      });
    })
  );

  app.put(
    '/api/active-session',
    requireJsonObjectBody,
    asyncRoute(async (req, res) => {
      const sessionId = validateId(req.body.sessionId, SESSION_ID_PATTERN, 'Session ID');
      const found = await findSessionFile(sessionId);
      if (!found) throw appError(404, 'Session not found.');

      const session = await readSessionRecord(found.filePath, { expectedId: sessionId });
      const expectedSessionId =
        req.body.expectedSessionId == null
          ? req.body.expectedSessionId
          : validateId(req.body.expectedSessionId, SESSION_ID_PATTERN, 'Expected session ID');
      await setActiveSessionId(sessionId, expectedSessionId);
      res.json({
        ok: true,
        sessionId,
        session: summarizeSession(session, found.dateDir),
        updatedAt: new Date().toISOString()
      });
    })
  );

  app.delete(
    '/api/active-session',
    asyncRoute(async (req, res) => {
      await setActiveSessionId(null);
      res.json({ ok: true, sessionId: null, session: null });
    })
  );
}

module.exports = { registerActiveSessionRoutes };
