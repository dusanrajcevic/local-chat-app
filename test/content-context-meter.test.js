const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const meter = require('../browser-extension/content-context-meter');
const sidebar = require('../browser-extension/content-sidebar');
const contentDom = require('../browser-extension/content-dom');
const autosave = require('../browser-extension/content-autosave');

function installSidebarDom() {
  const dom = new JSDOM(
    `<!doctype html><html><body>
    <nav id="provider-sidebar" aria-label="Chat history">
      <button id="new-chat">New chat</button>
      <section id="native-history" class="chat-list">
        <h2>Chats</h2>
        <button>Native chat one</button>
      </section>
    </nav>
    <main><textarea id="composer"></textarea></main>
  </body></html>`,
    { url: 'https://chatgpt.com/c/test?temporary-chat=true', pretendToBeVisual: true }
  );

  const { window } = dom;
  global.window = window;
  global.document = window.document;
  global.Node = window.Node;
  global.Event = window.Event;
  global.InputEvent = window.InputEvent;
  global.Element = window.Element;
  global.HTMLElement = window.HTMLElement;
  global.navigator = window.navigator;
  global.location = window.location;
  global.sessionStorage = window.sessionStorage;
  global.requestAnimationFrame = (callback) => setTimeout(callback, 0);

  if (!Object.getOwnPropertyDescriptor(window.HTMLElement.prototype, 'innerText')) {
    Object.defineProperty(window.HTMLElement.prototype, 'innerText', {
      get() {
        return this.textContent;
      },
      set(value) {
        this.textContent = value;
      }
    });
  }

  window.HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect() {
    if (this.hasAttribute('hidden') || this.getAttribute('aria-hidden') === 'true') {
      return { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 };
    }
    if (this.id === 'provider-sidebar') {
      return { x: 0, y: 0, top: 0, left: 0, right: 300, bottom: 760, width: 300, height: 760 };
    }
    if (this.id === 'native-history') {
      return { x: 10, y: 90, top: 90, left: 10, right: 290, bottom: 650, width: 280, height: 560 };
    }
    return { x: 10, y: 10, top: 10, left: 10, right: 210, bottom: 58, width: 200, height: 48 };
  };

  return dom;
}

function settingsFixture(windowTokens, overrides = {}) {
  return {
    version: 1,
    thresholds: { suggestPercent: 70, warnPercent: 85, reservePercent: 15, ...(overrides.thresholds || {}) },
    providers: {
      chatgpt: {
        window: windowTokens,
        models: overrides.models || {},
        activeModel: overrides.activeModel || ''
      },
      ...(overrides.providers || {})
    }
  };
}

function createChromeMock(responses, initialStorage = {}) {
  const calls = [];
  const localStored = { ...initialStorage };
  const syncStored = {};
  const observedStored = new Map();
  const runtimeListeners = [];
  const createArea = (storage) => ({
    async get(defaults) {
      return { ...defaults, ...storage };
    },
    async set(values) {
      Object.assign(storage, values);
    }
  });
  const observedKey = (payload) =>
    `${payload.providerKey || 'unknown'}:${payload.conversationFacet || 'unknown'}:${payload.sessionId || ''}`;
  const normalizeRecord = (record) =>
    record
      ? {
          baselineTokens: Math.max(0, Math.round(Number(record.baselineTokens) || 0)),
          anchorMessageId: record.anchorMessageId || null,
          awaitingAnchor: Boolean(record.awaitingAnchor)
        }
      : null;
  const chromeApi = {
    calls,
    localStored,
    syncStored,
    observedStored,
    runtimeListeners,
    emitRuntimeMessage(message) {
      for (const listener of runtimeListeners) listener(message, {}, () => {});
    },
    runtime: {
      onMessage: {
        addListener(listener) {
          runtimeListeners.push(listener);
        }
      },
      async sendMessage(message) {
        calls.push(message);
        const payload = message.payload || {};
        if (message.type === 'GET_LOCAL_CHAT_CONTEXT_SETTINGS') {
          return { ok: true, settings: localStored[meter.SETTINGS_STORAGE_KEY] ?? null };
        }
        if (message.type === 'SET_LOCAL_CHAT_CONTEXT_SETTINGS') {
          localStored[meter.SETTINGS_STORAGE_KEY] = payload.settings;
          chromeApi.emitRuntimeMessage({
            type: 'LOCAL_CHAT_CONTEXT_SETTINGS_CHANGED',
            payload: { settings: payload.settings }
          });
          return { ok: true, settings: payload.settings };
        }
        if (message.type === 'GET_LOCAL_CHAT_CONTEXT_OBSERVED_STATE') {
          return { ok: true, record: observedStored.get(observedKey(payload)) || null };
        }
        if (message.type === 'SET_LOCAL_CHAT_CONTEXT_OBSERVED_STATE') {
          const record = normalizeRecord(payload.record);
          observedStored.set(observedKey(payload), record);
          return { ok: true, record };
        }
        if (message.type === 'MIGRATE_LOCAL_CHAT_CONTEXT_OBSERVED_STATE') {
          const sourceKey = `${payload.providerKey || 'unknown'}:${payload.fromConversationFacet || 'unknown'}:${payload.fromSessionId || ''}`;
          const targetKey = `${payload.providerKey || 'unknown'}:${payload.toConversationFacet || 'unknown'}:${payload.toSessionId || ''}`;
          const record = observedStored.get(sourceKey);
          if (!record) return { ok: true, migrated: false };
          observedStored.delete(sourceKey);
          if (observedStored.has(targetKey)) return { ok: true, migrated: false };
          observedStored.set(targetKey, record);
          return { ok: true, migrated: true };
        }
        const handler = responses[message.type];
        if (typeof handler === 'function') return handler(message, calls);
        if (handler) return handler;
        return { ok: true };
      }
    },
    storage: { local: createArea(localStored), sync: createArea(syncStored) }
  };
  return chromeApi;
}

function estimateFixture(overrides = {}) {
  const archivedTokens = overrides.archivedTokens ?? 500;
  const workingTokens = overrides.workingTokens ?? 550;
  const afterTokens = overrides.afterTokens ?? 250;
  const sessionId = overrides.sessionId || 'chat_alpha';
  const partialHistory = Boolean(overrides.partialHistory);
  const compactionStatus = overrides.compactionStatus || 'ready';
  const retainedMessages = overrides.retainedMessages ?? 2;
  const observedTail = {
    estimator: 'utf8-bytes-divided-by-4-v1',
    anchorMessageId: overrides.anchorMessageId ?? null,
    anchorFound: overrides.anchorFound ?? true,
    appendedMessageCount: overrides.appendedMessageCount ?? 0,
    appendedEstimatedTokens: overrides.appendedEstimatedTokens ?? 0,
    ...(overrides.observedTail || {})
  };
  return {
    sessionId,
    kind: partialHistory ? 'compacted' : 'normal',
    compactionVersion: partialHistory ? 2 : null,
    updatedAt: overrides.updatedAt || '2026-08-16T19:00:00Z',
    estimator: 'utf8-bytes-divided-by-4-v1',
    messageCount: retainedMessages,
    archiveMessageCount: overrides.archiveMessageCount ?? 6,
    partialHistory,
    archived: {
      estimator: 'utf8-bytes-divided-by-4-v1',
      messageCount: overrides.archiveMessageCount ?? 6,
      estimatedTokens: archivedTokens
    },
    workingContext: {
      available: overrides.workingAvailable ?? true,
      estimator: 'utf8-bytes-divided-by-4-v1',
      estimatedTokens: workingTokens,
      characterCount: workingTokens * 4,
      byteCount: workingTokens * 4,
      kind: partialHistory ? 'compacted' : 'full-transcript',
      compactionVersion: partialHistory ? 2 : null,
      coveredMessageCount: partialHistory ? (overrides.coveredMessageCount ?? 4) : null,
      retainedMessageCount: retainedMessages,
      partialHistory,
      ...(overrides.workingAvailable === false ? { reason: overrides.workingReason || 'compaction_invalidated' } : {})
    },
    compaction: {
      available: overrides.compactionAvailable ?? true,
      status: compactionStatus,
      reason: overrides.compactionReason ?? (compactionStatus === 'ready' ? null : 'no_eligible_messages'),
      warning: overrides.compactionWarning ?? null,
      rebuildRequired: false,
      beforeTokens: workingTokens,
      afterTokens: compactionStatus === 'ready' ? afterTokens : workingTokens,
      reductionTokens: compactionStatus === 'ready' ? Math.max(0, workingTokens - afterTokens) : 0,
      eligibleMessages: compactionStatus === 'ready' ? 4 : 0,
      retainedMessages,
      batchMessages: compactionStatus === 'ready' ? 4 : 0,
      previousSummaryTokens: partialHistory ? 100 : 0,
      retainedTokens: workingTokens - (partialHistory ? 100 : 0),
      estimatedContinuationTokens: compactionStatus === 'ready' ? afterTokens : workingTokens,
      estimator: 'utf8-bytes-divided-by-4-v1'
    },
    contextBoundaryMessageId: overrides.contextBoundaryMessageId ?? 'msg_1700000000000_last0000',
    observedTail
  };
}

const sidebarPayload = {
  ok: true,
  folders: [],
  sessions: [
    {
      id: 'chat_alpha',
      title: 'Alpha',
      dateFolder: '2026-08-16',
      messageCount: 2,
      updatedAt: '2026-08-16T19:00:00Z'
    },
    {
      id: 'chat_beta',
      title: 'Beta',
      dateFolder: '2026-08-15',
      messageCount: 4,
      updatedAt: '2026-08-15T18:00:00Z'
    }
  ],
  activeSessionId: 'chat_alpha',
  active: { sessionId: 'chat_alpha', session: { id: 'chat_alpha', title: 'Alpha' } }
};

function createController(chromeApi, overrides = {}, options = {}) {
  const compactionStarts = [];
  const freshStarts = [];
  const toasts = [];
  let provider = { name: 'ChatGPT', key: 'chatgpt' };
  const controller = sidebar.createSidebarController(
    {
      markers: contentDom.markers,
      providerInfo: () => provider,
      normalizeText: contentDom.normalizeText,
      isVisibleElement: () => true,
      escapeHtml(value) {
        return String(value ?? '').replace(
          /[&<>"']/g,
          (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]
        );
      },
      formatLocalDate: () => 'Aug 16',
      isAutoSendEnabled: () => true,
      shouldExposeLocalChatUi: () => true,
      ensureTemporaryChatUrlForLocalMode: () => false,
      isLocalChatAppConnectionError: () => false,
      setLocalChatAppAvailability: () => {},
      replaceComposerWithText: async () => true,
      loadContinuation: async () => null,
      updateLoadPastControls: () => {},
      showToast: (message, isError = false) => toasts.push({ message, isError }),
      startCompaction: () => {
        compactionStarts.push(Date.now());
        return Promise.resolve({ ok: true });
      },
      startFreshChat: () => {
        freshStarts.push(Date.now());
        return Promise.resolve({ ok: true });
      },
      supportsFreshChat: () => true,
      chromeApi,
      ...overrides
    },
    { localSidebarRefreshMs: 50, contextMeterDebounceMs: 10_000, ...options }
  );
  return {
    controller,
    compactionStarts,
    freshStarts,
    toasts,
    setProvider: (next) => {
      provider = next;
    }
  };
}

function panel() {
  return document.querySelector(`[${contentDom.markers.LOCAL_SIDEBAR_MARKER}]`);
}

async function renderWithEstimate(controller) {
  await controller.refreshLocalSidebarReplacement(true);
  await controller.refreshContextEstimate({ force: true });
}

function installWiredSubmission(controller, { text = 'Draft prompt', disabled = false } = {}) {
  const composer = document.createElement('div');
  composer.className = 'provider-composer';
  const input = document.createElement('textarea');
  input.value = text;
  const send = document.createElement('button');
  send.type = 'button';
  send.setAttribute('aria-label', 'Send message');
  send.textContent = 'Send';
  send.disabled = disabled;
  composer.append(input, send);
  document.body.append(composer);

  const composerFor = (node) => {
    const element = node?.nodeType === 1 ? node : node?.parentElement;
    return element?.closest?.('.provider-composer') || null;
  };
  const autosaveController = autosave.createAutosaveController(
    {
      normalizeText: contentDom.normalizeText,
      hashText: contentDom.hashText,
      providerInfo: () => ({ name: 'ChatGPT', key: 'chatgpt' }),
      isAutoSendEnabled: () => false,
      currentLocalChatTarget: () => null,
      removeEmptyChatOnlyButtons: () => {},
      showToast: () => {},
      noteProviderSubmission: (details) => controller.noteProviderSubmission(details),
      findComposerInputFromTarget: (target) => {
        const element = target?.nodeType === 1 ? target : target?.parentElement;
        if (element?.matches?.('textarea')) return element;
        return element?.closest?.('.provider-composer')?.querySelector?.('textarea') || null;
      },
      findComposerContainerNear: (node) => composerFor(node),
      findSendButtonNear: (node) => composerFor(node)?.querySelector?.('button') || null,
      isSendButton: (button) =>
        Boolean(
          button &&
          !button.disabled &&
          button.getAttribute('aria-disabled') !== 'true' &&
          /send/i.test(`${button.getAttribute('aria-label') || ''} ${button.textContent || ''}`)
        ),
      isDisabledControl: (element) => Boolean(element?.disabled || element?.getAttribute?.('aria-disabled') === 'true'),
      textFromComposer: (container) => container?.querySelector?.('textarea')?.value || '',
      freshComposerText: () => undefined
    },
    { outgoingAutoSaveDelayMs: 1_000, outgoingAutoSaveDedupMs: 1_000 }
  );
  autosaveController.installOutgoingPromptAutoSave();

  return {
    input,
    send,
    pointerDown(button = 0, cancelled = false) {
      const event = new window.MouseEvent('pointerdown', { bubbles: true, cancelable: true, button });
      if (cancelled) event.preventDefault();
      return send.dispatchEvent(event);
    },
    pointerCancel() {
      return send.dispatchEvent(new window.MouseEvent('pointercancel', { bubbles: true, cancelable: true }));
    },
    click(cancelled = false) {
      const event = new window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
      if (cancelled) event.preventDefault();
      return send.dispatchEvent(event);
    },
    enter(init = {}) {
      const event = new window.KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
        ...init
      });
      if (init.cancelled) event.preventDefault();
      return input.dispatchEvent(event);
    }
  };
}

test.afterEach(() => {
  delete global.window;
  delete global.document;
  delete global.Node;
  delete global.Event;
  delete global.InputEvent;
  delete global.Element;
  delete global.HTMLElement;
  delete global.navigator;
  delete global.location;
  delete global.sessionStorage;
  delete global.requestAnimationFrame;
});

test('context settings validate coherent thresholds, windows and model overrides and reject invalid values', () => {
  const defaults = meter.normalizeContextSettings();
  assert.deepEqual(defaults.thresholds, { suggestPercent: 70, warnPercent: 85, reservePercent: 15 });
  assert.equal(meter.resolveContextWindow(defaults, 'chatgpt', '').window, null);

  const configured = meter.normalizeContextSettings({
    version: 1,
    thresholds: { suggestPercent: 60, warnPercent: 80, reservePercent: 20 },
    providers: {
      chatgpt: {
        window: 128000,
        models: { 'gpt-5-mini': 64000 },
        activeModel: 'gpt-5-mini'
      }
    }
  });
  assert.equal(meter.resolveContextWindow(configured, 'chatgpt', '').window, 64000);
  assert.equal(meter.resolveContextWindow(configured, 'chatgpt', '').source, 'model');
  assert.equal(meter.resolveContextWindow(configured, 'chatgpt', 'other-model').window, 128000);
  assert.equal(meter.resolveContextWindow(configured, 'claude', '').window, null);
  assert.equal(meter.resolveContextWindow(configured, 'claude', '').source, 'unknown');

  assert.throws(
    () => meter.normalizeContextSettings({ thresholds: { suggestPercent: 70, warnPercent: 86, reservePercent: 15 } }),
    /exceed 100/
  );
  assert.throws(
    () => meter.normalizeContextSettings({ thresholds: { suggestPercent: 85, warnPercent: 85, reservePercent: 10 } }),
    /greater than suggest/
  );
  assert.throws(() => meter.normalizeContextSettings({ providers: { chatgpt: { window: 999 } } }), /between/);
  assert.throws(() => meter.normalizeContextSettings({ providers: { chatgpt: { window: 1.5 } } }), /whole number/);
  assert.throws(
    () =>
      meter.normalizeContextSettings({
        providers: { chatgpt: { window: 128000, models: {}, activeModel: 'missing' } }
      }),
    /configured model/
  );
  assert.throws(() => meter.normalizeContextSettings({ thresholds: { suggestPercent: null } }), /whole number/);
  assert.deepEqual(
    meter.parseStoredContextSettings({ thresholds: { suggestPercent: -1 } }).thresholds,
    defaults.thresholds
  );
});

test('context thresholds trigger immediately below, at and above 70% and 85%', () => {
  const thresholds = { suggestPercent: 70, warnPercent: 85, reservePercent: 15 };
  const at = (usageTokens) => meter.evaluateContextUsage({ usageTokens, windowTokens: 1000, thresholds });

  assert.equal(at(699).level, 'none');
  assert.equal(at(699).percentDisplay, 69);
  assert.equal(at(700).level, 'suggest');
  assert.equal(at(700).percentDisplay, 70);
  assert.equal(at(701).level, 'suggest');
  assert.equal(at(849).level, 'suggest');
  assert.equal(at(850).level, 'warn');
  assert.equal(at(850).percentDisplay, 85);
  assert.equal(at(851).level, 'warn');
  assert.equal(at(1200).level, 'warn');
  assert.equal(at(1200).available, true);

  const custom = meter.evaluateContextUsage({
    usageTokens: 600,
    windowTokens: 1000,
    thresholds: { suggestPercent: 50, warnPercent: 75, reservePercent: 20 }
  });
  assert.equal(custom.level, 'suggest');
  assert.equal(custom.reserveTokens, 200);

  const unknown = meter.evaluateContextUsage({ usageTokens: 900, windowTokens: null, thresholds });
  assert.equal(unknown.available, false);
  assert.equal(unknown.percentage, null);
  assert.equal(unknown.percentDisplay, null);
  assert.equal(unknown.level, 'none');
});

test('suggestion dismissal suppresses repeats per threshold and resets on threshold re-entry or new conversation', () => {
  const tracker = meter.createSuggestionTracker();
  const key = 'chatgpt:chat_a';
  assert.equal(tracker.evaluate(key, 'none'), null);
  assert.equal(tracker.evaluate(key, 'suggest'), 'suggest');

  tracker.dismiss(key, 'suggest');
  assert.equal(tracker.evaluate(key, 'suggest'), null);
  assert.equal(tracker.evaluate(key, 'warn'), 'warn');
  tracker.dismiss(key, 'warn');
  assert.equal(tracker.evaluate(key, 'warn'), null);

  // Crossing below a dismissed threshold and re-entering allows one new notice.
  assert.equal(tracker.evaluate(key, 'suggest'), 'suggest');
  tracker.dismiss(key, 'suggest');
  assert.equal(tracker.evaluate(key, 'none'), null);
  assert.equal(tracker.evaluate(key, 'none'), null);
  assert.equal(tracker.evaluate(key, 'suggest'), 'suggest');

  // Another conversation remains independent.
  assert.equal(tracker.evaluate('chatgpt:chat_b', 'suggest'), 'suggest');
  assert.equal(tracker.evaluate('claude:chat_a', 'suggest'), 'suggest');
});

test('observed usage tracker is metadata-only, persists anchors, migrates and falls back safely', () => {
  const backing = new Map();
  const storage = {
    getItem(key) {
      return backing.get(key) || null;
    },
    setItem(key, value) {
      backing.set(key, value);
    }
  };
  const tracker = meter.createObservedUsageTracker({ storage });
  const facet = 'c_fixture';
  tracker.resetForFreshChat({
    providerKey: 'chatgpt',
    conversationFacet: facet,
    sessionId: 'chat_child',
    baselineTokens: 200
  });
  let estimate = estimateFixture({
    sessionId: 'chat_child',
    contextBoundaryMessageId: 'msg_1700000000000_anchor00'
  });
  assert.equal(tracker.get('chatgpt', facet, 'chat_child').awaitingAnchor, true);
  let record = tracker.resolveAnchor('chatgpt', facet, 'chat_child', estimate.contextBoundaryMessageId);
  assert.equal(record.anchorMessageId, 'msg_1700000000000_anchor00');
  assert.equal(record.awaitingAnchor, false);
  assert.equal(meter.estimateObservedUsage({ record, estimate }).tokens, 200);
  assert.equal(meter.estimateObservedUsage({ record, estimate }).source, 'observed');

  estimate = estimateFixture({
    sessionId: 'chat_child',
    anchorMessageId: 'msg_1700000000000_anchor00',
    appendedEstimatedTokens: 125
  });
  assert.equal(meter.estimateObservedUsage({ record, estimate }).tokens, 325);
  assert.equal(meter.estimateObservedUsage({ record, estimate }).source, 'observed');

  record = tracker.get('chatgpt', facet, 'chat_child');
  const partial = meter.estimateObservedUsage({
    record,
    estimate: estimateFixture({ sessionId: 'chat_child', anchorFound: false, archivedTokens: 900 })
  });
  assert.equal(partial.tokens, 200);
  assert.equal(partial.source, 'partial');
  assert.equal(partial.partial, true);
  const unobserved = meter.estimateObservedUsage({ record: null, estimate: estimateFixture({ archivedTokens: 900 }) });
  assert.equal(unobserved.tokens, null);
  assert.equal(unobserved.source, 'unobserved');
  assert.equal(unobserved.archivedTokens, 900);

  assert.equal(tracker.migrateSession('chatgpt', facet, 'chat_child', 'chat_grandchild'), true);
  assert.equal(tracker.get('chatgpt', facet, 'chat_child'), null);
  assert.equal(tracker.get('chatgpt', facet, 'chat_grandchild').baselineTokens, 200);
  assert.equal(tracker.migrateConversation('chatgpt', facet, 'c_other', 'chat_grandchild'), true);
  assert.equal(tracker.get('chatgpt', facet, 'chat_grandchild'), null);
  assert.equal(tracker.get('chatgpt', 'c_other', 'chat_grandchild').baselineTokens, 200);
  const persisted = backing.get(meter.OBSERVED_STATE_STORAGE_KEY);
  assert.equal(persisted.includes('Objective'), false);
  assert.equal(persisted.includes('messages'), false);
});

test('sidebar meter labels estimates and shows unknown windows without a misleading percentage', async () => {
  installSidebarDom();
  const chromeApi = createChromeMock({
    LIST_LOCAL_SIDEBAR: sidebarPayload,
    GET_LOCAL_CHAT_CONTEXT_ESTIMATE: {
      ok: true,
      estimate: estimateFixture({
        archivedTokens: 500,
        workingTokens: 550,
        partialHistory: true,
        coveredMessageCount: 4,
        retainedMessages: 2
      })
    }
  });
  const { controller, compactionStarts } = createController(chromeApi);

  await controller.refreshLocalSidebarReplacement(true);
  await controller.noteFreshProviderConversation({ sessionId: 'chat_alpha', baselineTokens: 500 });
  await controller.refreshContextEstimate({ force: true });
  const html = panel().innerHTML;

  assert.match(html, /Context estimate/);
  assert.match(html, /~500 est\. tokens/);
  assert.match(html, /window unknown/);
  assert.match(html, /data-local-sidebar-context-details="" aria-expanded="false"/);
  assert.match(html, /local-chat-context-details" id="local-chat-context-details" hidden/);
  assert.match(html, /Working context ~550 est\. · Archived chat ~500 est\./);
  assert.match(html, /partial history: 4 covered, 2 retained/);
  assert.match(html, /Compaction estimate: ~550 → ~250 est\. tokens/);
  assert.match(html, /role="img"/);
  assert.doesNotMatch(html, /aria-valuenow/);
  assert.doesNotMatch(html, /% of the configured window/);
  assert.equal(document.querySelector('[data-local-context-suggestion]'), null);
  assert.equal(compactionStarts.length, 0);
  assert.deepEqual(
    chromeApi.calls.map((call) => call.type),
    [
      'LIST_LOCAL_SIDEBAR',
      'SET_LOCAL_CHAT_CONTEXT_OBSERVED_STATE',
      'GET_LOCAL_CHAT_CONTEXT_SETTINGS',
      'GET_LOCAL_CHAT_CONTEXT_OBSERVED_STATE',
      'GET_LOCAL_CHAT_CONTEXT_ESTIMATE',
      'SET_LOCAL_CHAT_CONTEXT_OBSERVED_STATE'
    ]
  );
});

test('sidebar meter shows progress, thresholds, suggestions and dismissible re-entry without auto compaction', async () => {
  installSidebarDom();
  let appendedTokens = 0;
  const chromeApi = createChromeMock(
    {
      LIST_LOCAL_SIDEBAR: sidebarPayload,
      GET_LOCAL_CHAT_CONTEXT_ESTIMATE: (message) => ({
        ok: true,
        estimate: estimateFixture({
          sessionId: message.payload.sessionId,
          archivedTokens: 1200,
          workingTokens: 550,
          contextBoundaryMessageId: 'msg_1700000000000_last0000',
          observedTail: { anchorFound: true, appendedEstimatedTokens: appendedTokens }
        })
      })
    },
    { [meter.SETTINGS_STORAGE_KEY]: settingsFixture(1000) }
  );
  const { controller, compactionStarts, freshStarts } = createController(chromeApi);
  await controller.refreshLocalSidebarReplacement(true);
  await controller.noteFreshProviderConversation({ sessionId: 'chat_alpha', baselineTokens: 0 });
  await controller.refreshContextEstimate({ force: true });
  appendedTokens = 699;
  await controller.refreshContextEstimate({ force: true });
  assert.match(panel().textContent, /69% estimated/);
  assert.equal(panel().querySelector('[role="progressbar"]').getAttribute('aria-valuenow'), '69');
  assert.equal(panel().querySelector('[data-local-context-suggestion]'), null);

  appendedTokens = 700;
  await controller.refreshContextEstimate({ force: true });
  assert.match(panel().textContent, /70% estimated · Suggestion/);
  const suggestion = panel().querySelector('[data-local-context-suggestion]');
  assert.equal(suggestion.getAttribute('data-local-context-suggestion'), 'suggest');
  assert.match(suggestion.textContent, /Suggestion/);
  assert.match(suggestion.textContent, /Compact & Continue/);
  assert.equal(panel().querySelector('[data-local-sidebar-compact]'), null, 'primary compact action is not duplicated');
  assert.equal(panel().querySelector('[data-local-sidebar-fresh-chat]'), null, 'fresh-chat action is not duplicated');
  assert.equal(compactionStarts.length, 0);

  panel().querySelector('[data-local-sidebar-context-suggestion-dismiss]').click();
  assert.equal(panel().querySelector('[data-local-context-suggestion]'), null);
  assert.ok(panel().querySelector('[data-local-sidebar-compact]'), 'primary compact action returns after dismissal');
  assert.ok(panel().querySelector('[data-local-sidebar-fresh-chat]'), 'fresh-chat action returns after dismissal');
  appendedTokens = 700;
  await controller.refreshContextEstimate({ force: true });
  assert.equal(panel().querySelector('[data-local-context-suggestion]'), null);

  appendedTokens = 849;
  await controller.refreshContextEstimate({ force: true });
  assert.equal(panel().querySelector('[data-local-context-suggestion]'), null);
  assert.match(panel().textContent, /84% estimated · Suggestion/);

  appendedTokens = 850;
  await controller.refreshContextEstimate({ force: true });
  assert.match(panel().textContent, /85% estimated · Warning/);
  assert.equal(
    panel().querySelector('[data-local-context-suggestion]').getAttribute('data-local-context-suggestion'),
    'warn'
  );
  assert.match(panel().querySelector('[data-local-context-suggestion]').textContent, /Warning/);
  assert.equal(compactionStarts.length, 0);

  panel().querySelector('[data-local-sidebar-context-suggestion-compact]').click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(compactionStarts.length, 1);
  assert.equal(freshStarts.length, 0);

  appendedTokens = 500;
  await controller.refreshContextEstimate({ force: true });
  assert.equal(panel().querySelector('[data-local-context-suggestion]'), null);
  appendedTokens = 700;
  await controller.refreshContextEstimate({ force: true });
  assert.ok(panel().querySelector('[data-local-context-suggestion]'), 're-entry after crossing down shows again');
  panel().querySelector('[data-local-sidebar-context-suggestion-fresh]').click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(freshStarts.length, 1);

  controller.setStateForTest({
    data: {
      ...sidebarPayload,
      activeSessionId: 'chat_beta',
      active: { sessionId: 'chat_beta', session: sidebarPayload.sessions[1] }
    }
  });
  await controller.noteFreshProviderConversation({ sessionId: 'chat_beta', baselineTokens: 700 });
  await controller.refreshContextEstimate({ force: true });
  assert.ok(panel().querySelector('[data-local-context-suggestion]'), 'dismissal state is isolated per session');
});

test('switching providers isolates dismissal and resolves provider-specific context windows', async () => {
  installSidebarDom();
  const chromeApi = createChromeMock(
    {
      LIST_LOCAL_SIDEBAR: sidebarPayload,
      GET_LOCAL_CHAT_CONTEXT_ESTIMATE: {
        ok: true,
        estimate: estimateFixture({ archivedTokens: 750 })
      }
    },
    {
      [meter.SETTINGS_STORAGE_KEY]: settingsFixture(1000, {
        providers: { claude: { window: 1000, models: {}, activeModel: '' } }
      })
    }
  );
  const { controller, setProvider } = createController(chromeApi);
  await controller.refreshLocalSidebarReplacement(true);
  await controller.noteFreshProviderConversation({ sessionId: 'chat_alpha', baselineTokens: 750 });
  await controller.refreshContextEstimate({ force: true });
  assert.match(panel().textContent, /75% estimated · Suggestion/);
  panel().querySelector('[data-local-sidebar-context-suggestion-dismiss]').click();
  assert.equal(panel().querySelector('[data-local-context-suggestion]'), null);

  setProvider({ name: 'Claude', key: 'claude' });
  await controller.noteFreshProviderConversation({ sessionId: 'chat_alpha', baselineTokens: 750 });
  await controller.refreshContextEstimate({ force: true });
  const state = controller.getContextEstimateState();
  assert.equal(state.providerKey, 'claude');
  assert.match(panel().textContent, /75% estimated · Suggestion/);
  assert.ok(panel().querySelector('[data-local-context-suggestion]'), 'dismissal stays isolated per provider');

  setProvider({ name: 'ChatGPT', key: 'chatgpt' });
  await controller.refreshContextEstimate({ force: true });
  assert.equal(panel().querySelector('[data-local-context-suggestion]'), null);
});

test('context settings dialog validates input, persists locally and updates the active window', async () => {
  installSidebarDom();
  const chromeApi = createChromeMock(
    {
      LIST_LOCAL_SIDEBAR: sidebarPayload,
      GET_LOCAL_CHAT_CONTEXT_ESTIMATE: {
        ok: true,
        estimate: estimateFixture({ archivedTokens: 700 })
      }
    },
    {}
  );
  const { controller } = createController(chromeApi);
  await controller.refreshLocalSidebarReplacement(true);
  await controller.noteFreshProviderConversation({ sessionId: 'chat_alpha', baselineTokens: 700 });
  await controller.refreshContextEstimate({ force: true });
  assert.equal(panel().querySelector('[data-local-context-suggestion]'), null);

  panel().querySelector('[data-local-sidebar-context-settings]').click();
  const dialog = document.querySelector('#local-chat-context-settings-modal');
  assert.ok(dialog);
  assert.match(dialog.textContent, /ChatGPT window and compaction thresholds/);
  assert.equal(dialog.querySelector('#localChatContextProviderWindow').value, '');

  // Invalid: warning must exceed suggestion.
  dialog.querySelector('#localChatContextProviderWindow').value = '1000';
  dialog.querySelector('#localChatContextSuggestPercent').value = '80';
  dialog.querySelector('#localChatContextWarnPercent').value = '70';
  dialog.querySelector('[data-local-chat-dialog-submit]').click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.match(dialog.querySelector('[data-local-chat-context-settings-error]').textContent, /greater than suggest/);
  assert.equal(chromeApi.localStored[meter.SETTINGS_STORAGE_KEY], undefined);

  // Invalid window range.
  dialog.querySelector('#localChatContextProviderWindow').value = '5';
  dialog.querySelector('#localChatContextSuggestPercent').value = '70';
  dialog.querySelector('#localChatContextWarnPercent').value = '85';
  dialog.querySelector('[data-local-chat-dialog-submit]').click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.match(dialog.querySelector('[data-local-chat-context-settings-error]').textContent, /between/);

  // Valid provider window plus model override and thresholds.
  dialog.querySelector('#localChatContextProviderWindow').value = '1000';
  dialog.querySelector('#localChatContextModelName').value = 'gpt-test';
  dialog.querySelector('#localChatContextModelWindow').value = '2000';
  dialog.querySelector('#localChatContextSuggestPercent').value = '60';
  dialog.querySelector('#localChatContextWarnPercent').value = '80';
  dialog.querySelector('#localChatContextReservePercent').value = '20';
  dialog.querySelector('[data-local-chat-dialog-submit]').click();
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(document.querySelector('#local-chat-context-settings-modal'), null);
  const persisted = chromeApi.localStored[meter.SETTINGS_STORAGE_KEY];
  assert.equal(persisted.providers.chatgpt.window, 1000);
  assert.equal(persisted.providers.chatgpt.models['gpt-test'], 2000);
  assert.equal(persisted.providers.chatgpt.activeModel, 'gpt-test');
  assert.deepEqual(persisted.thresholds, { suggestPercent: 60, warnPercent: 80, reservePercent: 20 });
  assert.equal(JSON.stringify(persisted).includes('Alpha'), false);
  assert.deepEqual(chromeApi.syncStored, {}, 'context settings must not be written to synced storage');

  await controller.refreshContextEstimate({ force: true });
  assert.match(panel().textContent, /35% estimated/);
  assert.match(panel().textContent, /~700 \/ 2k est\. tokens/);
  assert.doesNotMatch(panel().textContent, /window unknown/);

  const secondChrome = createChromeMock(
    { LIST_LOCAL_SIDEBAR: sidebarPayload },
    {
      [meter.SETTINGS_STORAGE_KEY]: persisted
    }
  );
  const second = createController(secondChrome, {}, { contextMeterDebounceMs: 0 });
  await second.controller.loadContextSettings();
  assert.equal(second.controller.getContextSettings().providers.chatgpt.activeModel, 'gpt-test');
});

test('stale concurrent context responses cannot overwrite a different active session', async () => {
  installSidebarDom();
  const pending = new Map();
  const chromeApi = createChromeMock({
    LIST_LOCAL_SIDEBAR: sidebarPayload,
    GET_LOCAL_CHAT_CONTEXT_ESTIMATE: (message) =>
      new Promise((resolve) => {
        pending.set(message.payload.sessionId, resolve);
      })
  });
  const { controller } = createController(chromeApi);
  await controller.refreshLocalSidebarReplacement(true);
  await controller.noteFreshProviderConversation({ sessionId: 'chat_alpha', baselineTokens: 100 });

  const alphaRequest = controller.refreshContextEstimate({ force: true });
  await new Promise((resolve) => setTimeout(resolve, 0));
  controller.setStateForTest({
    data: {
      ...sidebarPayload,
      activeSessionId: 'chat_beta',
      active: { sessionId: 'chat_beta', session: sidebarPayload.sessions[1] }
    }
  });
  await controller.noteFreshProviderConversation({ sessionId: 'chat_beta', baselineTokens: 900 });
  const betaRequest = controller.refreshContextEstimate({ force: true });
  await new Promise((resolve) => setTimeout(resolve, 0));
  pending.get('chat_beta')({ ok: true, estimate: estimateFixture({ sessionId: 'chat_beta', archivedTokens: 900 }) });
  await betaRequest;
  pending.get('chat_alpha')({ ok: true, estimate: estimateFixture({ sessionId: 'chat_alpha', archivedTokens: 100 }) });
  await alphaRequest;

  const state = controller.getContextEstimateState();
  assert.equal(state.sessionId, 'chat_beta');
  assert.equal(state.observedTokens, 900);
  assert.match(panel().textContent, /~900 est\. tokens/);
  assert.doesNotMatch(panel().textContent, /~100 est\. tokens/);
});

test('compact only keeps observed provider usage while verified fresh chat and new conversations reset it', async () => {
  installSidebarDom();
  let currentEstimate = estimateFixture({
    archivedTokens: 850,
    workingTokens: 400,
    partialHistory: true,
    compactionStatus: 'noop',
    workingAvailable: true,
    observedTail: { anchorFound: true, appendedEstimatedTokens: 0 }
  });
  const chromeApi = createChromeMock(
    {
      LIST_LOCAL_SIDEBAR: sidebarPayload,
      GET_LOCAL_CHAT_CONTEXT_ESTIMATE: () => ({ ok: true, estimate: currentEstimate })
    },
    { [meter.SETTINGS_STORAGE_KEY]: settingsFixture(1000) }
  );
  const { controller } = createController(chromeApi);
  await controller.refreshLocalSidebarReplacement(true);
  await controller.noteFreshProviderConversation({ sessionId: 'chat_alpha', baselineTokens: 850 });
  await controller.refreshContextEstimate({ force: true });

  assert.equal(controller.getContextEstimateState().observedTokens, 850);
  assert.match(panel().textContent, /85% estimated · Warning/);
  assert.equal(controller.getContextEstimateState().observedSource, 'observed');

  // Compact only changes working context; observed provider usage is unchanged.
  currentEstimate = estimateFixture({
    archivedTokens: 850,
    workingTokens: 300,
    partialHistory: true,
    compactionStatus: 'noop',
    observedTail: { anchorFound: true, appendedEstimatedTokens: 0 }
  });
  await controller.refreshContextEstimate({ force: true });
  assert.equal(controller.getContextEstimateState().observedTokens, 850);
  assert.equal(controller.getContextEstimateState().observedSource, 'observed');
  assert.match(panel().textContent, /Warning|Suggestion/);

  // Verified fresh-chat transition resets observed usage to the restored context baseline.
  await controller.noteFreshProviderConversation({ sessionId: 'chat_alpha', baselineTokens: 200 });
  currentEstimate = estimateFixture({
    archivedTokens: 850,
    workingTokens: 300,
    partialHistory: true,
    compactionStatus: 'noop',
    contextBoundaryMessageId: 'msg_1700000000000_anchor00',
    observedTail: { anchorFound: true, anchorMessageId: 'msg_1700000000000_anchor00', appendedEstimatedTokens: 0 }
  });
  await controller.refreshContextEstimate({ force: true });
  assert.equal(controller.getContextEstimateState().observedTokens, 200);
  assert.equal(controller.getContextEstimateState().observedSource, 'observed');
  assert.equal(panel().querySelector('[data-local-context-suggestion]'), null);
  assert.match(panel().textContent, /20% estimated/);

  // A later appended message is added to the fresh chat baseline, not the old archive.
  currentEstimate = estimateFixture({
    archivedTokens: 850,
    workingTokens: 300,
    partialHistory: true,
    compactionStatus: 'noop',
    observedTail: {
      anchorFound: true,
      anchorMessageId: 'msg_1700000000000_anchor00',
      appendedEstimatedTokens: 550
    }
  });
  await controller.refreshContextEstimate({ force: true });
  assert.equal(controller.getContextEstimateState().observedTokens, 750);
  assert.equal(controller.getContextEstimateState().observedSource, 'observed');
  assert.match(panel().textContent, /75% estimated · Suggestion/);
});

test('confirmed new provider conversation resets observed usage to messages after the reset', async () => {
  installSidebarDom();
  let hasTurns = true;
  const chromeApi = createChromeMock(
    {
      LIST_LOCAL_SIDEBAR: sidebarPayload,
      GET_LOCAL_CHAT_CONTEXT_ESTIMATE: () => ({
        ok: true,
        estimate: estimateFixture({
          archivedTokens: 1200,
          workingTokens: 1200,
          contextBoundaryMessageId: 'msg_1700000000000_anchor00',
          observedTail: { anchorFound: true, appendedEstimatedTokens: 0 }
        })
      })
    },
    { [meter.SETTINGS_STORAGE_KEY]: settingsFixture(1000) }
  );
  const { controller } = createController(chromeApi, { hasProviderTurns: () => hasTurns });
  await controller.refreshLocalSidebarReplacement(true);
  window.history.pushState({}, '', '/c/previous?temporary-chat=true');
  await controller.noteFreshProviderConversation({ sessionId: 'chat_alpha', baselineTokens: 1200 });
  await controller.refreshContextEstimate({ force: true });
  assert.equal(controller.getContextEstimateState().observedTokens, 1200);

  hasTurns = false;
  window.history.pushState({}, '', '/?temporary-chat=true');
  await controller.refreshContextEstimate({ force: true });
  assert.equal(controller.getContextEstimateState().observedTokens, 0);

  const cachedEstimate = chromeApi.runtime.sendMessage;
  chromeApi.runtime.sendMessage = async (message) => {
    if (message.type === 'GET_LOCAL_CHAT_CONTEXT_ESTIMATE') {
      assert.equal(message.payload.anchorMessageId, 'msg_1700000000000_anchor00');
      return {
        ok: true,
        estimate: estimateFixture({
          archivedTokens: 1200,
          workingTokens: 1200,
          observedTail: {
            anchorFound: true,
            anchorMessageId: 'msg_1700000000000_anchor00',
            appendedEstimatedTokens: 300
          }
        })
      };
    }
    return cachedEstimate(message);
  };
  await controller.refreshContextEstimate({ force: true });
  assert.equal(controller.getContextEstimateState().observedTokens, 300);
  assert.equal(controller.getContextEstimateState().observedSource, 'observed');
});

test('context estimate updates are debounced and cached until session metadata changes', async () => {
  installSidebarDom();
  const chromeApi = createChromeMock({
    LIST_LOCAL_SIDEBAR: sidebarPayload,
    GET_LOCAL_CHAT_CONTEXT_ESTIMATE: {
      ok: true,
      estimate: estimateFixture({ archivedTokens: 500 })
    }
  });
  const { controller } = createController(chromeApi, {}, { contextMeterDebounceMs: 20 });
  await controller.refreshLocalSidebarReplacement(true);
  await new Promise((resolve) => setTimeout(resolve, 60));
  const estimateCalls = () => chromeApi.calls.filter((call) => call.type === 'GET_LOCAL_CHAT_CONTEXT_ESTIMATE');
  const firstCount = estimateCalls().length;
  assert.ok(firstCount >= 1);

  controller.scheduleContextEstimateRefresh({ force: true });
  controller.scheduleContextEstimateRefresh({ force: true });
  controller.scheduleContextEstimateRefresh({ force: true });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(estimateCalls().length, firstCount + 1);

  await controller.refreshContextEstimate();
  assert.equal(estimateCalls().length, firstCount + 1, 'unchanged metadata reuses the cached estimate');

  controller.setStateForTest({
    data: {
      ...sidebarPayload,
      sessions: sidebarPayload.sessions.map((session) =>
        session.id === 'chat_alpha' ? { ...session, messageCount: 9, updatedAt: '2026-08-16T20:00:00Z' } : session
      )
    }
  });
  await controller.refreshContextEstimate();
  assert.equal(estimateCalls().length, firstCount + 2, 'changed session metadata refreshes the estimate');
});

test('sidebar scroll and focus are preserved when an in-flight context estimate refresh completes', async () => {
  installSidebarDom();
  const sessions = Array.from({ length: 60 }, (_, index) => ({
    ...sidebarPayload.sessions[0],
    id: `chat_${index}`,
    title: `Chat ${index}`
  }));
  let finishEstimate;
  const chromeApi = createChromeMock(
    {
      LIST_LOCAL_SIDEBAR: { ...sidebarPayload, sessions },
      GET_LOCAL_CHAT_CONTEXT_ESTIMATE: () =>
        new Promise((resolve) => {
          finishEstimate = resolve;
        })
    },
    { [meter.SETTINGS_STORAGE_KEY]: settingsFixture(1000) }
  );
  const { controller } = createController(chromeApi);
  await controller.refreshLocalSidebarReplacement(true);
  await controller.noteFreshProviderConversation({ sessionId: 'chat_alpha', baselineTokens: 750 });
  const list = () => document.querySelector('.local-chat-sidebar-chat-list');
  list().scrollTop = 600;
  const settingsButton = panel().querySelector('[data-local-sidebar-context-settings]');
  settingsButton.focus();
  assert.equal(document.activeElement, settingsButton);

  const pending = controller.refreshContextEstimate({ force: true });
  await new Promise((resolve) => setTimeout(resolve, 0));
  list().scrollTop = 900;
  finishEstimate({ ok: true, estimate: estimateFixture({ archivedTokens: 750 }) });
  await pending;

  assert.equal(list().scrollTop, 900);
  assert.equal(document.activeElement, panel().querySelector('[data-local-sidebar-context-settings]'));
  assert.match(panel().textContent, /75% estimated · Suggestion/);
});

test('transient provider turn disappearance does not reset observed provider usage', async () => {
  installSidebarDom();
  let hasTurns = true;
  const chromeApi = createChromeMock(
    {
      LIST_LOCAL_SIDEBAR: sidebarPayload,
      GET_LOCAL_CHAT_CONTEXT_ESTIMATE: () => ({
        ok: true,
        estimate: estimateFixture({
          archivedTokens: 1000,
          contextBoundaryMessageId: 'msg_1700000000000_last0000',
          observedTail: { anchorFound: true, appendedEstimatedTokens: 0 }
        })
      })
    },
    { [meter.SETTINGS_STORAGE_KEY]: settingsFixture(100000) }
  );
  const { controller } = createController(chromeApi, { hasProviderTurns: () => hasTurns });
  await controller.noteFreshProviderConversation({ sessionId: 'chat_alpha', baselineTokens: 91_000 });
  await renderWithEstimate(controller);
  assert.equal(controller.getContextEstimateState().observedTokens, 91_000);
  assert.equal(controller.getContextEstimateState().observedSource, 'observed');

  hasTurns = false;
  await controller.refreshContextEstimate({ force: true });
  assert.equal(controller.getContextEstimateState().observedTokens, 91_000, 'same identity and URL must keep usage');
  assert.equal(controller.getContextEstimateState().observedSource, 'observed');

  hasTurns = true;
  await controller.refreshContextEstimate({ force: true });
  assert.equal(controller.getContextEstimateState().observedTokens, 91_000);
  assert.equal(controller.getContextEstimateState().observedSource, 'observed');
});

test('provider conversation identity isolates observed usage and dismissals across conversations', async () => {
  installSidebarDom();
  let appended = 900;
  const chromeApi = createChromeMock(
    {
      LIST_LOCAL_SIDEBAR: sidebarPayload,
      GET_LOCAL_CHAT_CONTEXT_ESTIMATE: () => ({
        ok: true,
        estimate: estimateFixture({
          archivedTokens: 1200,
          contextBoundaryMessageId: 'msg_1700000000000_last0000',
          observedTail: { anchorFound: true, appendedEstimatedTokens: appended }
        })
      })
    },
    { [meter.SETTINGS_STORAGE_KEY]: settingsFixture(1000) }
  );
  const { controller } = createController(chromeApi);
  await renderWithEstimate(controller);
  assert.equal(controller.getContextEstimateState().observedSource, 'unobserved', 'archive must not look observed');
  assert.equal(panel().querySelector('[data-local-context-suggestion]'), null);

  window.history.pushState({}, '', '/c/one?temporary-chat=true');
  await controller.noteFreshProviderConversation({ sessionId: 'chat_alpha', baselineTokens: 100 });
  await controller.refreshContextEstimate({ force: true });
  assert.equal(controller.getContextEstimateState().observedTokens, 100);
  appended = 900;
  await controller.refreshContextEstimate({ force: true });
  assert.equal(controller.getContextEstimateState().observedTokens, 1000);
  assert.ok(panel().querySelector('[data-local-context-suggestion]'));
  panel().querySelector('[data-local-sidebar-context-suggestion-dismiss]').click();
  assert.equal(panel().querySelector('[data-local-context-suggestion]'), null);

  // Another populated provider conversation with the same local session must not inherit usage or dismissal.
  window.history.pushState({}, '', '/c/two?temporary-chat=true');
  await controller.refreshContextEstimate({ force: true });
  assert.equal(controller.getContextEstimateState().observedSource, 'unobserved');
  assert.equal(controller.getContextEstimateState().observedTokens, null);
  assert.equal(panel().querySelector('[data-local-context-suggestion]'), null);

  window.history.pushState({}, '', '/?temporary-chat=true');
  await controller.noteFreshProviderConversation({ sessionId: 'chat_alpha', baselineTokens: 800 });
  await controller.refreshContextEstimate({ force: true });
  assert.equal(controller.getContextEstimateState().observedTokens, 800);
  appended = 300;
  await controller.refreshContextEstimate({ force: true });
  assert.equal(controller.getContextEstimateState().observedTokens, 1100);
  assert.ok(
    panel().querySelector('[data-local-context-suggestion]'),
    'dismissal in one conversation does not hide another'
  );
  panel().querySelector('[data-local-sidebar-context-suggestion-dismiss]').click();

  window.history.pushState({}, '', '/c/one?temporary-chat=true');
  appended = 900;
  await controller.refreshContextEstimate({ force: true });
  assert.equal(controller.getContextEstimateState().observedTokens, 1000, 'returning keeps conversation usage');
  assert.equal(panel().querySelector('[data-local-context-suggestion]'), null, 'returning keeps that dismissal');
});

test('first submission migrates an empty new-chat baseline to the permanent conversation URL', async () => {
  installSidebarDom();
  let hasTurns = false;
  let appended = 0;
  const chromeApi = createChromeMock(
    {
      LIST_LOCAL_SIDEBAR: sidebarPayload,
      GET_LOCAL_CHAT_CONTEXT_ESTIMATE: () => ({
        ok: true,
        estimate: estimateFixture({
          archivedTokens: 800,
          contextBoundaryMessageId: 'msg_1700000000000_last0000',
          observedTail: { anchorFound: true, appendedEstimatedTokens: appended }
        })
      })
    },
    { [meter.SETTINGS_STORAGE_KEY]: settingsFixture(1000) }
  );
  const { controller } = createController(chromeApi, { hasProviderTurns: () => hasTurns });
  window.history.pushState({}, '', '/?temporary-chat=true');
  await controller.noteFreshProviderConversation({ sessionId: 'chat_alpha', baselineTokens: 50 });
  await renderWithEstimate(controller);
  assert.equal(controller.getContextEstimateState().observedTokens, 50);

  const submission = installWiredSubmission(controller, { text: 'First message' });
  submission.pointerDown();
  submission.click();
  window.history.pushState({}, '', '/c/new-permanent?temporary-chat=true');
  hasTurns = true;
  appended = 120;
  await controller.refreshContextEstimate({ force: true });
  assert.equal(controller.getContextEstimateState().observedTokens, 170, 'new-chat baseline survives URL transition');
  assert.equal(controller.getContextEstimateState().observedSource, 'observed');

  window.history.pushState({}, '', '/c/new-permanent?temporary-chat=true');
  await controller.refreshContextEstimate({ force: true });
  assert.equal(controller.getContextEstimateState().observedTokens, 170, 'permanent conversation keeps its record');
});

test('opening an existing conversation from a new-chat page does not migrate the new-chat baseline', async () => {
  installSidebarDom();
  let hasTurns = false;
  const chromeApi = createChromeMock(
    {
      LIST_LOCAL_SIDEBAR: sidebarPayload,
      GET_LOCAL_CHAT_CONTEXT_ESTIMATE: () => ({
        ok: true,
        estimate: estimateFixture({
          archivedTokens: 800,
          contextBoundaryMessageId: 'msg_1700000000000_last0000',
          observedTail: { anchorFound: true, appendedEstimatedTokens: 120 }
        })
      })
    },
    { [meter.SETTINGS_STORAGE_KEY]: settingsFixture(1000) }
  );
  const { controller } = createController(chromeApi, { hasProviderTurns: () => hasTurns });
  window.history.pushState({}, '', '/?temporary-chat=true');
  await controller.noteFreshProviderConversation({ sessionId: 'chat_alpha', baselineTokens: 50 });
  await renderWithEstimate(controller);
  assert.equal(controller.getContextEstimateState().observedTokens, 50);

  // URL change plus visible turns is not a first submission: this opens an existing chat.
  hasTurns = true;
  window.history.pushState({}, '', '/c/existing?temporary-chat=true');
  await controller.refreshContextEstimate({ force: true });
  const state = controller.getContextEstimateState();
  assert.equal(state.observedSource, 'unobserved');
  assert.equal(state.observedTokens, null);
  assert.equal(state.anchorMessageId, '');
  assert.match(panel().textContent, /not observed/i);
  assert.doesNotMatch(panel().textContent, /~170 est\. tokens/);
  const destinationFacet = meter.conversationIdentityFacet({ key: 'chatgpt:temporary:existing' });
  assert.equal(chromeApi.observedStored.has(`chatgpt:${destinationFacet}:chat_alpha`), false);
  const newFacet = meter.conversationIdentityFacet({ key: 'chatgpt:temporary-new:new' });
  assert.deepEqual(chromeApi.observedStored.get(`chatgpt:${newFacet}:chat_alpha`), {
    baselineTokens: 0,
    anchorMessageId: null,
    awaitingAnchor: true
  });
});

test('confirmed Enter submission migrates an empty new-chat baseline to the permanent URL', async () => {
  installSidebarDom();
  let appended = 0;
  const chromeApi = createChromeMock(
    {
      LIST_LOCAL_SIDEBAR: sidebarPayload,
      GET_LOCAL_CHAT_CONTEXT_ESTIMATE: () => ({
        ok: true,
        estimate: estimateFixture({
          archivedTokens: 800,
          contextBoundaryMessageId: 'msg_1700000000000_last0000',
          observedTail: { anchorFound: true, appendedEstimatedTokens: appended }
        })
      })
    },
    { [meter.SETTINGS_STORAGE_KEY]: settingsFixture(1000) }
  );
  const { controller } = createController(chromeApi);
  window.history.pushState({}, '', '/?temporary-chat=true');
  await controller.noteFreshProviderConversation({ sessionId: 'chat_alpha', baselineTokens: 50 });
  await renderWithEstimate(controller);
  assert.equal(controller.getContextEstimateState().observedTokens, 50);

  const submission = installWiredSubmission(controller, { text: 'First message' });
  submission.enter();
  window.history.pushState({}, '', '/c/enter-permanent?temporary-chat=true');
  appended = 120;
  await controller.refreshContextEstimate({ force: true });
  assert.equal(controller.getContextEstimateState().observedTokens, 170);
  assert.equal(controller.getContextEstimateState().observedSource, 'observed');
});

test('cancelled pointer action on send cannot authorize new-chat baseline migration', async () => {
  installSidebarDom();
  const chromeApi = createChromeMock(
    {
      LIST_LOCAL_SIDEBAR: sidebarPayload,
      GET_LOCAL_CHAT_CONTEXT_ESTIMATE: () => ({
        ok: true,
        estimate: estimateFixture({
          archivedTokens: 800,
          contextBoundaryMessageId: 'msg_1700000000000_last0000',
          observedTail: { anchorFound: true, appendedEstimatedTokens: 120 }
        })
      })
    },
    { [meter.SETTINGS_STORAGE_KEY]: settingsFixture(1000) }
  );
  const { controller } = createController(chromeApi);
  window.history.pushState({}, '', '/?temporary-chat=true');
  await controller.noteFreshProviderConversation({ sessionId: 'chat_alpha', baselineTokens: 50 });
  await renderWithEstimate(controller);
  assert.equal(controller.getContextEstimateState().observedTokens, 50);

  const submission = installWiredSubmission(controller, { text: 'Draft prompt' });
  submission.pointerDown();
  submission.pointerCancel();

  window.history.pushState({}, '', '/c/existing?temporary-chat=true');
  await controller.refreshContextEstimate({ force: true });
  const state = controller.getContextEstimateState();
  assert.equal(state.observedSource, 'unobserved');
  assert.equal(state.observedTokens, null);
  assert.match(panel().textContent, /not observed/i);
  const destinationFacet = meter.conversationIdentityFacet({ key: 'chatgpt:temporary:existing' });
  assert.equal(chromeApi.observedStored.has(`chatgpt:${destinationFacet}:chat_alpha`), false);
});

for (const editTiming of ['no edit', 'immediate edit', 'later edit']) {
  test(`cancelled provider click cannot authorize baseline migration (${editTiming})`, async () => {
    installSidebarDom();
    const chromeApi = createChromeMock(
      {
        LIST_LOCAL_SIDEBAR: sidebarPayload,
        GET_LOCAL_CHAT_CONTEXT_ESTIMATE: () => ({
          ok: true,
          estimate: estimateFixture({
            archivedTokens: 800,
            contextBoundaryMessageId: 'msg_1700000000000_last0000',
            observedTail: { anchorFound: true, appendedEstimatedTokens: 120 }
          })
        })
      },
      { [meter.SETTINGS_STORAGE_KEY]: settingsFixture(1000) }
    );
    const { controller } = createController(chromeApi);
    window.history.pushState({}, '', '/?temporary-chat=true');
    await controller.noteFreshProviderConversation({ sessionId: 'chat_alpha', baselineTokens: 50 });
    await renderWithEstimate(controller);
    assert.equal(controller.getContextEstimateState().observedTokens, 50);

    const submission = installWiredSubmission(controller, { text: 'Draft prompt' });
    submission.send.addEventListener('click', (event) => event.preventDefault());
    submission.pointerDown();
    const dispatched = submission.click();
    assert.equal(dispatched, false, 'provider listener cancels the click during propagation');

    if (editTiming === 'later edit') await new Promise((resolve) => setTimeout(resolve, 0));
    if (editTiming !== 'no edit') {
      submission.input.value = 'Edited unsent draft';
      submission.input.dispatchEvent(new window.InputEvent('input', { bubbles: true, inputType: 'insertText' }));
    }

    window.history.pushState({}, '', '/c/existing?temporary-chat=true');
    await controller.refreshContextEstimate({ force: true });
    const state = controller.getContextEstimateState();
    assert.equal(state.observedSource, 'unobserved');
    assert.equal(state.observedTokens, null);
    assert.match(panel().textContent, /not observed/i);
    const destinationFacet = meter.conversationIdentityFacet({ key: 'chatgpt:temporary:existing' });
    assert.equal(chromeApi.observedStored.has(`chatgpt:${destinationFacet}:chat_alpha`), false);
  });
}

test('SPA provider that cancels default browser action but accepts the prompt still migrates the baseline', async () => {
  installSidebarDom();
  let appended = 0;
  const chromeApi = createChromeMock(
    {
      LIST_LOCAL_SIDEBAR: sidebarPayload,
      GET_LOCAL_CHAT_CONTEXT_ESTIMATE: () => ({
        ok: true,
        estimate: estimateFixture({
          archivedTokens: 800,
          contextBoundaryMessageId: 'msg_1700000000000_last0000',
          observedTail: { anchorFound: true, appendedEstimatedTokens: appended }
        })
      })
    },
    { [meter.SETTINGS_STORAGE_KEY]: settingsFixture(1000) }
  );
  const { controller } = createController(chromeApi);
  window.history.pushState({}, '', '/?temporary-chat=true');
  await controller.noteFreshProviderConversation({ sessionId: 'chat_alpha', baselineTokens: 50 });
  await renderWithEstimate(controller);
  assert.equal(controller.getContextEstimateState().observedTokens, 50);

  const submission = installWiredSubmission(controller, { text: 'First message' });
  submission.send.addEventListener('click', (event) => {
    event.preventDefault();
    submission.input.value = '';
  });
  submission.pointerDown();
  const dispatched = submission.click();
  assert.equal(dispatched, false, 'provider listener prevents default browser action');

  window.history.pushState({}, '', '/c/spa-permanent?temporary-chat=true');
  appended = 120;
  await controller.refreshContextEstimate({ force: true });
  assert.equal(controller.getContextEstimateState().observedTokens, 170);
  assert.equal(controller.getContextEstimateState().observedSource, 'observed');
});

test('unsuccessful send attempts cannot authorize new-chat baseline migration', async () => {
  installSidebarDom();
  const chromeApi = createChromeMock(
    {
      LIST_LOCAL_SIDEBAR: sidebarPayload,
      GET_LOCAL_CHAT_CONTEXT_ESTIMATE: () => ({
        ok: true,
        estimate: estimateFixture({
          archivedTokens: 800,
          contextBoundaryMessageId: 'msg_1700000000000_last0000',
          observedTail: { anchorFound: true, appendedEstimatedTokens: 120 }
        })
      })
    },
    { [meter.SETTINGS_STORAGE_KEY]: settingsFixture(1000) }
  );
  const { controller } = createController(chromeApi);
  window.history.pushState({}, '', '/?temporary-chat=true');
  await controller.noteFreshProviderConversation({ sessionId: 'chat_alpha', baselineTokens: 50 });
  await renderWithEstimate(controller);
  assert.equal(controller.getContextEstimateState().observedTokens, 50);

  const submission = installWiredSubmission(controller, { text: 'Draft prompt' });
  submission.click(true);
  submission.enter({ shiftKey: true });
  submission.enter({ isComposing: true });
  submission.enter({ cancelled: true });
  submission.click(true);
  submission.send.disabled = true;
  submission.pointerDown();
  submission.click();
  submission.enter();
  submission.send.disabled = false;
  submission.input.value = '';
  submission.click();
  submission.input.value = 'Draft prompt';
  submission.pointerDown(2);

  window.history.pushState({}, '', '/c/existing?temporary-chat=true');
  await controller.refreshContextEstimate({ force: true });
  const state = controller.getContextEstimateState();
  assert.equal(state.observedSource, 'unobserved');
  assert.equal(state.observedTokens, null);
  assert.match(panel().textContent, /not observed/i);
  const destinationFacet = meter.conversationIdentityFacet({ key: 'chatgpt:temporary:existing' });
  assert.equal(chromeApi.observedStored.has(`chatgpt:${destinationFacet}:chat_alpha`), false);
});

test('opening an existing conversation restores its existing destination record instead of migrating', async () => {
  installSidebarDom();
  const chromeApi = createChromeMock(
    {
      LIST_LOCAL_SIDEBAR: sidebarPayload,
      GET_LOCAL_CHAT_CONTEXT_ESTIMATE: () => ({
        ok: true,
        estimate: estimateFixture({
          archivedTokens: 800,
          contextBoundaryMessageId: 'msg_1700000000000_last0000',
          observedTail: {
            anchorFound: true,
            anchorMessageId: 'msg_existing_anchor',
            appendedEstimatedTokens: 0
          }
        })
      })
    },
    { [meter.SETTINGS_STORAGE_KEY]: settingsFixture(1000) }
  );
  const { controller } = createController(chromeApi);
  window.history.pushState({}, '', '/?temporary-chat=true');
  await controller.noteFreshProviderConversation({ sessionId: 'chat_alpha', baselineTokens: 50 });
  await renderWithEstimate(controller);
  const destinationFacet = meter.conversationIdentityFacet({ key: 'chatgpt:temporary:existing' });
  const destinationKey = `chatgpt:${destinationFacet}:chat_alpha`;
  chromeApi.observedStored.set(destinationKey, {
    baselineTokens: 700,
    anchorMessageId: 'msg_existing_anchor',
    awaitingAnchor: false
  });

  const submission = installWiredSubmission(controller, { text: 'First message' });
  submission.pointerDown();
  submission.click();
  window.history.pushState({}, '', '/c/existing?temporary-chat=true');
  await controller.refreshContextEstimate({ force: true });
  const state = controller.getContextEstimateState();
  assert.equal(state.observedSource, 'observed');
  assert.equal(state.observedTokens, 700, 'existing destination baseline wins over the new-chat baseline');
  assert.deepEqual(chromeApi.observedStored.get(destinationKey), {
    baselineTokens: 700,
    anchorMessageId: 'msg_existing_anchor',
    awaitingAnchor: false
  });
  assert.match(panel().textContent, /~700 \/ 1k est\. tokens/);
  const newFacet = meter.conversationIdentityFacet({ key: 'chatgpt:temporary-new:new' });
  assert.deepEqual(chromeApi.observedStored.get(`chatgpt:${newFacet}:chat_alpha`), {
    baselineTokens: 0,
    anchorMessageId: null,
    awaitingAnchor: true
  });
});

test('delayed observed-state write from one conversation cannot overwrite another completed estimate', async () => {
  installSidebarDom();
  window.history.pushState({}, '', '/c/one?temporary-chat=true');
  let nextEstimate = null;
  const chromeApi = createChromeMock(
    {
      LIST_LOCAL_SIDEBAR: sidebarPayload,
      GET_LOCAL_CHAT_CONTEXT_ESTIMATE: () => ({ ok: true, estimate: nextEstimate })
    },
    { [meter.SETTINGS_STORAGE_KEY]: settingsFixture(1000) }
  );
  const originalSend = chromeApi.runtime.sendMessage;
  let releaseDelayedSave = null;
  chromeApi.runtime.sendMessage = async (message) => {
    if (
      message.type === 'SET_LOCAL_CHAT_CONTEXT_OBSERVED_STATE' &&
      message.payload?.record?.anchorMessageId === 'msg_a'
    ) {
      await new Promise((resolve) => {
        releaseDelayedSave = resolve;
      });
    }
    return originalSend(message);
  };
  const { controller } = createController(chromeApi);
  await controller.refreshLocalSidebarReplacement(true);
  await controller.noteFreshProviderConversation({ sessionId: 'chat_alpha', baselineTokens: 100 });
  nextEstimate = estimateFixture({
    archivedTokens: 500,
    contextBoundaryMessageId: 'msg_a',
    updatedAt: 'conversation-a',
    observedTail: { anchorFound: true, anchorMessageId: 'msg_a', appendedEstimatedTokens: 0 }
  });

  const requestA = controller.refreshContextEstimate({ force: true });
  for (let index = 0; index < 20 && !releaseDelayedSave; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  assert.ok(releaseDelayedSave, 'conversation A observed-state write should be delayed');
  assert.equal(controller.getContextEstimateState().status, 'loading');

  window.history.pushState({}, '', '/c/two?temporary-chat=true');
  await controller.noteFreshProviderConversation({ sessionId: 'chat_alpha', baselineTokens: 900 });
  nextEstimate = estimateFixture({
    archivedTokens: 900,
    contextBoundaryMessageId: 'msg_b',
    updatedAt: 'conversation-b',
    observedTail: { anchorFound: true, anchorMessageId: 'msg_b', appendedEstimatedTokens: 0 }
  });
  await controller.refreshContextEstimate({ force: true });
  const facetTwo = meter.conversationIdentityFacet({ key: 'chatgpt:temporary:two' });
  assert.equal(controller.getContextEstimateState().conversationFacet, facetTwo);
  assert.equal(controller.getContextEstimateState().observedTokens, 900);
  assert.match(panel().textContent, /~900 \/ 1k est\. tokens/);

  releaseDelayedSave();
  await requestA;
  const state = controller.getContextEstimateState();
  assert.equal(state.conversationFacet, facetTwo, 'stale save must not change the published conversation');
  assert.equal(state.observedTokens, 900, 'stale save must not overwrite conversation B usage');
  assert.equal(state.estimate?.updatedAt, 'conversation-b');
  assert.match(panel().textContent, /~900 \/ 1k est\. tokens/);
  assert.doesNotMatch(panel().textContent, /~100 \/ 1k est\. tokens/);
});

test('delayed observed-state write cannot publish or cache an estimate after session metadata changes', async () => {
  installSidebarDom();
  window.history.pushState({}, '', '/c/one?temporary-chat=true');
  let nextEstimate = null;
  let estimateCalls = 0;
  const chromeApi = createChromeMock(
    {
      LIST_LOCAL_SIDEBAR: sidebarPayload,
      GET_LOCAL_CHAT_CONTEXT_ESTIMATE: () => {
        estimateCalls += 1;
        return { ok: true, estimate: nextEstimate };
      }
    },
    { [meter.SETTINGS_STORAGE_KEY]: settingsFixture(1000) }
  );
  const originalSend = chromeApi.runtime.sendMessage;
  let releaseDelayedSave = null;
  chromeApi.runtime.sendMessage = async (message) => {
    if (
      message.type === 'SET_LOCAL_CHAT_CONTEXT_OBSERVED_STATE' &&
      message.payload?.record?.anchorMessageId === 'msg_old'
    ) {
      await new Promise((resolve) => {
        releaseDelayedSave = resolve;
      });
    }
    return originalSend(message);
  };
  const { controller } = createController(chromeApi, {}, { contextMeterDebounceMs: 20 });
  await controller.refreshLocalSidebarReplacement(true);
  await controller.noteFreshProviderConversation({ sessionId: 'chat_alpha', baselineTokens: 500 });
  nextEstimate = estimateFixture({
    archivedTokens: 500,
    contextBoundaryMessageId: 'msg_old',
    updatedAt: 'old',
    observedTail: { anchorFound: true, anchorMessageId: 'msg_old', appendedEstimatedTokens: 0 }
  });

  const request = controller.refreshContextEstimate({ force: true });
  for (let index = 0; index < 20 && !releaseDelayedSave; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  assert.ok(releaseDelayedSave, 'observed-state anchor write should be delayed');
  controller.setStateForTest({
    data: {
      ...sidebarPayload,
      sessions: sidebarPayload.sessions.map((session) =>
        session.id === 'chat_alpha' ? { ...session, messageCount: 7, updatedAt: '2026-08-16T21:00:00Z' } : session
      )
    }
  });
  nextEstimate = estimateFixture({
    archivedTokens: 500,
    contextBoundaryMessageId: 'msg_old',
    updatedAt: 'new',
    observedTail: { anchorFound: true, anchorMessageId: 'msg_old', appendedEstimatedTokens: 0 }
  });

  releaseDelayedSave();
  await request;
  assert.equal(controller.getContextEstimateState().status, 'loading', 'stale estimate must not be published');
  assert.notEqual(controller.getContextEstimateState().estimate?.updatedAt, 'old');
  await new Promise((resolve) => setTimeout(resolve, 80));
  const state = controller.getContextEstimateState();
  assert.equal(estimateCalls, 2, 'exactly one debounced replacement estimate is requested');
  assert.equal(state.status, 'ready');
  assert.equal(state.estimate?.updatedAt, 'new');
  assert.equal(state.observedTokens, 500);
  assert.equal(state.observedSource, 'observed');
  await controller.refreshContextEstimate();
  assert.equal(estimateCalls, 2, 'validated result is cached only for the current metadata revision');
});

test('delayed new-chat transition migration cannot overwrite a newer completed estimate', async () => {
  installSidebarDom();
  window.history.pushState({}, '', '/?temporary-chat=true');
  const chromeApi = createChromeMock(
    {
      LIST_LOCAL_SIDEBAR: sidebarPayload,
      GET_LOCAL_CHAT_CONTEXT_ESTIMATE: (message) =>
        message.payload.sessionId === 'chat_beta'
          ? {
              ok: true,
              estimate: estimateFixture({
                sessionId: 'chat_beta',
                archivedTokens: 900,
                contextBoundaryMessageId: 'msg_beta',
                updatedAt: 'beta',
                observedTail: { anchorFound: true, anchorMessageId: 'msg_beta', appendedEstimatedTokens: 0 }
              })
            }
          : {
              ok: true,
              estimate: estimateFixture({
                sessionId: 'chat_alpha',
                archivedTokens: 100,
                contextBoundaryMessageId: 'msg_alpha',
                updatedAt: 'alpha',
                observedTail: { anchorFound: true, anchorMessageId: 'msg_alpha', appendedEstimatedTokens: 0 }
              })
            }
    },
    { [meter.SETTINGS_STORAGE_KEY]: settingsFixture(1000) }
  );
  const originalSend = chromeApi.runtime.sendMessage;
  const facetOne = meter.conversationIdentityFacet({ key: 'chatgpt:temporary:one' });
  let releaseMigration = null;
  chromeApi.runtime.sendMessage = async (message) => {
    if (
      message.type === 'MIGRATE_LOCAL_CHAT_CONTEXT_OBSERVED_STATE' &&
      message.payload?.toConversationFacet === facetOne
    ) {
      await new Promise((resolve) => {
        releaseMigration = resolve;
      });
    }
    return originalSend(message);
  };
  const { controller } = createController(chromeApi);
  await controller.refreshLocalSidebarReplacement(true);
  await controller.noteFreshProviderConversation({ sessionId: 'chat_alpha', baselineTokens: 100 });
  await renderWithEstimate(controller);
  assert.equal(controller.getContextEstimateState().observedTokens, 100);

  const submission = installWiredSubmission(controller, { text: 'First message' });
  submission.pointerDown();
  submission.click();
  window.history.pushState({}, '', '/c/one?temporary-chat=true');
  const staleRequest = controller.refreshContextEstimate({ force: true });
  for (let index = 0; index < 20 && !releaseMigration; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  assert.ok(releaseMigration, 'new-chat migration should be delayed');

  controller.setStateForTest({
    data: {
      ...sidebarPayload,
      activeSessionId: 'chat_beta',
      active: { sessionId: 'chat_beta', session: sidebarPayload.sessions[1] }
    }
  });
  window.history.pushState({}, '', '/c/two?temporary-chat=true');
  await controller.noteFreshProviderConversation({ sessionId: 'chat_beta', baselineTokens: 900 });
  await controller.refreshContextEstimate({ force: true });
  assert.equal(controller.getContextEstimateState().sessionId, 'chat_beta');
  assert.equal(controller.getContextEstimateState().observedTokens, 900);

  releaseMigration();
  await staleRequest;
  const state = controller.getContextEstimateState();
  assert.equal(state.sessionId, 'chat_beta');
  assert.equal(state.observedTokens, 900);
  assert.equal(state.estimate?.updatedAt, 'beta');
  assert.match(panel().textContent, /~900 \/ 1k est\. tokens/);
  assert.doesNotMatch(panel().textContent, /~100 \/ 1k est\. tokens/);
});

test('unknown provider identities and missing anchors never present archive as known provider usage', async () => {
  installSidebarDom();
  let anchorFound = true;
  const chromeApi = createChromeMock(
    {
      LIST_LOCAL_SIDEBAR: sidebarPayload,
      GET_LOCAL_CHAT_CONTEXT_ESTIMATE: () => ({
        ok: true,
        estimate: estimateFixture({
          archivedTokens: 900,
          contextBoundaryMessageId: 'msg_1700000000000_last0000',
          observedTail: { anchorFound, appendedEstimatedTokens: 0 }
        })
      })
    },
    { [meter.SETTINGS_STORAGE_KEY]: settingsFixture(1000) }
  );
  const { controller } = createController(chromeApi);

  await controller.noteFreshProviderConversation({ sessionId: 'chat_alpha', baselineTokens: 200 });
  await renderWithEstimate(controller);
  anchorFound = false;
  await controller.refreshContextEstimate({ force: true });
  assert.equal(controller.getContextEstimateState().observedSource, 'partial');
  assert.equal(controller.getContextEstimateState().observedTokens, 200);
  assert.equal(controller.getContextEstimateState().level, 'none');
  assert.equal(panel().querySelector('[data-local-context-suggestion]'), null);
  assert.match(panel().textContent, /partially observed/i);
  assert.doesNotMatch(panel().textContent, /90% estimated/);
});

test('same-session stale estimate response is rejected and one debounced refresh uses newer metadata', async () => {
  installSidebarDom();
  const pending = [];
  const chromeApi = createChromeMock({
    LIST_LOCAL_SIDEBAR: sidebarPayload,
    GET_LOCAL_CHAT_CONTEXT_ESTIMATE: () =>
      new Promise((resolve) => {
        pending.push(resolve);
      })
  });
  const { controller } = createController(chromeApi, {}, { contextMeterDebounceMs: 20 });
  await controller.refreshLocalSidebarReplacement(true);
  await controller.noteFreshProviderConversation({ sessionId: 'chat_alpha', baselineTokens: 500 });
  await new Promise((resolve) => setTimeout(resolve, 30));
  pending.length = 0;

  const first = controller.refreshContextEstimate({ force: true });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(pending.length, 1);

  controller.setStateForTest({
    data: {
      ...sidebarPayload,
      sessions: sidebarPayload.sessions.map((session) =>
        session.id === 'chat_alpha' ? { ...session, messageCount: 7, updatedAt: '2026-08-16T21:00:00Z' } : session
      )
    }
  });
  pending[0]({ ok: true, estimate: estimateFixture({ archivedTokens: 100, updatedAt: 'old' }) });
  await first;
  assert.notEqual(controller.getContextEstimateState().estimate?.updatedAt, 'old', 'stale result must be rejected');

  const normal = controller.refreshContextEstimate();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(pending.length, 2, 'newer session metadata triggers a replacement estimate');
  pending[1]({ ok: true, estimate: estimateFixture({ archivedTokens: 200, updatedAt: 'new' }) });
  await normal;
  assert.equal(controller.getContextEstimateState().estimate.updatedAt, 'new');
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(pending.length, 2, 'the debounced stale refresh must not duplicate the replacement request');
});

test('context settings broadcast updates an active sidebar without another estimate request', async () => {
  installSidebarDom();
  const chromeApi = createChromeMock(
    {
      LIST_LOCAL_SIDEBAR: sidebarPayload,
      GET_LOCAL_CHAT_CONTEXT_ESTIMATE: {
        ok: true,
        estimate: estimateFixture({ archivedTokens: 1200, workingTokens: 1200 })
      }
    },
    { [meter.SETTINGS_STORAGE_KEY]: settingsFixture(1000) }
  );
  const { controller } = createController(chromeApi);
  await controller.refreshLocalSidebarReplacement(true);
  await controller.noteFreshProviderConversation({ sessionId: 'chat_alpha', baselineTokens: 750 });
  await controller.refreshContextEstimate({ force: true });
  assert.match(panel().textContent, /75% estimated/);
  const estimateRequests = () =>
    chromeApi.calls.filter((call) => call.type === 'GET_LOCAL_CHAT_CONTEXT_ESTIMATE').length;
  const before = estimateRequests();

  chromeApi.emitRuntimeMessage({
    type: 'LOCAL_CHAT_CONTEXT_SETTINGS_CHANGED',
    payload: { settings: settingsFixture(2000) }
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(controller.getContextSettings().providers.chatgpt.window, 2000);
  assert.match(panel().textContent, /37% estimated/);
  assert.equal(estimateRequests(), before, 'settings changes reevaluate locally without a server estimate');
});

test('observed usage metadata never uses provider-origin sessionStorage', async () => {
  installSidebarDom();
  const chromeApi = createChromeMock(
    {
      LIST_LOCAL_SIDEBAR: sidebarPayload,
      GET_LOCAL_CHAT_CONTEXT_ESTIMATE: {
        ok: true,
        estimate: estimateFixture({
          archivedTokens: 900,
          contextBoundaryMessageId: 'msg_1700000000000_last0000',
          observedTail: { anchorFound: true, appendedEstimatedTokens: 25 }
        })
      }
    },
    { [meter.SETTINGS_STORAGE_KEY]: settingsFixture(1000) }
  );
  const { controller } = createController(chromeApi);
  await controller.refreshLocalSidebarReplacement(true);
  await controller.noteFreshProviderConversation({ sessionId: 'chat_alpha', baselineTokens: 200 });
  await controller.refreshContextEstimate({ force: true });
  assert.equal(window.sessionStorage.length, 0, 'provider sessionStorage must stay free of extension metadata');
  const stored = JSON.stringify([...chromeApi.observedStored.entries()]);
  assert.equal(stored.includes('test'), false);
  assert.equal(stored.includes('chatgpt.com'), false);
  assert.equal(stored.includes('/c/'), false);
});

test('compact meter formatter shortens token counts for the summary line', () => {
  assert.equal(meter.formatCompactTokens(91000), '91k');
  assert.equal(meter.formatCompactTokens(100000), '100k');
  assert.equal(meter.formatCompactTokens(750), '750');
  assert.equal(meter.formatCompactTokens(1200), '1.2k');
  assert.equal(meter.formatCompactTokens(1000000), '1M');
  assert.equal(meter.formatCompactTokens(null), '—');
});

test('sidebar meter collapses secondary estimates into keyboard-accessible details', async () => {
  installSidebarDom();
  const chromeApi = createChromeMock(
    {
      LIST_LOCAL_SIDEBAR: sidebarPayload,
      GET_LOCAL_CHAT_CONTEXT_ESTIMATE: {
        ok: true,
        estimate: estimateFixture({ archivedTokens: 91000, workingTokens: 91000, afterTokens: 25000 })
      }
    },
    { [meter.SETTINGS_STORAGE_KEY]: settingsFixture(100000) }
  );
  const { controller } = createController(chromeApi);
  await controller.refreshLocalSidebarReplacement(true);
  await controller.noteFreshProviderConversation({ sessionId: 'chat_alpha', baselineTokens: 91000 });
  await controller.refreshContextEstimate({ force: true });

  const details = () => panel().querySelector('#local-chat-context-details');
  const toggle = () => panel().querySelector('[data-local-sidebar-context-details]');
  assert.equal(details().hidden, true, 'secondary estimates start collapsed');
  assert.equal(toggle().getAttribute('aria-expanded'), 'false');
  assert.equal(toggle().getAttribute('aria-controls'), 'local-chat-context-details');
  assert.equal(toggle().textContent, 'Details');
  assert.match(panel().querySelector('.local-chat-context-usage').textContent, /91k \/ 100k/);

  toggle().focus();
  toggle().click();
  assert.equal(details().hidden, false);
  assert.equal(toggle().getAttribute('aria-expanded'), 'true');
  assert.equal(toggle().textContent, 'Hide details');
  assert.equal(document.activeElement, toggle(), 'details toggle keeps focus after rerender');
  assert.match(details().textContent, /Archived chat ~91,000 est\./);
  assert.match(details().textContent, /Compaction estimate: ~91,000 → ~25,000 est\. tokens/);
  assert.match(details().textContent, /saves ~66,000 est\., 73% reduction/);
  assert.match(details().textContent, /retains 2 messages/);
  assert.match(details().textContent, /Reply reserve: 15% \(~15,000 est\. tokens\)/);
  assert.match(details().textContent, /Observed from a verified provider baseline/);

  toggle().click();
  assert.equal(details().hidden, true);
  assert.equal(toggle().getAttribute('aria-expanded'), 'false');
  assert.equal(document.activeElement, toggle());
});

test('extension bootstrap wires the meter module, fresh-chat reset and settings exclusion safely', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../browser-extension/manifest.json'), 'utf8'));
  const scripts = manifest.content_scripts[0].js;
  assert.ok(scripts.indexOf('content-context-meter.js') >= 0);
  assert.ok(scripts.indexOf('content-context-meter.js') < scripts.indexOf('content-sidebar.js'));

  const content = fs.readFileSync(path.resolve(__dirname, '../browser-extension/content.js'), 'utf8');
  const sidebar = fs.readFileSync(path.resolve(__dirname, '../browser-extension/content-sidebar.js'), 'utf8');
  const freshChat = fs.readFileSync(path.resolve(__dirname, '../browser-extension/content-fresh-chat.js'), 'utf8');
  const css = fs.readFileSync(path.resolve(__dirname, '../browser-extension/content.css'), 'utf8');
  assert.match(content, /onFreshChatReady:/);
  assert.match(content, /noteFreshProviderConversation/);
  assert.match(content, /hasProviderTurns/);
  assert.match(content, /noteProviderSubmission/);
  assert.match(sidebar, /noteProviderSubmission/);
  assert.match(freshChat, /onFreshChatReady\(\{ session: result\.session/);
  assert.match(sidebar, /GET_LOCAL_CHAT_CONTEXT_ESTIMATE/);
  assert.match(sidebar, /openContextSettingsDialog/);
  assert.match(sidebar, /data-local-sidebar-context-suggestion-dismiss/);
  assert.match(css, /\.local-chat-context-meter/);
  assert.match(css, /\.local-chat-context-barlevel\.warn/);
  assert.match(css, /prefers-reduced-motion: reduce/);
  assert.match(css, /color-mix\(in srgb, currentColor/);
});

test('a sidebar refresh sees another window’s pin edit while the compacted child stays active', async () => {
  installSidebarDom();
  let pinRevision = 1;
  const chromeApi = createChromeMock({
    LIST_LOCAL_SIDEBAR: () => ({
      ...sidebarPayload,
      sessions: sidebarPayload.sessions.map((session) =>
        session.id === 'chat_alpha' ? { ...session, kind: 'compacted', pinRevision } : session
      )
    }),
    GET_LOCAL_CHAT_CONTEXT_ESTIMATE: () => ({
      ok: true,
      estimate: estimateFixture({ archivedTokens: 500, workingTokens: pinRevision === 1 ? 164 : 2174 })
    })
  });
  const { controller } = createController(chromeApi);
  await controller.refreshLocalSidebarReplacement(true);
  await controller.refreshContextEstimate();
  const count = () => chromeApi.calls.filter(({ type }) => type === 'GET_LOCAL_CHAT_CONTEXT_ESTIMATE').length;
  const before = count();
  assert.equal(controller.getContextEstimateState().estimate.workingContext.estimatedTokens, 164);
  pinRevision++;
  await controller.refreshLocalSidebarReplacement(true);
  await controller.refreshContextEstimate();
  assert.equal(count(), before + 1);
  assert.equal(controller.getContextEstimateState().estimate.workingContext.estimatedTokens, 2174);
  await controller.refreshContextEstimate();
  assert.equal(count(), before + 1);
});

for (const change of ['provider', 'model', 'reply reserve']) {
  test(`pinned insertion rechecks the ${change} changed while validation is pending`, async () => {
    installSidebarDom();
    document.querySelector('main').innerHTML = '<form><textarea id="prompt-textarea"></textarea></form>';
    const { createComposerController } = require('../browser-extension/content-composer');
    let model = '';
    const initial = settingsFixture(change === 'reply reserve' ? 1000 : 2000, {
      models: { small: 1000 },
      providers: { claude: { window: 1000, models: {}, activeModel: '' } }
    });
    const chromeApi = createChromeMock({}, { [meter.SETTINGS_STORAGE_KEY]: initial });
    const { controller, setProvider } = createController(chromeApi, { getProviderModel: () => model });
    const composer = createComposerController(
      {
        isVisibleElement: () => true,
        getContinuationBudget: controller.getContinuationBudget
      },
      { composerClearSettleMs: 0 }
    );
    const input = document.querySelector('textarea');
    const pending = Promise.withResolvers();
    const validating = Promise.withResolvers();
    const transfer = composer.replaceComposerWithText('🧪'.repeat(change === 'reply reserve' ? 825 : 900), {
      input,
      hasPins: true,
      validate() {
        validating.resolve();
        return pending.promise;
      }
    });
    const rejected = assert.rejects(transfer, /configured provider budget after reply reserve/);
    await validating.promise;
    if (change === 'provider') setProvider({ name: 'Claude', key: 'claude' });
    if (change === 'model') model = 'small';
    if (change === 'reply reserve') {
      chromeApi.emitRuntimeMessage({
        type: 'LOCAL_CHAT_CONTEXT_SETTINGS_CHANGED',
        payload: { settings: settingsFixture(1000, { thresholds: { warnPercent: 80, reservePercent: 20 } }) }
      });
    }
    pending.resolve();
    await rejected;
    assert.equal(input.value, '');
  });
}
