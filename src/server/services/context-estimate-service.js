const { MESSAGE_ID_PATTERN, SESSION_ID_PATTERN } = require('../config');
const { validateId } = require('../validation');
const { withMutationConsistency, resolveCompactionRelationship } = require('../storage/mutation-coordinator');
const { botNameForSession } = require('./session-format');
const { assertConsistentCopies, compactionVersion, verifyV2SnapshotAgainstParent } = require('./compaction-state');
const {
  buildChatExport,
  estimatePlannedContinuation,
  DEFAULT_CONTINUATION_CONTEXT_BUDGET_TOKENS
} = require('./export-service');
const { ESTIMATOR_ID, estimateMessageTokens, planCompaction } = require('./compaction-planner');

const OBSERVED_TAIL_ESTIMATOR_ID = ESTIMATOR_ID;

function sumMessageTokens(messages) {
  if (!Array.isArray(messages)) return 0;
  return messages.reduce((total, message) => total + estimateMessageTokens(message), 0);
}

function contextBoundaryMessageId(session) {
  const messages = Array.isArray(session?.messages) ? session.messages : [];
  if (messages.length) return messages.at(-1).id;
  if (session?.kind !== 'compacted') return null;
  if (compactionVersion(session) === 2 && typeof session.compaction?.snapshot?.lastCoveredMessageId === 'string') {
    return session.compaction.snapshot.lastCoveredMessageId;
  }
  return typeof session?.compaction?.throughMessageId === 'string' ? session.compaction.throughMessageId : null;
}

function measureWorkingContext(target, parent) {
  try {
    const artifact = buildChatExport(target, {
      ...(target.kind === 'compacted' ? { parent } : {}),
      includePins: true,
      getBotName: (session) => botNameForSession(session)
    });
    const { context } = artifact;
    return {
      available: true,
      estimator: context.estimator,
      estimatedTokens: context.estimatedTokens,
      characterCount: context.characterCount,
      byteCount: context.byteCount,
      kind: context.kind,
      compactionVersion: context.compactionVersion,
      coveredMessageCount: context.coveredMessageCount,
      retainedMessageCount: context.retainedMessageCount,
      ...(context.pinnedContextCount ? { pinnedContextEstimatedTokens: context.pinnedContextEstimatedTokens } : {}),
      partialHistory: context.kind === 'compacted'
    };
  } catch (error) {
    return {
      available: false,
      estimator: error?.estimator || ESTIMATOR_ID,
      estimatedTokens: null,
      characterCount: null,
      byteCount: null,
      kind: target?.kind === 'compacted' ? 'compacted' : 'full-transcript',
      compactionVersion: target?.kind === 'compacted' ? compactionVersion(target) : null,
      coveredMessageCount: null,
      retainedMessageCount: null,
      partialHistory: target?.kind === 'compacted',
      reason: error?.code || 'unavailable'
    };
  }
}

function compactionEstimate(parent, child, workingContext, options) {
  const messages = Array.isArray(parent?.messages) ? parent.messages : [];
  const base = {
    available: true,
    status: 'noop',
    reason: null,
    warning: null,
    rebuildRequired: false,
    beforeTokens: workingContext.available ? workingContext.estimatedTokens : sumMessageTokens(messages),
    afterTokens: workingContext.available ? workingContext.estimatedTokens : sumMessageTokens(messages),
    reductionTokens: 0,
    eligibleMessages: 0,
    retainedMessages: 0,
    batchMessages: 0,
    previousSummaryTokens: 0,
    retainedTokens: 0,
    estimatedContinuationTokens: null,
    estimator: ESTIMATOR_ID
  };

  let boundary = null;
  if (child) {
    if (compactionVersion(child) === 2) {
      const verification = verifyV2SnapshotAgainstParent(parent, child);
      if (verification.valid) {
        boundary = {
          throughMessageId: child.compaction.throughMessageId,
          sourceMessageCount: child.compaction.snapshot.coveredMessageCount,
          memory: child.compaction.memory,
          text: child.compaction.text
        };
      } else {
        base.rebuildRequired = true;
      }
    } else {
      // Legacy V1 summaries cannot be continued safely; estimate a rebuild.
      base.rebuildRequired = true;
    }
  }

  try {
    if (child) assertConsistentCopies(parent, child);
  } catch (error) {
    return {
      ...base,
      available: false,
      reason: error?.code || 'unavailable'
    };
  }

  const result = planCompaction(messages, { ...options, boundary });
  const estimates = result.estimates || {};
  const plannedContinuationTokens =
    result.status === 'ready'
      ? estimatePlannedContinuation(parent, result.retainedRange, estimates.outputTargetTokens).afterTokens
      : estimates.estimatedContinuationTokens;
  const afterTokens =
    result.status === 'ready'
      ? plannedContinuationTokens
      : workingContext.available
        ? workingContext.estimatedTokens
        : base.beforeTokens;
  const beforeTokens = base.beforeTokens;
  const continuationBudget = options?.providerBudget ?? DEFAULT_CONTINUATION_CONTEXT_BUDGET_TOKENS;
  const reductionTokens =
    Number.isFinite(beforeTokens) && Number.isFinite(afterTokens) ? Math.max(0, beforeTokens - afterTokens) : 0;

  return {
    ...base,
    status: result.status,
    reason: result.reason,
    warning: result.warning
      ? {
          code: result.warning.code,
          message: result.warning.message,
          suggestion: result.warning.suggestion
        }
      : null,
    rebuildRequired: base.rebuildRequired,
    ...(options?.settings
      ? { preset: options.settings.preset, continuationBudget, overflow: afterTokens > continuationBudget }
      : {}),
    beforeTokens,
    afterTokens,
    reductionTokens,
    eligibleMessages: Number(estimates.eligibleMessages || 0),
    retainedMessages: Number(estimates.retainedMessages || 0),
    batchMessages: Number(estimates.batchMessages || 0),
    previousSummaryTokens: Number(estimates.previousSummaryTokens || 0),
    retainedTokens: Number(estimates.retainedTokens || 0),
    estimatedContinuationTokens: Number.isFinite(plannedContinuationTokens) ? plannedContinuationTokens : null
  };
}

function observedTailEstimate(parentMessages, anchorMessageId) {
  const messages = Array.isArray(parentMessages) ? parentMessages : [];
  const anchor = typeof anchorMessageId === 'string' && anchorMessageId ? anchorMessageId : null;
  if (!anchor) {
    return {
      estimator: OBSERVED_TAIL_ESTIMATOR_ID,
      anchorMessageId: null,
      anchorFound: true,
      appendedMessageCount: messages.length,
      appendedEstimatedTokens: sumMessageTokens(messages)
    };
  }
  const index = messages.findIndex((message) => message.id === anchor);
  if (index < 0) {
    return {
      estimator: OBSERVED_TAIL_ESTIMATOR_ID,
      anchorMessageId: anchor,
      anchorFound: false,
      appendedMessageCount: 0,
      appendedEstimatedTokens: 0
    };
  }
  const tail = messages.slice(index + 1);
  return {
    estimator: OBSERVED_TAIL_ESTIMATOR_ID,
    anchorMessageId: anchor,
    anchorFound: true,
    appendedMessageCount: tail.length,
    appendedEstimatedTokens: sumMessageTokens(tail)
  };
}

async function estimateSessionContext(sessionId, options = {}) {
  const safeSessionId = validateId(sessionId, SESSION_ID_PATTERN, 'Session ID');
  const anchorMessageId =
    options.anchorMessageId === undefined || options.anchorMessageId === null || options.anchorMessageId === ''
      ? null
      : validateId(options.anchorMessageId, MESSAGE_ID_PATTERN, 'Anchor message ID');

  return withMutationConsistency(async () => {
    const { parent, child } = await resolveCompactionRelationship(safeSessionId);
    const target = child && child.id === safeSessionId ? child : parent;
    const parentMessages = Array.isArray(parent.messages) ? parent.messages : [];
    const targetMessages = Array.isArray(target.messages) ? target.messages : [];
    const archivedTokens = sumMessageTokens(parentMessages);
    const workingContext = measureWorkingContext(target, parent);
    const compaction = compactionEstimate(parent, child, workingContext, options.planning);

    return {
      sessionId: target.id,
      kind: target.kind === 'compacted' ? 'compacted' : 'normal',
      compactionVersion: target.kind === 'compacted' ? compactionVersion(target) : null,
      updatedAt: target.updatedAt || null,
      estimator: ESTIMATOR_ID,
      messageCount: targetMessages.length,
      archiveMessageCount: parentMessages.length,
      partialHistory: target.kind === 'compacted',
      archived: {
        estimator: ESTIMATOR_ID,
        messageCount: parentMessages.length,
        estimatedTokens: archivedTokens
      },
      workingContext,
      compaction,
      contextBoundaryMessageId: contextBoundaryMessageId(target),
      observedTail: observedTailEstimate(parentMessages, anchorMessageId)
    };
  });
}

module.exports = {
  OBSERVED_TAIL_ESTIMATOR_ID,
  estimateSessionContext,
  measureWorkingContext,
  observedTailEstimate,
  sumMessageTokens
};
