const { computeCoveredMessagesDigest, renderCompactionMemoryMarkdown } = require('./compaction-contract');

const CHECKPOINT_LIMIT = 5;
const RETENTION_NOTICE =
  'Local Chat keeps up to five previous memory revisions. Adding a checkpoint when history is full drops the oldest.';

function checkpointFromCompaction(compaction) {
  if (!compaction || compaction.invalidatedAt) return null;
  const snapshot = compaction.snapshot;
  const coveredDigest = snapshot?.coveredDigest ?? compaction.coveredDigest;
  if (!coveredDigest) return null;
  return {
    id: compaction.requestId,
    createdAt: compaction.createdAt,
    providerKey: compaction.providerKey || '',
    coveredMessageCount: compaction.sourceMessageCount,
    lastCoveredMessageId: compaction.throughMessageId,
    coveredDigest,
    ...(snapshot ? { memory: compaction.memory } : { text: compaction.text })
  };
}

function checkpointMatchesParent(parent, revision) {
  if (!revision) return false;
  const count = revision.coveredMessageCount;
  return (
    parent.messages[count - 1]?.id === revision.lastCoveredMessageId &&
    computeCoveredMessagesDigest(parent.messages.slice(0, count)) === revision.coveredDigest
  );
}

function checkpointText(revision) {
  return revision.memory ? renderCompactionMemoryMarkdown(revision.memory) : revision.text;
}

function pruneInvalidCheckpoints(parent, child) {
  if (child.checkpoints) {
    child.checkpoints = child.checkpoints.filter((revision) => checkpointMatchesParent(parent, revision));
  }
}

function redactInvalidMemory(child) {
  const compaction = child.compaction;
  const text = 'Memory removed after a change to the original archive.';
  if (compaction.version === 2) {
    compaction.memory = {
      objective: text,
      constraints: [],
      decisions: [],
      facts: [],
      completed: [],
      openIssues: [],
      nextActions: [],
      corrections: []
    };
    compaction.text = renderCompactionMemoryMarkdown(compaction.memory);
  } else {
    compaction.text = text;
  }
}

module.exports = {
  CHECKPOINT_LIMIT,
  RETENTION_NOTICE,
  checkpointFromCompaction,
  checkpointMatchesParent,
  checkpointText,
  pruneInvalidCheckpoints,
  redactInvalidMemory
};
