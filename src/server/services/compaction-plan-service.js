const { randomUUID } = require('node:crypto');
const { appError } = require('../errors');
const { computeCoveredMessagesDigest, createCompactionSnapshot } = require('./compaction-contract');
const {
  compactionVersion,
  computeChildRevision,
  assertConsistentCopies,
  verifyV2SnapshotAgainstParent
} = require('./compaction-state');
const { createCompactionPlan } = require('./compaction-plan-store');
const { planCompaction } = require('./compaction-planner');
const { withMutationConsistency, resolveCompactionRelationship } = require('../storage/mutation-coordinator');

function cloneMessages(messages) {
  return messages.map((message) => ({ ...message }));
}

async function createCompactionPlanForSession(sessionId, options = {}) {
  return withMutationConsistency(async () => {
    const relationship = await resolveCompactionRelationship(sessionId);
    const { parent, parentDateDir, child, childFound, childSessionId } = relationship;
    const messages = Array.isArray(parent.messages) ? parent.messages : [];
    if (messages.length === 0 && !child?.compaction?.invalidatedAt) {
      throw appError(409, 'Cannot plan compaction for a session with no messages.', {
        code: 'no_messages',
        action: 'replan'
      });
    }

    const childVersion = child ? compactionVersion(child) : null;
    if (child && !options.rebuildFromParent) assertConsistentCopies(parent, child);

    let boundary = null;
    let rebuildRequired = false;
    if (child && childVersion === 2) {
      const verification = verifyV2SnapshotAgainstParent(parent, child);
      if (verification.valid && !options.rebuildFromParent) {
        boundary = {
          throughMessageId: child.compaction.throughMessageId,
          sourceMessageCount: child.compaction.snapshot.coveredMessageCount,
          memory: child.compaction.memory,
          text: child.compaction.text
        };
      } else {
        rebuildRequired = true;
      }
    } else if (child && childVersion === 1) {
      // A legacy record has no structured memory; recompute from the parent
      // rather than guessing how to continue from its plain-text summary.
      rebuildRequired = true;
    }

    const requestId = options.requestId ?? `handoff:req:${randomUUID()}`;
    const result = planCompaction(messages, {
      requestId,
      ...(boundary ? { boundary } : {})
    });

    if (result.status !== 'ready') {
      const noopPlan = createCompactionPlan({
        requestId,
        providerKey: options.providerKey || '',
        parentSessionId: parent.id,
        childSessionId,
        parentDateDir,
        childDateDir: childFound?.dateDir || parentDateDir,
        snapshot: null,
        plannedDigest: null,
        allowLegacyConflict: Boolean(options.rebuildFromParent),
        rebuildRequired,
        invalidated: Boolean(child?.compaction?.invalidatedAt)
      });
      return {
        requestId,
        planId: noopPlan.id,
        expiresAt: noopPlan.expiresAt,
        parentSessionId: parent.id,
        status: result.status,
        reason: result.reason,
        warning: result.warning,
        estimates: result.estimates,
        previousMemory: result.previousSummary?.memory ?? null,
        nextBatch: null,
        ...(rebuildRequired && result.reason === 'no_eligible_messages' ? { continuationSessionId: parent.id } : {}),
        rebuildRequired
      };
    }

    const coveredMessageCount = result.batch.endIndex + 1;
    const baseChildRevision = child ? computeChildRevision(child) : null;
    const snapshot = createCompactionSnapshot({
      parentSessionId: parent.id,
      baseChildRevision,
      messages,
      coveredMessageCount
    });
    const plannedDigest = computeCoveredMessagesDigest(messages);
    const plan = createCompactionPlan({
      requestId,
      providerKey: options.providerKey || '',
      parentSessionId: parent.id,
      childSessionId,
      parentDateDir,
      childDateDir: childFound?.dateDir || parentDateDir,
      snapshot,
      plannedDigest,
      allowLegacyConflict: Boolean(options.rebuildFromParent),
      rebuildRequired,
      invalidated: Boolean(child?.compaction?.invalidatedAt)
    });

    return {
      requestId,
      planId: plan.id,
      expiresAt: plan.expiresAt,
      parentSessionId: parent.id,
      status: result.status,
      reason: result.reason,
      warning: result.warning,
      estimates: result.estimates,
      previousMemory: result.previousSummary?.memory ?? null,
      nextBatch: {
        messages: cloneMessages(result.batch.messages),
        count: result.batch.count,
        startIndex: result.batch.startIndex,
        endIndex: result.batch.endIndex,
        startNumber: result.batch.startNumber,
        endNumber: result.batch.endNumber,
        firstMessageId: result.batch.firstMessageId,
        lastMessageId: result.batch.lastMessageId,
        throughMessageId: result.batch.throughMessageId,
        estimatedTokens: result.batch.estimatedTokens
      },
      rebuildRequired
    };
  });
}

module.exports = { createCompactionPlanForSession };
