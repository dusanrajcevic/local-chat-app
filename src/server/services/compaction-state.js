const { appError } = require('../errors');
const nodeCrypto = require('node:crypto');
const { COMPACTION_MEMORY_VERSION, computeCoveredMessagesDigest } = require('./compaction-contract');

const MESSAGE_CONFLICT_FIELDS = [
  'id',
  'sender',
  'text',
  'createdAt',
  'updatedAt',
  'clientIdempotencyKey',
  'clientIdempotencyFingerprint',
  'source',
  'providerKey'
];

function compactionVersion(compactionOrSession) {
  const compaction = compactionOrSession?.compaction || compactionOrSession;
  return compaction?.version === COMPACTION_MEMORY_VERSION ? 2 : 1;
}

function canonicalMessageForRevision(message) {
  const canonical = {
    id: message.id,
    sender: message.sender,
    text: message.text,
    createdAt: message.createdAt
  };
  for (const field of ['updatedAt', 'clientIdempotencyKey', 'clientIdempotencyFingerprint', 'source', 'providerKey']) {
    if (message[field] !== undefined) canonical[field] = message[field];
  }
  return canonical;
}

function canonicalizeRevisionValue(value) {
  if (Array.isArray(value)) return value.map(canonicalizeRevisionValue);
  if (value && typeof value === 'object') {
    const sorted = {};
    for (const key of Object.keys(value).sort()) sorted[key] = canonicalizeRevisionValue(value[key]);
    return sorted;
  }
  return value;
}

function computeChildRevision(child, messageLimit) {
  if (!child || typeof child !== 'object') {
    throw new TypeError('Compaction child revision requires a stored child session.');
  }
  const messages = Array.isArray(child.messages) ? child.messages : [];
  const limit = messageLimit === undefined ? messages.length : messageLimit;
  if (!Number.isInteger(limit) || limit < 0) {
    throw new RangeError('Compaction child revision message limit must be a non-negative integer.');
  }
  const prefix = messages.slice(0, limit).map(canonicalMessageForRevision);
  const canonical = {
    id: child.id,
    compaction: child.compaction,
    messages: prefix
  };
  const digest = nodeCrypto
    .createHash('sha256')
    .update(JSON.stringify(canonicalizeRevisionValue(canonical)), 'utf8')
    .digest('hex');
  return `rev:${limit}:${digest}`;
}

function childRevisionMatches(child, revision) {
  if (typeof revision !== 'string') return false;
  const match = /^rev:(\d+):([a-f0-9]{64})$/.exec(revision);
  if (!match) return false;
  const limit = Number(match[1]);
  if (!Number.isSafeInteger(limit)) return false;
  try {
    return computeChildRevision(child, limit) === revision;
  } catch {
    return false;
  }
}

function verifyV2SnapshotAgainstParent(parent, child) {
  if (compactionVersion(child) !== 2) {
    return { valid: false, reason: 'not-v2', coveredMessageCount: null };
  }
  if (child.compaction.invalidatedAt) {
    return {
      valid: false,
      reason: child.compaction.invalidatedReason || 'invalidated',
      coveredMessageCount: null
    };
  }
  const snapshot = child.compaction.snapshot;
  const messages = Array.isArray(parent?.messages) ? parent.messages : [];
  if (!snapshot || !Number.isInteger(snapshot.coveredMessageCount) || snapshot.coveredMessageCount < 1) {
    return { valid: false, reason: 'invalid-snapshot', coveredMessageCount: null };
  }
  const coveredMessageCount = snapshot.coveredMessageCount;
  if (coveredMessageCount > messages.length) {
    return { valid: false, reason: 'coverage-unavailable', coveredMessageCount: null };
  }
  if (messages[coveredMessageCount - 1]?.id !== snapshot.lastCoveredMessageId) {
    return { valid: false, reason: 'boundary-mismatch', coveredMessageCount: null };
  }
  let digest;
  try {
    digest = computeCoveredMessagesDigest(messages.slice(0, coveredMessageCount));
  } catch {
    return { valid: false, reason: 'digest-unavailable', coveredMessageCount: null };
  }
  if (digest !== snapshot.coveredDigest) {
    return { valid: false, reason: 'digest-mismatch', coveredMessageCount: null };
  }
  return {
    valid: true,
    reason: null,
    coveredMessageCount,
    boundary: {
      throughMessageId: snapshot.lastCoveredMessageId,
      memory: child.compaction.memory,
      sourceMessageCount: coveredMessageCount
    }
  };
}

function canonicalConflictValue(message, field) {
  if (field === 'updatedAt' || field === 'clientIdempotencyKey' || field === 'clientIdempotencyFingerprint') {
    return message[field] === undefined ? null : message[field];
  }
  if (field === 'source' || field === 'providerKey') return message[field] || '';
  return message[field];
}

function messageCopiesConflict(left, right) {
  return MESSAGE_CONFLICT_FIELDS.some(
    (field) => canonicalConflictValue(left, field) !== canonicalConflictValue(right, field)
  );
}

function detectCompactedCopyConflicts(parent, child) {
  const parentMessages = Array.isArray(parent?.messages) ? parent.messages : [];
  const childMessages = Array.isArray(child?.messages) ? child.messages : [];
  const parentById = new Map();
  parentMessages.forEach((message, index) => {
    if (!parentById.has(message.id)) parentById.set(message.id, { message, index });
  });
  const conflicts = [];

  for (const message of childMessages) {
    const parentEntry = parentById.get(message.id);
    if (!parentEntry) {
      conflicts.push({ messageId: message.id, type: 'child-only' });
      continue;
    }
    if (messageCopiesConflict(parentEntry.message, message)) {
      conflicts.push({ messageId: message.id, type: 'content-mismatch' });
    }
  }

  const boundaryIndex = parentMessages.findIndex((message) => message.id === child?.compaction?.throughMessageId);
  if (boundaryIndex >= 0) {
    const suffix = parentMessages.slice(boundaryIndex + 1);
    const suffixById = new Map(suffix.map((message) => [message.id, message]));
    const childIds = childMessages.map((message) => message.id);
    const childSet = new Set(childIds);
    const expectedOrder = suffix.filter((message) => childSet.has(message.id)).map((message) => message.id);
    const childOrder = childIds.filter((messageId) => suffixById.has(messageId));
    if (
      expectedOrder.length === childOrder.length &&
      expectedOrder.some((messageId, index) => messageId !== childOrder[index])
    ) {
      conflicts.push({ messageId: null, type: 'order-mismatch' });
    }
  }

  const unique = [];
  const seen = new Set();
  for (const conflict of conflicts) {
    const key = `${conflict.type}:${conflict.messageId || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(conflict);
  }
  return unique;
}

function cloneStoredMessage(message) {
  return { ...message };
}

function suffixMessagesForCoverage(parent, coveredMessageCount) {
  const messages = Array.isArray(parent?.messages) ? parent.messages : [];
  return messages.slice(coveredMessageCount).map(cloneStoredMessage);
}

function compactedBoundaryIndex(parent, child) {
  const messages = Array.isArray(parent?.messages) ? parent.messages : [];
  if (compactionVersion(child) === 2) {
    const snapshot = child.compaction.snapshot;
    const covered = snapshot.coveredMessageCount;
    if (
      Number.isInteger(covered) &&
      covered >= 1 &&
      covered <= messages.length &&
      messages[covered - 1]?.id === snapshot.lastCoveredMessageId
    ) {
      return covered;
    }
    const lastIndex = messages.findIndex((message) => message.id === snapshot.lastCoveredMessageId);
    return lastIndex >= 0 ? lastIndex + 1 : null;
  }
  const index = messages.findIndex((message) => message.id === child?.compaction?.throughMessageId);
  return index >= 0 ? index + 1 : null;
}

function assertConsistentCopies(parent, child, { detached = false } = {}) {
  const conflicts = detectCompactedCopyConflicts(parent, child);
  if (!conflicts.length) return;
  const description = detached
    ? 'Save both versions, reconcile the conflicting messages in the archive and trash files, then retry restore.'
    : 'Save both versions and reconcile the copies, or plan again with rebuildFromParent: true to use the parent.';
  throw appError(409, 'Conflicting compacted messages. ' + description, {
    code: 'legacy_conflict',
    action: 'resolve_legacy_conflict',
    details: {
      conflicts,
      resolution: detached
        ? { action: 'reconcile_copies', description }
        : { action: 'rebuild_from_parent', description, retry: { rebuildFromParent: true } }
    }
  });
}

function recordDigest(value) {
  return 'sha256:' + nodeCrypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function detachEvidence(parent, child) {
  // Only an unchanged, previously shared copy may be discarded after a parent deletion.
  const consistent = detectCompactedCopyConflicts(parent, child).length === 0;
  const boundary = compactedBoundaryIndex(parent, child);
  return {
    ...(consistent ? { sharedRevision: computeChildRevision(child) } : {}),
    ...(compactionVersion(child) === 1 && boundary
      ? { prefixDigest: recordDigest(parent.messages.slice(0, boundary)) }
      : {})
  };
}

function reconcileDetachedChild(parent, child, startedAt) {
  const evidence = child.detached;
  if (evidence?.sharedRevision !== computeChildRevision(child)) {
    assertConsistentCopies(parent, child, { detached: true });
  }
  const boundary = compactedBoundaryIndex(parent, child);
  const valid =
    compactionVersion(child) === 2
      ? verifyV2SnapshotAgainstParent(parent, child).valid
      : boundary && (!evidence || evidence.prefixDigest === recordDigest(parent.messages.slice(0, boundary)));
  if (!valid && !child.compaction.invalidatedAt) {
    child.compaction.invalidatedAt = startedAt;
    child.compaction.invalidatedReason = 'parent-changed-while-detached';
  }
  child.messages = suffixMessagesForCoverage(parent, boundary ?? 0);
  delete child.detached;
}

module.exports = {
  assertConsistentCopies,
  detachEvidence,
  recordDigest,
  reconcileDetachedChild,
  childRevisionMatches,
  compactedBoundaryIndex,
  compactionVersion,
  computeChildRevision,
  detectCompactedCopyConflicts,
  suffixMessagesForCoverage,
  verifyV2SnapshotAgainstParent
};
