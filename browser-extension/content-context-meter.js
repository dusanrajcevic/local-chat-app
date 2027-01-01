(function exposeLocalChatContextMeter(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.LocalChatContextMeter = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createLocalChatContextMeter() {
  'use strict';

  const SETTINGS_VERSION = 1;
  const SETTINGS_STORAGE_KEY = 'localChatContextSettings';
  const OBSERVED_STATE_STORAGE_KEY = 'localChatContextObservedState';
  const ESTIMATOR_ID = 'utf8-bytes-divided-by-4-v1';
  const MIN_WINDOW_TOKENS = 1_000;
  const MAX_WINDOW_TOKENS = 10_000_000;
  const PROVIDER_KEY_PATTERN = /^[a-z0-9_-]{1,40}$/;
  function isValidModelName(value) {
    if (typeof value !== 'string' || value.length < 1 || value.length > 80) return false;
    for (let index = 0; index < value.length; index += 1) {
      const code = value.charCodeAt(index);
      if (code <= 0x1f || code === 0x7f) return false;
    }
    return true;
  }
  const DEFAULT_AUTOMATION_PERCENT = 35;
  const DEFAULT_THRESHOLDS = Object.freeze({
    suggestPercent: 70,
    warnPercent: 85,
    reservePercent: 15
  });
  const DEFAULT_CONTEXT_SETTINGS = Object.freeze({
    version: SETTINGS_VERSION,
    thresholds: DEFAULT_THRESHOLDS,
    providers: Object.freeze({})
  });

  function isPlainObject(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  }

  function normalizeWindow(value, label) {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value !== 'number' || !Number.isInteger(value)) {
      throw new RangeError(`${label} must be a whole number of tokens.`);
    }
    if (value < MIN_WINDOW_TOKENS || value > MAX_WINDOW_TOKENS) {
      throw new RangeError(`${label} must be between ${MIN_WINDOW_TOKENS} and ${MAX_WINDOW_TOKENS} tokens.`);
    }
    return value;
  }

  function normalizeThresholds(input = {}) {
    if (!isPlainObject(input)) throw new TypeError('Context thresholds must be an object.');
    const thresholds = {
      suggestPercent: input.suggestPercent === undefined ? DEFAULT_THRESHOLDS.suggestPercent : input.suggestPercent,
      warnPercent: input.warnPercent === undefined ? DEFAULT_THRESHOLDS.warnPercent : input.warnPercent,
      reservePercent: input.reservePercent === undefined ? DEFAULT_THRESHOLDS.reservePercent : input.reservePercent
    };
    for (const [key, value] of Object.entries(thresholds)) {
      if (typeof value !== 'number' || !Number.isInteger(value)) {
        throw new RangeError(`Context threshold ${key} must be a whole number.`);
      }
    }
    if (thresholds.reservePercent < 0 || thresholds.reservePercent > 50) {
      throw new RangeError('Context reservePercent must be between 0 and 50.');
    }
    if (thresholds.suggestPercent < 1 || thresholds.suggestPercent > 99) {
      throw new RangeError('Context suggestPercent must be between 1 and 99.');
    }
    if (thresholds.warnPercent <= thresholds.suggestPercent) {
      throw new RangeError('Context warnPercent must be greater than suggestPercent.');
    }
    if (thresholds.warnPercent > 100 - thresholds.reservePercent) {
      throw new RangeError('Context warnPercent plus reservePercent must not exceed 100.');
    }
    return thresholds;
  }

  function normalizeProviderConfig(input, providerKey) {
    if (!isPlainObject(input)) throw new TypeError(`Context provider ${providerKey} settings must be an object.`);
    const config = {
      window: normalizeWindow(input.window, `Context window for ${providerKey}`),
      models: {},
      activeModel: ''
    };
    if (input.models !== undefined) {
      if (!isPlainObject(input.models)) throw new TypeError('Context provider models must be an object.');
      for (const [rawName, value] of Object.entries(input.models)) {
        const name = String(rawName).trim();
        if (!isValidModelName(name)) {
          throw new RangeError('Context model name must be 1 to 80 printable characters.');
        }
        config.models[name] = normalizeWindow(value, `Context window for model ${name}`);
        if (config.models[name] === null) {
          throw new RangeError(`Context window for model ${name} must be set.`);
        }
      }
    }
    if (input.activeModel !== undefined && input.activeModel !== null) {
      if (typeof input.activeModel !== 'string') throw new TypeError('Context activeModel must be a string.');
      const activeModel = input.activeModel.trim();
      if (activeModel) {
        if (!isValidModelName(activeModel)) {
          throw new RangeError('Context model name must be 1 to 80 printable characters.');
        }
        if (!Object.prototype.hasOwnProperty.call(config.models, activeModel)) {
          throw new RangeError('Context activeModel must refer to a configured model window.');
        }
        config.activeModel = activeModel;
      }
    }
    return config;
  }

  function normalizeContextSettings(input) {
    if (input === undefined || input === null) {
      return {
        version: SETTINGS_VERSION,
        thresholds: { ...DEFAULT_THRESHOLDS },
        providers: {}
      };
    }
    if (!isPlainObject(input)) throw new TypeError('Context settings must be an object.');
    if (input.version !== undefined && input.version !== SETTINGS_VERSION) {
      throw new RangeError('Context settings version is not supported.');
    }
    const thresholds = normalizeThresholds(input.thresholds || {});
    const providers = {};
    if (input.providers !== undefined) {
      if (!isPlainObject(input.providers)) throw new TypeError('Context providers must be an object.');
      for (const [providerKey, value] of Object.entries(input.providers)) {
        if (!PROVIDER_KEY_PATTERN.test(providerKey)) {
          throw new RangeError(`Context provider key "${providerKey}" is invalid.`);
        }
        providers[providerKey] = normalizeProviderConfig(value, providerKey);
      }
    }
    if (
      input.automationPercent !== undefined &&
      (!Number.isInteger(input.automationPercent) || input.automationPercent < 1 || input.automationPercent > 99)
    ) {
      throw new RangeError('Automatic Compact threshold must be a whole number between 1 and 99.');
    }
    return {
      version: SETTINGS_VERSION,
      thresholds,
      providers,
      ...(input.automationPercent !== undefined ? { automationPercent: input.automationPercent } : {})
    };
  }

  function getAutomationPercent(settings) {
    return settings?.automationPercent ?? DEFAULT_AUTOMATION_PERCENT;
  }

  function tryNormalizeContextSettings(input) {
    try {
      return { ok: true, settings: normalizeContextSettings(input), error: '' };
    } catch (error) {
      return { ok: false, settings: null, error: error.message || 'Context settings are invalid.' };
    }
  }

  function parseStoredContextSettings(value) {
    try {
      return normalizeContextSettings(value);
    } catch {
      return normalizeContextSettings();
    }
  }

  function ensureProvider(settings, providerKey) {
    const normalized = normalizeContextSettings(settings);
    if (!normalized.providers[providerKey]) {
      normalized.providers[providerKey] = { window: null, models: {}, activeModel: '' };
    }
    return normalized;
  }

  function resolveContextWindow(settings, providerKey, model) {
    const safeProviderKey = String(providerKey || 'unknown');
    const provider = settings?.providers?.[safeProviderKey];
    if (!provider) return { window: null, source: 'unknown', providerKey: safeProviderKey, model: '' };
    const requestedModel = typeof model === 'string' ? model.trim() : '';
    const modelName = requestedModel || provider.activeModel || '';
    const modelWindow = modelName ? provider.models?.[modelName] : null;
    if (Number.isInteger(modelWindow) && modelWindow > 0) {
      return { window: modelWindow, source: 'model', providerKey: safeProviderKey, model: modelName };
    }
    if (Number.isInteger(provider.window) && provider.window > 0) {
      return { window: provider.window, source: 'provider', providerKey: safeProviderKey, model: modelName };
    }
    return { window: null, source: 'unknown', providerKey: safeProviderKey, model: modelName };
  }

  function evaluateContextUsage({ usageTokens, windowTokens, thresholds } = {}) {
    const usage = Number.isFinite(usageTokens) ? Math.max(0, Math.round(usageTokens)) : 0;
    const normalizedThresholds = (() => {
      try {
        return normalizeThresholds(thresholds || {});
      } catch {
        return { ...DEFAULT_THRESHOLDS };
      }
    })();
    if (!Number.isInteger(windowTokens) || windowTokens <= 0) {
      return {
        available: false,
        usageTokens: usage,
        windowTokens: null,
        percentage: null,
        percentDisplay: null,
        level: 'none',
        remainingTokens: null,
        reserveTokens: null,
        thresholds: normalizedThresholds
      };
    }
    const percentage = (usage / windowTokens) * 100;
    let level = 'none';
    if (usage * 100 >= normalizedThresholds.warnPercent * windowTokens) level = 'warn';
    else if (usage * 100 >= normalizedThresholds.suggestPercent * windowTokens) level = 'suggest';
    return {
      available: true,
      usageTokens: usage,
      windowTokens,
      percentage,
      percentDisplay: Math.floor(percentage),
      level,
      remainingTokens: Math.max(0, windowTokens - usage),
      reserveTokens: Math.floor((windowTokens * normalizedThresholds.reservePercent) / 100),
      thresholds: normalizedThresholds
    };
  }

  function createSuggestionTracker() {
    const dismissed = new Map();
    const rank = { suggest: 1, warn: 2 };

    return {
      evaluate(key, level) {
        if (level !== 'suggest' && level !== 'warn') {
          dismissed.delete(key);
          return null;
        }
        const dismissedLevel = dismissed.get(key);
        if (!dismissedLevel) return level;
        if (rank[level] < rank[dismissedLevel]) {
          // Crossing back below a dismissed threshold allows a new notification on re-entry.
          dismissed.delete(key);
          return level;
        }
        if (rank[level] > rank[dismissedLevel]) return level;
        return null;
      },
      dismiss(key, level) {
        if (level === 'suggest' || level === 'warn') dismissed.set(key, level);
      },
      clear(key) {
        dismissed.delete(key);
      },
      get(key) {
        return dismissed.get(key) || null;
      },
      entries() {
        return [...dismissed.entries()];
      },
      reset() {
        dismissed.clear();
      }
    };
  }

  function hashIdentity(value) {
    const text = String(value || '');
    let first = 0x811c9dc5;
    let second = 0x9e3779b9;
    for (let index = 0; index < text.length; index += 1) {
      const code = text.charCodeAt(index);
      first = Math.imul(first ^ code, 0x01000193);
      second = Math.imul(second ^ code, 0x85ebca6b);
    }
    return `${(first >>> 0).toString(16).padStart(8, '0')}${(second >>> 0).toString(16).padStart(8, '0')}`;
  }

  function conversationIdentityFacet(identity) {
    if (!identity || typeof identity !== 'object' || typeof identity.key !== 'string' || !identity.key) {
      return 'unknown';
    }
    return `c_${hashIdentity(identity.key)}`;
  }

  function normalizeObservedFacet(value) {
    return typeof value === 'string' && value ? value : 'unknown';
  }

  function normalizeObservedRecord(record) {
    if (!isPlainObject(record)) return null;
    if (
      typeof record.baselineTokens !== 'number' ||
      !Number.isFinite(record.baselineTokens) ||
      record.baselineTokens < 0
    ) {
      return null;
    }
    if (
      record.anchorMessageId !== null &&
      record.anchorMessageId !== undefined &&
      (typeof record.anchorMessageId !== 'string' || !record.anchorMessageId)
    ) {
      return null;
    }
    return {
      baselineTokens: Math.round(record.baselineTokens),
      anchorMessageId: record.anchorMessageId || null,
      awaitingAnchor: Boolean(record.awaitingAnchor)
    };
  }

  function createObservedUsageTracker({ storage, storageKey = OBSERVED_STATE_STORAGE_KEY, maxEntries = 20 } = {}) {
    const records = new Map();

    function getStorage() {
      return storage || null;
    }

    function persist() {
      const target = getStorage();
      if (!target?.setItem) return;
      try {
        const entries = Object.fromEntries([...records.entries()].slice(-maxEntries));
        target.setItem(storageKey, JSON.stringify({ entries }));
      } catch {
        // Session storage is best-effort metadata persistence only.
      }
    }

    function load() {
      const target = getStorage();
      if (!target?.getItem) return;
      try {
        const raw = target.getItem(storageKey);
        if (!raw) return;
        const parsed = JSON.parse(raw);
        if (!isPlainObject(parsed?.entries)) return;
        records.clear();
        for (const [key, value] of Object.entries(parsed.entries)) {
          const record = normalizeObservedRecord(value);
          if (record) records.set(key, record);
        }
      } catch {
        records.clear();
      }
    }

    load();

    return {
      keyFor(providerKey, conversationFacet, sessionId) {
        return `${providerKey || 'unknown'}:${normalizeObservedFacet(conversationFacet)}:${sessionId || ''}`;
      },
      get(providerKey, conversationFacet, sessionId) {
        return records.get(this.keyFor(providerKey, conversationFacet, sessionId)) || null;
      },
      set(providerKey, conversationFacet, sessionId, record) {
        const normalized = normalizeObservedRecord(record);
        if (!normalized) throw new Error('Context observed record is invalid.');
        const key = this.keyFor(providerKey, conversationFacet, sessionId);
        records.delete(key);
        records.set(key, normalized);
        while (records.size > maxEntries) records.delete(records.keys().next().value);
        persist();
        return normalized;
      },
      delete(providerKey, conversationFacet, sessionId) {
        const key = this.keyFor(providerKey, conversationFacet, sessionId);
        const removed = records.delete(key);
        if (removed) persist();
        return removed;
      },
      migrateSession(providerKey, conversationFacet, fromSessionId, toSessionId) {
        if (!providerKey || !fromSessionId || !toSessionId || fromSessionId === toSessionId) return false;
        const sourceKey = this.keyFor(providerKey, conversationFacet, fromSessionId);
        const record = records.get(sourceKey);
        if (!record) return false;
        const targetKey = this.keyFor(providerKey, conversationFacet, toSessionId);
        records.delete(sourceKey);
        if (records.has(targetKey)) {
          persist();
          return false;
        }
        records.set(targetKey, record);
        persist();
        return true;
      },
      migrateConversation(providerKey, fromFacet, toFacet, sessionId) {
        if (!providerKey || !sessionId || fromFacet === toFacet) return false;
        const sourceKey = this.keyFor(providerKey, fromFacet, sessionId);
        const record = records.get(sourceKey);
        if (!record) return false;
        const targetKey = this.keyFor(providerKey, toFacet, sessionId);
        records.delete(sourceKey);
        if (records.has(targetKey)) {
          persist();
          return false;
        }
        records.set(targetKey, record);
        persist();
        return true;
      },
      resetForFreshChat({ providerKey, conversationFacet, sessionId, baselineTokens }) {
        return this.set(providerKey, conversationFacet, sessionId, {
          baselineTokens: Math.max(0, Math.round(Number(baselineTokens) || 0)),
          anchorMessageId: null,
          awaitingAnchor: true
        });
      },
      resetForNewConversation({ providerKey, conversationFacet, sessionId }) {
        return this.set(providerKey, conversationFacet, sessionId, {
          baselineTokens: 0,
          anchorMessageId: null,
          awaitingAnchor: true
        });
      },
      resolveAnchor(providerKey, conversationFacet, sessionId, contextBoundaryMessageId) {
        const key = this.keyFor(providerKey, conversationFacet, sessionId);
        const record = records.get(key);
        if (!record || !record.awaitingAnchor) return record || null;
        const updated = {
          baselineTokens: record.baselineTokens,
          anchorMessageId: contextBoundaryMessageId || null,
          awaitingAnchor: false
        };
        records.set(key, updated);
        persist();
        return updated;
      },
      clear() {
        records.clear();
        persist();
      },
      resetForTest() {
        records.clear();
      },
      size() {
        return records.size;
      }
    };
  }

  function estimateObservedUsage({ record, estimate } = {}) {
    const archivedTokens = Number.isFinite(estimate?.archived?.estimatedTokens)
      ? estimate.archived.estimatedTokens
      : null;
    if (!record) {
      return {
        tokens: null,
        knownTokens: null,
        archivedTokens,
        source: 'unobserved',
        observed: false,
        partial: false
      };
    }
    const tail = estimate?.observedTail;
    if (tail?.anchorFound === false) {
      const baselineTokens = Math.max(0, Math.round(record.baselineTokens));
      return {
        tokens: baselineTokens,
        knownTokens: baselineTokens,
        archivedTokens,
        source: 'partial',
        observed: true,
        partial: true
      };
    }
    const appended = Number.isFinite(tail?.appendedEstimatedTokens) ? tail.appendedEstimatedTokens : 0;
    const tokens = Math.max(0, Math.round(record.baselineTokens + appended));
    return {
      tokens,
      knownTokens: tokens,
      archivedTokens,
      source: 'observed',
      observed: true,
      partial: false
    };
  }

  function formatEstimatedTokens(value) {
    const tokens = Number.isFinite(value) ? Math.max(0, Math.round(value)) : null;
    if (tokens === null) return '—';
    return String(tokens).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }

  function formatCompactTokens(value) {
    const tokens = Number.isFinite(value) ? Math.max(0, Math.round(value)) : null;
    if (tokens === null) return '—';
    if (tokens < 1000) return String(tokens);
    const units = [
      { suffix: 'M', size: 1_000_000 },
      { suffix: 'k', size: 1_000 }
    ];
    for (const unit of units) {
      if (tokens < unit.size) continue;
      const scaled = tokens / unit.size;
      const rounded = scaled >= 10 ? Math.round(scaled) : Math.round(scaled * 10) / 10;
      return `${String(rounded).replace(/\.0$/, '')}${unit.suffix}`;
    }
    return String(tokens);
  }

  return {
    DEFAULT_CONTEXT_SETTINGS,
    DEFAULT_THRESHOLDS,
    ESTIMATOR_ID,
    MAX_WINDOW_TOKENS,
    MIN_WINDOW_TOKENS,
    OBSERVED_STATE_STORAGE_KEY,
    SETTINGS_STORAGE_KEY,
    SETTINGS_VERSION,
    conversationIdentityFacet,
    createObservedUsageTracker,
    createSuggestionTracker,
    ensureProvider,
    estimateObservedUsage,
    evaluateContextUsage,
    formatCompactTokens,
    formatEstimatedTokens,
    normalizeContextSettings,
    getAutomationPercent,
    normalizeObservedRecord,
    parseStoredContextSettings,
    resolveContextWindow,
    tryNormalizeContextSettings
  };
});
