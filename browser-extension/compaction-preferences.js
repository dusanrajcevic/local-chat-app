(function exposeCompactionPreferences(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.LocalChatCompactionPreferences = api;
})(globalThis, function createCompactionPreferences() {
  'use strict';

  const MAX_FOCUS_LENGTH = 2000;
  const MIN_SUMMARY_TOKENS = 2000;
  const MAX_SUMMARY_TOKENS = 4000;
  const MAX_RETAIN_TOKENS = 16000;
  const MAX_REQUEST_TOKENS = 128000;
  const AUTOMATIC_RESPONSE_FRAMING_TOKENS = 256;
  const DEFAULTS = { summaryTargetTokens: 3000, retainTokens: 8000 };

  function preset(label, description, values = {}, priority = '') {
    return Object.freeze({ label, description, ...DEFAULTS, ...values, priority });
  }

  const PRESETS = Object.freeze({
    balanced: preset('Balanced', 'Preserve durable information across general-purpose conversations.'),
    programming: preset(
      'Programming',
      'Prioritize exact implementation details, bugs and verification.',
      {},
      'Prioritize implementation decisions, architecture, exact file paths, identifiers, dependencies, constraints, unresolved bugs, attempted fixes and verification. Distinguish completed work from proposals. Never invent files, commands, commits or test results.'
    ),
    research: preset(
      'Research',
      'Prioritize evidence, citations and uncertainty.',
      {},
      'Prioritize sources, findings, evidence, uncertainty, conflicting claims and open questions. Preserve exact citations and URLs when present. Never invent sources or conclusions.'
    ),
    detailed: preset('Detailed', 'Retain more recent exchanges and preserve relevant nuance.', {
      summaryTargetTokens: 4000,
      retainTokens: 16000
    }),
    aggressive: preset(
      'Aggressive',
      'Prioritize essential objectives, constraints, decisions, corrections and open work.',
      {
        summaryTargetTokens: 2000,
        retainTokens: 2000
      },
      'Prioritize essential objectives, constraints, decisions, corrections and unresolved work. Omit incidental details.'
    ),
    custom: preset('Custom', 'Set your own summary and recent-history targets.')
  });

  function boundedInteger(value, min, max, label) {
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      throw new RangeError(
        `${label} must be a whole number between ${min.toLocaleString('en-US')} and ${max.toLocaleString('en-US')} tokens.`
      );
    }
    return value;
  }

  function normalizeFocus(value = '') {
    if (typeof value !== 'string' || value.length > MAX_FOCUS_LENGTH) {
      throw new RangeError('One-run focus must be text of at most 2,000 UTF-16 code units.');
    }
    return value.trim() ? value : '';
  }

  function normalizePreferences(value = {}) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid compaction preferences.');
    const { preset: key = 'balanced' } = value;
    if (typeof key !== 'string' || !Object.hasOwn(PRESETS, key)) throw new Error('Select a valid compaction preset.');
    if (key !== 'custom') return { preset: key };
    return {
      preset: key,
      summaryTargetTokens: boundedInteger(
        value.summaryTargetTokens,
        MIN_SUMMARY_TOKENS,
        MAX_SUMMARY_TOKENS,
        'Summary target'
      ),
      retainTokens: boundedInteger(value.retainTokens, 0, MAX_RETAIN_TOKENS, 'Recent-history target')
    };
  }

  function resolvePreferences(value) {
    const choice = normalizePreferences(value);
    const entry = PRESETS[choice.preset];
    return Object.freeze({
      preset: choice.preset,
      summaryTargetTokens: choice.summaryTargetTokens ?? entry.summaryTargetTokens,
      retainTokens: choice.retainTokens ?? entry.retainTokens,
      priority: entry.priority,
      focus: normalizeFocus(value?.focus)
    });
  }

  function parseStoredPreferences(value) {
    try {
      if (value?.version === 1) return normalizePreferences(value);
    } catch {}
    return normalizePreferences();
  }

  function normalizeProviderBudget(value) {
    if (value === undefined || value === null) return null;
    return boundedInteger(value, 1, 10_000_000, 'Provider budget after reply reserve');
  }

  function describePreview(plan, provider, conversation) {
    const { preview, estimates, settings } = plan;
    const preset = PRESETS[settings.preset];
    const format = (value) => (Number.isFinite(value) ? value.toLocaleString('en-US') : 'unknown');
    const lines = [
      `${preset.label} · ${conversation} → ${provider} (current provider chat)`,
      `Summary target ${format(settings.summaryTargetTokens)} · Recent-history target ${format(settings.retainTokens)} tokens`
    ];
    if (settings.priority) lines.push(settings.priority);
    if (settings.focus) lines.push('One-run focus:\n' + settings.focus);
    if (plan.status === 'ready') {
      lines.push(
        `Messages ${preview.start}–${preview.end} · About ${preview.requestCount} provider request${preview.requestCount === 1 ? '' : 's'}`,
        `First request: ~${format(estimates.promptTokens)} input + ${format(estimates.outputTargetTokens)} reserved output tokens (limit ${format(estimates.inputTokenLimit)})`,
        `Working context: ~${format(preview.beforeTokens)} → ~${format(preview.afterTokens)} estimated tokens · Retains ${estimates.retainedMessages} messages`
      );
    } else if (!plan.warning) {
      lines.push('No older exchanges are eligible. Nothing will be sent.');
    }
    if (preview.overflow) {
      lines.push(
        `The continuation may exceed the ${format(preview.continuationBudget)}-token ${plan.providerBudget === null ? 'default continuation budget' : 'provider budget after reply reserve'}. Choose smaller targets, review pins, or adjust Context settings before loading it.`
      );
    }
    if (plan.warning) lines.push(plan.warning.message);
    if (plan.rebuildRequired) lines.push('This plan starts from the original archive.');
    return lines.join('\n\n');
  }

  return {
    describePreview,
    PRESETS,
    MAX_FOCUS_LENGTH,
    MIN_SUMMARY_TOKENS,
    MAX_SUMMARY_TOKENS,
    MAX_RETAIN_TOKENS,
    MAX_REQUEST_TOKENS,
    AUTOMATIC_RESPONSE_FRAMING_TOKENS,
    normalizeFocus,
    normalizePreferences,
    resolvePreferences,
    parseStoredPreferences,
    normalizeProviderBudget
  };
});
