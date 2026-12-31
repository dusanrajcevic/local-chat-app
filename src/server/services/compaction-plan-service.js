const {
  MAX_REQUEST_TOKENS,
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
const { planCompaction } = require('./compaction-planner');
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
    const result = planCompaction(messages, {
      requestId,
      ...planning,
      boundary
    });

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
      requestCount: result.batch ? Math.ceil(result.estimates.eligibleMessages / result.batch.messages.length) : 0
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
    rebuildRequired: plan.rebuildRequired
  };
}

async function checkAutomaticCompactionBatch(sessionId, request) {
  return withMutationConsistency(async () => {
    const pair = await resolveCompactionRelationship(sessionId);
    const plan = await validateCompactionBatch(pair, request, { preflight: true });
    await assertActiveSession(sessionId);
    if (plan.activeSessionId !== sessionId) throw appError(409, 'The planned session changed.');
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
  createCompactionPlanForSession,
  checkAutomaticCompactionBatch,
  nextCompactionBatch
};
