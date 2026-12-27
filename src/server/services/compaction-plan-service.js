const { appError } = require('../errors');
const { computeCoveredMessagesDigest, createCompactionSnapshot } = require('./compaction-contract');
const {
  compactionVersion,
  computeChildRevision,
  detectCompactedCopyConflicts,
  verifyV2SnapshotAgainstParent
} = require('./compaction-state');
const { createCompactionPlan } = require('./compaction-plan-store');
const { planCompaction } = require('./compaction-planner');
const { withMutationConsistency, resolveCompactionRelationship } = require('../storage/mutation-coordinator');

function cloneMessages(messages) {
  return messages.map((message) => ({ ...message }));
}

function legacyConflictError(conflicts) {
  return appError(
    409,
    'Existing compacted copies conflict with the parent transcript; rebuild from the parent before continuing.',
    {
      code: 'legacy_conflict',
      action: 'resolve_legacy_conflict',
      details: {
        conflicts,
        resolution: {
          action: 'rebuild_from_parent',
          description:
            'Plan again with rebuildFromParent: true to replace the conflicting legacy compacted child from the parent transcript.',
          retry: { rebuildFromParent: true }
        }
      }
    }
  );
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
    if (child) {
      const conflicts = detectCompactedCopyConflicts(parent, child);
      if (conflicts.length > 0 && !options.rebuildFromParent) {
        throw legacyConflictError(conflicts);
      }
    }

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

    const requestIdArgument = options.requestId ? { requestId: options.requestId } : {};
    const result = planCompaction(messages, {
      ...requestIdArgument,
      ...(boundary ? { boundary } : {})
    });

    if (result.status !== 'ready') {
      const noopPlan = createCompactionPlan({
        requestId: options.requestId || null,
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
      requestId: options.requestId || null,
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
