const { findSessionFile } = require('../src/server/storage/file-store');
const { readSessionRecord } = require('../src/server/storage/record-validation');
const { collectSessionSummaries } = require('../src/server/storage/session-store');

// Inspect crash checkpoints directly. Service reads now complete pending writes.
async function readInterruptedSession(id) {
  const found = await findSessionFile(id, true);
  const session = await readSessionRecord(found.filePath, { expectedId: id, trashed: found.trashed });
  return { ...session, trashed: found.trashed };
}

module.exports = { readInterruptedSession, collectSessionSummaries };
