const {
  MAX_REQUEST_TOKENS,
  AUTOMATIC_RESPONSE_FRAMING_TOKENS,
  resolvePreferences,
  normalizeProviderBudget
} = require('../../../browser-extension/compaction-preferences');
const { estimatePlannedContinuation, DEFAULT_CONTINUATION_CONTEXT_BUDGET_TOKENS } = require('./export-service');
const { measureWorkingContext } = require('./context-estimate-service');
const { randomUUID } = require('node:crypto');
const { appError } = require('../errors');
const { computeCoveredMessagesDigest, createCompactionSnapshot } = require('./compaction-contract');
const {
  compactionVersion,
  computeChildRevision,
  assertConsistentCopies,
  verifyV2SnapshotAgainstParent
} = require('./compaction-state');
const { CHECKPOINT_LIMIT, RETENTION_NOTICE } = require('./compaction-checkpoints');
const { createCompactionPlan } = require('./compaction-plan-store');
const { planCompaction, estimateTokens } = require('./compaction-planner');
const { buildCompactionPromptV2 } = require('../../../browser-extension/compaction-prompt-v2');
const { assertActiveSession } = require('../storage/state-store');
const {
  validateCompactionBatch,
  withMutationConsistency,
  resolveCompactionRelationship
} = require('../storage/mutation-coordinator');

function compactionPlanningOptions(preferences, budget) {
  try {
    const settings = preferences === undefined ? undefined : resolvePreferences(preferences);
    const providerBudget = normalizeProviderBudget(budget);
    return {
      settings,
      providerBudget,
      config: {
        summaryTargetTokens: settings?.summaryTargetTokens,
        retainTokens: settings?.retainTokens,
        inputTokenLimit: Math.min(MAX_REQUEST_TOKENS, providerBudget ?? MAX_REQUEST_TOKENS)
      }
    };
  } catch (error) {
    throw appError(400, error.message);
  }
}

const FOLLOW_UP_REQUEST_ID = `handoff:req:${'0'.repeat(36)}`;
const AUTOMATIC_CAPACITY_WARNING = {
  code: 'automatic_capacity',
  message: 'Estimated provider space cannot fit the full automatic Compact run.',
  suggestion: 'Review a manual plan or use Load past conversations in a fresh provider chat.'
};

function planAutomaticCompaction(messages, { requestId, settings, boundary, observed, budget }) {
  const framing = AUTOMATIC_RESPONSE_FRAMING_TOKENS;
  const remaining = budget - observed;
  const inputTokenLimit = Math.min(remaining, MAX_REQUEST_TOKENS) - framing;
  const config = {
    retainTokens: settings.retainTokens,
    summaryTargetTokens: settings.summaryTargetTokens,
    inputTokenLimit: Math.max(1, inputTokenLimit)
  };
  const result = planCompaction(messages, { requestId, settings, boundary, config });
  const insufficient = () => ({
    ...result,
    status: 'noop',
    reason: AUTOMATIC_CAPACITY_WARNING.code,
    warning: AUTOMATIC_CAPACITY_WARNING,
    batch: null,
    automaticCapacity: null
  });
  if (result.status !== 'ready') return result.warning ? insufficient() : result;
  const firstTokens = result.estimates.promptTokens + result.estimates.outputTargetTokens + framing;
  const following = messages.slice(result.batch.endNumber, result.retainedRange.startIndex);
  let followUpTokens = 0;
  if (following.length) {
    // An accepted memory is at most summaryTargetTokens in compact JSON. The
    // request serializer can expand each byte to six bytes when escaping <>&.
    const followUpPrompt = buildCompactionPromptV2({
      requestId: FOLLOW_UP_REQUEST_ID,
      settings,
      previousMemory: null,
      messages: following,
      summaryTargetTokens: settings.summaryTargetTokens
    });
    followUpTokens =
      estimateTokens(followUpPrompt) + 6 * settings.summaryTargetTokens + settings.summaryTargetTokens + framing;
  }
  if (firstTokens + followUpTokens > remaining || followUpTokens > MAX_REQUEST_TOKENS) {
    return insufficient();
  }
  return {
    ...result,
    automaticCapacity: {
      requestCount: followUpTokens ? 2 : 1,
      totalTokens: firstTokens + followUpTokens,
      followUpTokens
    }
  };
}

function cloneMessages(messages) {
  return messages.map((message) => ({ ...message }));
}

async function createCompactionPlanForSession(sessionId, options = {}) {
  return withMutationConsistency(async () => {
    await assertActiveSession(options.activeSessionId);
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

    const planning = compactionPlanningOptions(options.preferences, options.providerBudget);
    const requestId = options.requestId ?? `handoff:req:${randomUUID()}`;
    const result =
      options.automaticObservedTokens === undefined
        ? planCompaction(messages, { requestId, ...planning, boundary })
        : planAutomaticCompaction(messages, {
            requestId,
            settings: planning.settings,
            boundary,
            observed: options.automaticObservedTokens,
            budget: planning.providerBudget
          });
    if (result.automaticCapacity) {
      planning.automaticCapacity = result.automaticCapacity;
      planning.config.inputTokenLimit = result.estimates.inputTokenLimit;
    }

    const workingContext = measureWorkingContext(child?.id === sessionId ? child : parent, parent);
    const beforeTokens = workingContext.estimatedTokens;
    const { afterTokens, pinTokens } =
      result.status === 'ready'
        ? estimatePlannedContinuation(parent, result.retainedRange, result.estimates.outputTargetTokens)
        : { afterTokens: beforeTokens, pinTokens: 0 };
    const continuationBudget = planning.providerBudget ?? DEFAULT_CONTINUATION_CONTEXT_BUDGET_TOKENS;
    const overflow = afterTokens > continuationBudget;
    const preview = {
      beforeTokens,
      afterTokens,
      pinTokens,
      overflow,
      continuationBudget,
      start: result.batch?.startIndex + 1 || null,
      end: result.status === 'ready' ? result.retainedRange.startIndex : null,
      requestCount:
        result.automaticCapacity?.requestCount ??
        (result.batch ? Math.ceil(result.estimates.eligibleMessages / result.batch.messages.length) : 0)
    };
    if (options.previewOnly) {
      return {
        protocolVersion: 2,
        settings: planning.settings,
        providerBudget: planning.providerBudget,
        status: result.status,
        reason: result.reason,
        warning: result.warning,
        rebuildRequired,
        estimates: result.estimates,
        preview
      };
    }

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
        protocolVersion: 2,
        planId: noopPlan.id,
        expiresAt: noopPlan.expiresAt,
        parentSessionId: parent.id,
        status: result.status,
        settings: planning.settings,
        providerBudget: planning.providerBudget,
        preview,
        reason: result.reason,
        warning: result.warning,
        estimates: result.estimates,
        previousMemory: result.previousSummary?.memory ?? null,
        nextBatch: null,
        ...(child && !rebuildRequired ? { continuationSessionId: child.id } : {}),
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
      coverageEnd: result.retainedRange.startIndex,
      planning,
      summaryTargetTokens: result.estimates.outputTargetTokens,
      activeSessionId: options.activeSessionId,
      allowLegacyConflict: Boolean(options.rebuildFromParent),
      rebuildRequired,
      invalidated: Boolean(child?.compaction?.invalidatedAt)
    });

    return {
      ...readyBatch(plan, result),
      preview,
      retentionNotice: RETENTION_NOTICE,
      willPruneCheckpoint: (child?.checkpoints?.length ?? 0) >= CHECKPOINT_LIMIT
    };
  });
}

function readyBatch(plan, result) {
  return {
    protocolVersion: 2,
    requestId: plan.requestId,
    planId: plan.id,
    expiresAt: plan.expiresAt,
    parentSessionId: plan.parentSessionId,
    status: result.status,
    reason: result.reason,
    warning: result.warning,
    estimates: result.estimates,
    previousMemory: result.previousSummary.memory ?? null,
    nextBatch: { ...result.batch, messages: cloneMessages(result.batch.messages) },
    coverageEnd: plan.coverageEnd,
    summaryTargetTokens: plan.summaryTargetTokens,
    settings: plan.planning?.settings,
    providerBudget: plan.planning?.providerBudget,
    rebuildRequired: plan.rebuildRequired,
    ...(plan.planning?.automaticCapacity ? { automaticCapacity: plan.planning.automaticCapacity } : {})
  };
}

async function checkAutomaticCompactionBatch(sessionId, request) {
  return withMutationConsistency(async () => {
    const pair = await resolveCompactionRelationship(sessionId);
    const plan = await validateCompactionBatch(pair, request, { preflight: true });
    await assertActiveSession(sessionId);
    if (plan.activeSessionId !== sessionId) throw appError(409, 'The planned session changed.');
    if (!plan.planning?.automaticCapacity) throw appError(409, 'An automatic provider capacity plan is required.');
    return { ok: true };
  });
}

async function nextCompactionBatch(sessionId, request) {
  return withMutationConsistency(async () => {
    const pair = await resolveCompactionRelationship(sessionId);
    const plan = await validateCompactionBatch(pair, request);
    const snapshot = plan.snapshot;
    const covered = snapshot.coveredMessageCount;
    if (covered >= plan.coverageEnd) throw appError(409, 'Compaction already reached the final batch.');

    // Reuse the original input window so later appends cannot move the retained tail.
    const messages = pair.parent.messages.slice(0, snapshot.plannedCutoff.messageCount);
    const requestId = `handoff:req:${randomUUID()}`;
    const result = planCompaction(messages, {
      requestId,
      ...plan.planning,
      boundary: {
        throughMessageId: snapshot.lastCoveredMessageId,
        sourceMessageCount: covered,
        memory: request.memory
      }
    });
    const batch = result.batch;
    if (!batch || batch.startIndex !== covered || batch.endNumber <= covered || batch.endNumber > plan.coverageEnd) {
      throw appError(409, result.warning?.message || 'Compaction cannot advance within the planned range.', {
        code: 'plan_stalled'
      });
    }

    const automaticCapacity = plan.planning.automaticCapacity;
    if (
      automaticCapacity &&
      (batch.endNumber !== plan.coverageEnd ||
        result.estimates.promptTokens + result.estimates.outputTargetTokens + AUTOMATIC_RESPONSE_FRAMING_TOKENS >
          automaticCapacity.followUpTokens)
    ) {
      throw appError(409, AUTOMATIC_CAPACITY_WARNING.message, { code: AUTOMATIC_CAPACITY_WARNING.code });
    }

    // Stage only the boundary and the new request. The validated memory travels
    // straight back in the next prompt input and never touches the live child.
    plan.snapshot = createCompactionSnapshot({
      parentSessionId: pair.parent.id,
      baseChildRevision: snapshot.baseChildRevision,
      messages,
      coveredMessageCount: batch.endNumber
    });
    plan.requestId = requestId;
    plan.summaryTargetTokens = result.estimates.outputTargetTokens;
    return readyBatch(plan, result);
  });
}

module.exports = {
  compactionPlanningOptions,
  planAutomaticCompaction,
  createCompactionPlanForSession,
  checkAutomaticCompactionBatch,
  nextCompactionBatch
};
