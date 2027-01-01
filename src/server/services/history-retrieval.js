const { createHash, randomUUID } = require('node:crypto');
const { appError } = require('../errors');
const { SESSION_ID_PATTERN } = require('../config');
const { validateId } = require('../validation');
const { resolveCompactionRelationship, withMutationConsistency } = require('../storage/mutation-coordinator');
const { assertActiveSession, getAppState } = require('../storage/state-store');
const {
  buildSessionExportResponse,
  resolveCompactionCoverage,
  DEFAULT_CONTINUATION_CONTEXT_BUDGET_TOKENS
} = require('./export-service');
const { resolvePinnedMemory } = require('./pinned-memory');
const { buildExcerpt, compareHistoryMatches, MAX_QUERY_LENGTH, rankHistory } = require('./history-ranking');

const SELECTION_TTL_MS = 5 * 60_000;
const MAX_SELECTIONS = 12;
const MAX_REFERENCES = 1200;
const HISTORICAL_HEADING = 'Quoted historical evidence (may have been corrected or superseded):';
const PROVIDERS = new Set(['chatgpt', 'claude', 'gemini', 'deepseek']);
const PROTOCOL_TURN = /^\s*<<<LOCAL_CHAT_(?:HANDOFF_(?:REQUEST|RESPONSE)_V[12]|COMPACTION_(?:REQUEST|RESPONSE)_V1)>>>/u;
const references = new Map();

function revision(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function stale() {
  return appError(409, 'Historical selections changed or expired. Search again before continuing.', {
    code: 'retrieval_stale'
  });
}

function validateRequest(body, client) {
  const { action, transfer, provider, activeSessionId, query, selections = [], handoff, browserScope } = body;
  const budgetTokens = body.budgetTokens ?? DEFAULT_CONTINUATION_CONTEXT_BUDGET_TOKENS;
  if (
    !['search', 'preview', 'validate', 'discard'].includes(action) ||
    !['load', 'fresh', 'copy', 'local-copy'].includes(transfer) ||
    (transfer === 'local-copy' ? provider !== undefined : !PROVIDERS.has(provider)) ||
    (transfer !== 'local-copy' && activeSessionId !== null && !SESSION_ID_PATTERN.test(activeSessionId || '')) ||
    (browserScope !== undefined && (typeof browserScope !== 'string' || browserScope.length > 2048)) ||
    typeof body.scopeId !== 'string' ||
    !/^[a-f0-9-]{36}$/u.test(body.scopeId) ||
    !Number.isSafeInteger(budgetTokens) ||
    budgetTokens < 1 ||
    (action === 'search' && (typeof query !== 'string' || query.length > MAX_QUERY_LENGTH)) ||
    !Array.isArray(selections) ||
    selections.length > MAX_SELECTIONS ||
    selections.some((id) => typeof id !== 'string' || !/^[a-f0-9-]{36}$/u.test(id)) ||
    (action === 'validate' && (typeof handoff !== 'string' || !/^[a-f0-9]{64}$/u.test(handoff)))
  ) {
    throw appError(400, 'Invalid historical retrieval request.');
  }
  return {
    action,
    query,
    selections,
    handoff,
    provider,
    budgetTokens,
    activeSessionId: transfer === 'local-copy' ? undefined : activeSessionId,
    scope: [client, transfer, provider, activeSessionId, body.scopeId, browserScope]
  };
}

function remember(reference, now) {
  const token = randomUUID();
  references.set(token, { ...reference, expires: now + SELECTION_TTL_MS });
  return token;
}

function readCoverage(parent, child) {
  if (!child || child.detached || child.compaction?.version !== 2) {
    throw appError(
      409,
      'Historical retrieval needs verified memory. Compact this chat or rebuild from its original archive.',
      {
        code: 'compaction_invalidated',
        action: 'rebuild_from_parent'
      }
    );
  }
  return resolveCompactionCoverage(child, { parent }, 2);
}

async function retrieveHistory(sessionId, body, client) {
  validateId(sessionId, SESSION_ID_PATTERN, 'Session ID');
  const request = validateRequest(body, client);
  const scope = revision([sessionId, request.scope]);
  if (request.action === 'discard') {
    for (const token of request.selections) {
      if (references.get(token)?.scope === scope) references.delete(token);
    }
    return {};
  }
  return withMutationConsistency(async () => {
    const { parent, child, childFound } = await resolveCompactionRelationship(sessionId);
    const state = await getAppState();
    await assertActiveSession(request.activeSessionId, state);
    const coverage = readCoverage(parent, child);
    const pins = resolvePinnedMemory(parent);
    const binding = revision([
      scope,
      parent.id,
      child.id,
      child.updatedAt,
      child.compaction,
      pins.revision,
      state.updatedAt
    ]);
    const excluded = new Set(coverage.retainedMessages.map((message) => message.id));
    for (const pin of pins.pins) if (pin.type === 'message') excluded.add(pin.messageId);
    const eligible = (message) =>
      !excluded.has(message.id) &&
      !message.deletedAt &&
      !message.invalidatedAt &&
      (!request.provider || !message.providerKey || message.providerKey === request.provider) &&
      !PROTOCOL_TURN.test(message.text) &&
      !(
        message.text.startsWith('Below is the context from a previous conversation.') &&
        message.text.includes(HISTORICAL_HEADING)
      );

    const now = Date.now();
    if (request.action === 'search') {
      for (const token of request.selections) {
        const reference = references.get(token);
        if (!reference || reference.binding !== binding || reference.expires <= now) throw stale();
        excluded.add(reference.id);
      }
      for (const [token, reference] of references) {
        if (reference.expires > now && references.size <= MAX_REFERENCES - MAX_SELECTIONS) break;
        references.delete(token);
      }
      const results = rankHistory(parent.messages, request.query, { count: coverage.coveredCount, eligible }).map(
        ({ message, position, match }) => {
          const excerpt = buildExcerpt(message.text, match);
          const token = remember(
            {
              scope,
              binding,
              id: message.id,
              sourceRevision: revision(message),
              position,
              match,
              start: excerpt.start,
              end: excerpt.end
            },
            now
          );
          return {
            token,
            id: message.id,
            sender: message.sender,
            createdAt: message.createdAt,
            text: excerpt.text,
            omittedBefore: excerpt.omittedBefore,
            omittedAfter: excerpt.omittedAfter,
            reason: match.reason
          };
        }
      );
      return { parentSessionId: parent.id, childSessionId: child.id, results };
    }

    const selected = new Map();
    for (const token of new Set(request.selections)) {
      const ref = references.get(token);
      if (!ref || ref.binding !== binding || ref.expires <= now || ref.position >= coverage.coveredCount) throw stale();
      const message = parent.messages[ref.position];
      if (!message || message.id !== ref.id || !eligible(message) || revision(message) !== ref.sourceRevision)
        throw stale();
      const previous = selected.get(message.id);
      if (
        !previous ||
        compareHistoryMatches(ref, previous.ref) < 0 ||
        (compareHistoryMatches(ref, previous.ref) === 0 &&
          (ref.start < previous.ref.start || (ref.start === previous.ref.start && ref.end < previous.ref.end)))
      ) {
        selected.set(message.id, { ref, message });
      }
    }
    const historicalEvidence = [...selected.values()]
      .sort((a, b) => compareHistoryMatches(a.ref, b.ref))
      .map(({ message, ref }) => ({
        id: message.id,
        sender: message.sender,
        createdAt: message.createdAt,
        text: message.text.slice(ref.start, ref.end),
        omittedBefore: ref.start,
        omittedAfter: message.text.length - ref.end
      }));
    const result = buildSessionExportResponse(child, childFound.dateDir, false, {
      parent,
      includePins: true,
      historicalEvidence,
      verifiedCoverage: coverage,
      budgetTokens: request.budgetTokens
    });
    const handoff = revision([binding, historicalEvidence.map(({ id }) => id), result]);
    if (request.action === 'validate' && request.handoff !== handoff) throw stale();
    return { ...result, revision: handoff };
  });
}

module.exports = { retrieveHistory };
