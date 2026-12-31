const nodeCrypto = require('node:crypto');

const DEFAULT_PLAN_TTL_MS = 10 * 60 * 1000;
const plans = new Map();

function configuredTtlMs() {
  const value = Number(process.env.LOCAL_CHAT_COMPACTION_PLAN_TTL_MS);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_PLAN_TTL_MS;
}

function pruneStale(now) {
  for (const [planId, plan] of plans) {
    if (plan.expiresAtMs + 60 * 60 * 1000 <= now) plans.delete(planId);
    else if (plan.expiresAtMs <= now) plan.planning = undefined;
  }
}

function createCompactionPlan({
  requestId,
  providerKey,
  parentSessionId,
  childSessionId,
  parentDateDir,
  childDateDir,
  snapshot,
  plannedDigest,
  planning,
  coverageEnd,
  summaryTargetTokens,
  activeSessionId,
  allowLegacyConflict,
  rebuildRequired,
  invalidated
}) {
  const now = Date.now();
  pruneStale(now);
  const id = `plan:${now}:${nodeCrypto.randomBytes(8).toString('hex')}`;
  const ttlMs = configuredTtlMs();
  const plan = {
    id,
    requestId,
    providerKey: providerKey || '',
    parentSessionId,
    childSessionId,
    parentDateDir,
    childDateDir,
    snapshot: snapshot ? JSON.parse(JSON.stringify(snapshot)) : null,
    plannedDigest: plannedDigest || null,
    status: snapshot ? 'ready' : 'noop',
    planning,
    coverageEnd,
    summaryTargetTokens,
    activeSessionId,
    allowLegacyConflict: Boolean(allowLegacyConflict),
    rebuildRequired: Boolean(rebuildRequired),
    invalidated: Boolean(invalidated),
    createdAt: new Date(now).toISOString(),
    expiresAtMs: now + ttlMs,
    expiresAt: new Date(now + ttlMs).toISOString()
  };
  plans.set(id, plan);
  return plan;
}

function getCompactionPlan(planId) {
  if (typeof planId !== 'string') return { status: 'missing', plan: null };
  const plan = plans.get(planId);
  if (!plan) return { status: 'missing', plan: null };
  if (Date.now() >= plan.expiresAtMs) {
    plans.delete(planId);
    return { status: 'expired', plan: null };
  }
  return { status: 'active', plan };
}

function deleteCompactionPlan(planId) {
  if (typeof planId === 'string') plans.delete(planId);
}

function clearCompactionPlansForTests() {
  plans.clear();
}

module.exports = {
  DEFAULT_PLAN_TTL_MS,
  clearCompactionPlansForTests,
  createCompactionPlan,
  deleteCompactionPlan,
  getCompactionPlan
};
