const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const autosave = require('../browser-extension/content-autosave');
const composer = require('../browser-extension/content-composer');
const runtime = require('../browser-extension/content-runtime');
const contentDom = require('../browser-extension/content-dom');

function installRuntimeDom(bodyHtml = '', url = 'https://chatgpt.com/c/test?temporary-chat=true') {
  const dom = new JSDOM(`<!doctype html><html><body>${bodyHtml}</body></html>`, {
    url,
    pretendToBeVisual: true
  });

  const { window } = dom;
  global.window = window;
  global.document = window.document;
  global.Node = window.Node;
  global.Element = window.Element;
  global.HTMLElement = window.HTMLElement;
  global.navigator = window.navigator;
  global.location = window.location;
  global.Event = window.Event;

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
    if (this.id === 'composer-form') {
      return { x: 10, y: 640, top: 640, left: 10, right: 510, bottom: 720, width: 500, height: 80 };
    }
    if (this.tagName === 'MAIN') {
      return { x: 0, y: 600, top: 600, left: 0, right: 700, bottom: 760, width: 700, height: 160 };
    }
    return { x: 10, y: 10, top: 10, left: 10, right: 160, bottom: 42, width: 150, height: 32 };
  };

  return dom;
}

function createChromeMock(responses = {}) {
  const calls = [];
  const storage = {};
  return {
    calls,
    runtime: {
      async sendMessage(message) {
        calls.push(message);
        const handler = responses[message.type];
        if (typeof handler === 'function') return handler(message, calls);
        return handler || { ok: true };
      }
    },
    storage: {
      local: {
        async get(defaults) {
          return { ...defaults, ...storage };
        },
        async set(values) {
          calls.push({ type: 'storage.set', values });
          Object.assign(storage, values);
        }
      },
      onChanged: {
        addListener() {}
      }
    }
  };
}

function visible(element) {
  const rect = element?.getBoundingClientRect?.();
  return Boolean(rect && rect.width > 0 && rect.height > 0);
}

function createController(overrides = {}, options = {}) {
  const toasts = [];
  const sidebarCalls = [];
  const autosaveCalls = [];
  const chromeApi = overrides.chromeApi || createChromeMock();
  const sidebarController = {
    invalidateLocalSidebarCache: () => sidebarCalls.push('invalidate'),
    removeLocalSidebarReplacement: () => sidebarCalls.push('remove'),
    scheduleLocalSidebarRefresh: (force = false) => sidebarCalls.push(`refresh:${force}`),
    shouldShowLocalSidebarReplacement: () => false,
    loadLocalSidebarPreference: async () => sidebarCalls.push('load-pref'),
    consumePendingLocalSidebarLoad: () => sidebarCalls.push('consume-pending'),
    currentLocalChatTarget: () => ({ sessionId: 'chat_alpha' }),
    ...overrides.sidebarController
  };
  const autosaveController = {
    clearTransientState: (...args) => autosaveCalls.push(['clear', ...args]),
    isAssistantMessageReadyForButton: () => true,
    scheduleOutgoingDomSaveIfNeeded: () => autosaveCalls.push(['schedule-outgoing']),
    scheduleAssistantAutoSave: (...args) => autosaveCalls.push(['schedule-assistant', ...args]),
    saveContainer: (...args) => autosaveCalls.push(['save-container', ...args]),
    installOutgoingPromptAutoSave: () => autosaveCalls.push(['install-outgoing']),
    ...overrides.autosaveController
  };

  const controller = runtime.createRuntimeController(
    {
      markers: contentDom.markers,
      currentProviderAdapter: contentDom.currentProviderAdapter,
      normalizeText: contentDom.normalizeText,
      providerInfo: () => ({ name: 'ChatGPT', key: 'chatgpt' }),
      isVisibleElement: visible,
      findMessageContainer: contentDom.findMessageContainer,
      inferSender: contentDom.inferSender,
      isCopyButton: contentDom.isCopyButton,
      isNestedContentCopyButton: contentDom.isNestedContentCopyButton,
      buttonLabel: (button) =>
        [button?.getAttribute?.('aria-label'), button?.textContent].filter(Boolean).join(' ').toLowerCase(),
      findComposerContainer: () => document.querySelector('#composer-form'),
      composerInputs: (composer) =>
        Array.from(composer?.querySelectorAll?.('textarea, [contenteditable="true"]') || []),
      showToast: (message, isError = false) => toasts.push({ message, isError }),
      removeLoadPastButtons: () =>
        document.querySelectorAll(`[${contentDom.markers.LOAD_PAST_MARKER}]`).forEach((button) => button.remove()),
      injectLoadPastButton: () => {},
      getSidebarController: () => sidebarController,
      getAutosaveController: () => autosaveController,
      chromeApi,
      requestAnimationFrame: (callback) => {
        callback();
        return 0;
      },
      ...overrides.deps
    },
    {
      localChatAppHealthCheckMinMs: 0,
      localChatAppHealthCheckOfflineMs: 10_000,
      localChatAppHealthCheckOnlineMs: 10_000,
      periodicInjectMs: 10_000,
      ...options
    }
  );

  return { controller, chromeApi, toasts, sidebarCalls, autosaveCalls };
}

test.afterEach(() => {
  delete global.window;
  delete global.document;
  delete global.Node;
  delete global.Element;
  delete global.HTMLElement;
  delete global.navigator;
  delete global.location;
  delete global.Event;
});

test('content runtime injects the auto-save toggle and persists toggle changes', async () => {
  installRuntimeDom(`
    <main>
      <form id="composer-form">
        <textarea aria-label="Message ChatGPT"></textarea>
      </form>
    </main>
  `);
  const { controller, chromeApi, toasts, autosaveCalls } = createController();
  controller.setStateForTest({
    localChatAppAvailable: true,
    localChatAppAvailabilityLoaded: true,
    localChatAutoSendEnabled: true,
    autoSendPreferenceLoaded: true
  });

  controller.injectAutoSendToggle();

  const mount = document.querySelector(`[${contentDom.markers.AUTO_SEND_TOGGLE_MOUNT_MARKER}]`);
  const toggle = document.querySelector(`[${contentDom.markers.AUTO_SEND_TOGGLE_MARKER}]`);
  const checkbox = toggle.querySelector('input[type="checkbox"]');
  assert.equal(mount.parentElement, document.documentElement);
  assert.equal(document.querySelector('[data-local-chat-auto-send-layout]'), null);
  assert.equal(checkbox.checked, true);
  assert.equal(toggle.querySelector('.local-chat-auto-send-status').textContent, 'On');

  checkbox.checked = false;
  checkbox.dispatchEvent(new Event('change', { bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.ok(
    chromeApi.calls.some((call) => call.type === 'storage.set' && call.values.localChatAutoSendEnabled === false)
  );
  assert.ok(toasts.some((toast) => /paused/i.test(toast.message)));
  assert.ok(autosaveCalls.some((call) => call[0] === 'clear'));
});

test('ChatGPT only shows Local and Load past beside a visible chat composer across Settings navigation', () => {
  installRuntimeDom(`
    <main><form data-chatgpt-composer>
      <div id="prompt-textarea" contenteditable="true"></div><button>Send</button>
    </form></main>
    <aside><form><input type="text" placeholder="Search"><button>Search</button></form></aside>
  `);
  const chat = composer.createComposerController({
    markers: contentDom.markers,
    providerInfo: contentDom.providerInfo,
    isVisibleElement: visible
  });
  const { controller } = createController({
    deps: {
      findComposerContainer: () => chat.findComposerContainer({ visibleOnly: true }),
      injectLoadPastButton: chat.injectLoadPastButton
    }
  });
  controller.setStateForTest({ localChatAppAvailable: true, localChatAppAvailabilityLoaded: true });
  const prompt = document.querySelector('#prompt-textarea');
  const toggle = () => document.querySelector(`[${contentDom.markers.AUTO_SEND_TOGGLE_MOUNT_MARKER}]`);
  const load = () => document.querySelector(`[${contentDom.markers.LOAD_PAST_MARKER}]`);
  controller.injectButtons();
  assert.equal(toggle().__localChatComposer, prompt.closest('form'));
  assert.ok(load());
  assert.equal(document.querySelector('aside [data-local-chat-auto-send-layout]'), null);

  prompt.closest('main').setAttribute('inert', '');
  document.querySelector('aside input').focus();
  controller.injectButtons();
  assert.equal(toggle(), null);
  assert.equal(load(), null);

  prompt.closest('main').removeAttribute('inert');
  const bounds = prompt.getBoundingClientRect;
  prompt.getBoundingClientRect = () => ({ ...bounds.call(prompt), top: -90, bottom: -10 });
  controller.injectButtons();
  assert.equal(toggle(), null);
  prompt.getBoundingClientRect = bounds;
  controller.injectButtons();
  assert.ok(toggle());
  assert.ok(load());

  window.history.pushState({}, '', '/#settings/Account');
  controller.injectButtons();
  assert.equal(toggle(), null);
  assert.equal(load(), null);
  prompt.closest('main').remove();
  window.history.pushState({}, '', '/');
  controller.injectButtons();
  assert.equal(toggle(), null);
  assert.equal(load(), null);
});

test('content runtime keeps the ChatGPT Local toggle outside the native composer surface', () => {
  installRuntimeDom(`
    <main>
      <form id="composer-form">
        <div class="relative">
          <div data-composer-surface="true">
            <div data-composer-body>
              <textarea aria-label="Message ChatGPT"></textarea>
              <button type="button">Send</button>
            </div>
          </div>
        </div>
      </form>
    </main>
  `);

  const surface = document.querySelector('[data-composer-surface="true"]');
  surface.getBoundingClientRect = () => ({
    x: 100,
    y: 640,
    top: 640,
    left: 100,
    right: 600,
    bottom: 720,
    width: 500,
    height: 80
  });

  const { controller } = createController({
    deps: {
      findComposerContainer: () => document.querySelector('[data-composer-body]')
    }
  });
  controller.setStateForTest({
    localChatAppAvailable: true,
    localChatAppAvailabilityLoaded: true,
    localChatAutoSendEnabled: true,
    autoSendPreferenceLoaded: true
  });

  controller.injectAutoSendToggle();

  const mount = document.querySelector(`[${contentDom.markers.AUTO_SEND_TOGGLE_MOUNT_MARKER}]`);
  assert.equal(mount.parentElement, document.documentElement);
  assert.equal(mount.classList.contains('is-floating'), true);
  assert.equal(surface.hasAttribute('data-local-chat-auto-send-layout'), false);
  assert.equal(document.querySelector('[data-composer-body]').contains(mount), false);
  assert.equal(surface.contains(mount), false);
  assert.equal(mount.style.left, '608px');
});

test('content runtime hides local UI when the local app becomes unavailable', () => {
  installRuntimeDom(`
    <main>
      <button ${contentDom.markers.EXT_MARKER}="true">Save local</button>
      <button ${contentDom.markers.LOAD_PAST_MARKER}="true">Load past</button>
      <label ${contentDom.markers.AUTO_SEND_TOGGLE_MARKER}="true"><input type="checkbox"></label>
      <div ${contentDom.markers.AUTO_SEND_TOGGLE_MOUNT_MARKER}="true"></div>
    </main>
  `);
  const { controller, sidebarCalls, autosaveCalls } = createController();
  controller.setStateForTest({ localChatAppAvailable: true, localChatAppAvailabilityLoaded: true });

  controller.setLocalChatAppAvailability(false, 'Connection refused');

  assert.equal(document.querySelector(`[${contentDom.markers.EXT_MARKER}]`), null);
  assert.equal(document.querySelector(`[${contentDom.markers.LOAD_PAST_MARKER}]`), null);
  assert.equal(document.querySelector(`[${contentDom.markers.AUTO_SEND_TOGGLE_MARKER}]`), null);
  assert.ok(sidebarCalls.includes('remove'));
  assert.ok(autosaveCalls.some((call) => call[0] === 'clear'));
  controller.resetForTest();
});

test('content runtime injects Save local buttons and delegates clicks to autosave', () => {
  installRuntimeDom(`
    <main>
      <article data-message-author-role="user">
        <div data-testid="message-content">Hello from the user</div>
        <button aria-label="Copy message">Copy</button>
      </article>
    </main>
  `);
  const { controller, autosaveCalls } = createController();
  controller.setStateForTest({
    localChatAppAvailable: true,
    localChatAppAvailabilityLoaded: true,
    localChatAutoSendEnabled: false,
    autoSendPreferenceLoaded: true
  });

  controller.injectButtons();

  const saveButton = document.querySelector(`[${contentDom.markers.EXT_MARKER}]`);
  assert.ok(saveButton, 'expected Save local button to be injected');
  assert.equal(saveButton.textContent, 'Save local');
  assert.equal(controller.saveButtonForCopyButton(document.querySelector('[aria-label="Copy message"]')), saveButton);

  saveButton.click();
  assert.ok(autosaveCalls.some((call) => call[0] === 'save-container'));
});

test('content runtime places Gemini Save local beside the copy component instead of inside its icon control', () => {
  installRuntimeDom(
    `
    <main>
      <article>
        <div data-testid="message-content">Gemini response</div>
        <div class="actions-container-v2">
          <div class="buttons-container-v2">
            <copy-button>
              <gem-icon-button>
                <button type="button" aria-label="Copy">Copy</button>
              </gem-icon-button>
            </copy-button>
            <div class="menu-button-wrapper"><button aria-label="Show more options">More</button></div>
          </div>
        </div>
      </article>
    </main>
  `,
    'https://gemini.google.com/app/test'
  );

  const { controller } = createController({
    deps: {
      providerInfo: () => ({ name: 'Gemini', key: 'gemini' }),
      findMessageContainer: (node) => node?.closest?.('article') || null,
      inferSender: () => 'bot',
      isCopyButton: (button) => button?.matches?.('button[aria-label="Copy"]') || false,
      isNestedContentCopyButton: () => false
    }
  });
  controller.setStateForTest({
    localChatAppAvailable: true,
    localChatAppAvailabilityLoaded: true,
    localChatAutoSendEnabled: false,
    autoSendPreferenceLoaded: true
  });

  controller.injectButtons();
  controller.injectButtons();

  const copyButton = document.querySelector('copy-button button[aria-label="Copy"]');
  const copyHost = document.querySelector('copy-button');
  const saveButtons = Array.from(document.querySelectorAll(`[${contentDom.markers.EXT_MARKER}]`));
  assert.equal(saveButtons.length, 1);

  const saveButton = saveButtons[0];
  assert.equal(saveButton.dataset.localChatProvider, 'gemini');
  assert.equal(saveButton.parentElement, copyHost.parentElement);
  assert.equal(saveButton.previousElementSibling, copyHost);
  assert.equal(copyHost.contains(saveButton), false);
  assert.equal(document.querySelector('gem-icon-button').contains(saveButton), false);
  assert.equal(controller.saveButtonForCopyButton(copyButton), saveButton);
});

test('ChatGPT waits through thinking and resumed text with Copy visible, then saves once', async () => {
  installRuntimeDom(`
    <main data-content-search-turn-key="turn-1">
      <article data-content-search-unit-key="turn-1:assistant">
        <div data-markdown-text-style="assistant-message">First part of the answer.</div>
        <div role="group" aria-label="Response actions">
          <button data-testid="copy-turn-action-button" aria-label="Copy response">Copy</button>
        </div>
      </article>
      <span class="result-thinking"></span>
    </main>
    <button data-testid="stop-button" disabled aria-label="Stop"></button>
  `);
  const answer = document.querySelector('article');
  const body = answer.firstElementChild;
  const saved = [];
  const completion = autosave.createAutosaveController(
    {
      providerInfo: contentDom.providerInfo,
      assistantContentSignature: contentDom.assistantContentSignature,
      hasStreamingMarker: contentDom.hasStreamingMarker,
      isVisibleElement: visible,
      isDisabledControl: (button) => button.disabled,
      extractMessageText: () => body.textContent,
      sendLocalChatMessage: async ({ text }) => {
        saved.push(text);
        return {};
      },
      sleep: async () => {}
    },
    { autoAssistantSaveDelayMs: 0 }
  );
  const { controller } = createController({
    deps: {
      isProviderActionBarControl: contentDom.isProviderActionBarControl,
      providerActionBarForControl: contentDom.providerActionBarForControl,
      providerActionBarSaveTargets: contentDom.providerActionBarSaveTargets
    },
    autosaveController: completion
  });
  controller.setStateForTest({
    localChatAppAvailable: true,
    localChatAppAvailabilityLoaded: true,
    localChatAutoSendEnabled: true,
    autoSendPreferenceLoaded: true
  });
  completion.armAssistantAutoSave('Explain this in detail');
  const saveButton = () => document.querySelector(`[${contentDom.markers.EXT_MARKER}]`);
  const stop = document.querySelector('[data-testid="stop-button"]');
  completion.markAssistantContainerReadyForTest(answer);
  controller.injectButtons();
  assert.equal(saveButton(), null, 'Stop remains active even during a pause');
  stop.remove();
  completion.markAssistantContainerReadyForTest(answer);
  controller.injectButtons();
  assert.equal(saveButton(), null, 'a sibling thinking indicator blocks completion');
  document.querySelector('.result-thinking').remove();
  const turn = answer.parentElement;
  turn.setAttribute('data-is-streaming', 'true');
  completion.markAssistantContainerReadyForTest(answer);
  controller.injectButtons();
  assert.equal(saveButton(), null, 'the outer turn can also report streaming');
  turn.removeAttribute('data-is-streaming');
  controller.injectButtons();
  assert.equal(saveButton(), null, 'the pause does not count towards stability');
  completion.markAssistantContainerReadyForTest(answer);
  controller.injectButtons();
  assert.ok(saveButton());
  body.append(' The answer continues.');
  controller.injectButtons();
  assert.equal(saveButton(), null, 'resuming generation retracts the pending control');
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(saved, []);
  completion.markAssistantContainerReadyForTest(answer);
  controller.injectButtons();
  controller.injectButtons();
  assert.ok(saveButton());
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(saved, ['First part of the answer. The answer continues.']);
});

test('content runtime keeps provider completion toolbars visible and forwards completion to autosave', () => {
  installRuntimeDom(
    `
    <main>
      <div data-perf-row="assistant">
        <div role="article" aria-label="Message 2 of 2">
          <div class="standard-markdown">Completed Claude response</div>
          <div data-cds="MessageActions" role="toolbar" aria-label="Message actions">
            <button aria-label="Copy">Copy</button>
          </div>
        </div>
      </div>
    </main>
  `,
    'https://claude.ai/chat/test'
  );

  const assistantScheduleCalls = [];
  const { controller } = createController({
    deps: {
      providerInfo: () => ({ name: 'Claude', key: 'claude' }),
      findMessageContainer: contentDom.findMessageContainer,
      inferSender: contentDom.inferSender,
      isCopyButton: contentDom.isCopyButton,
      isNestedContentCopyButton: contentDom.isNestedContentCopyButton,
      isProviderActionBarControl: contentDom.isProviderActionBarControl,
      providerActionBarForControl: contentDom.providerActionBarForControl,
      providerActionBarSaveTargets: contentDom.providerActionBarSaveTargets
    },
    autosaveController: {
      scheduleAssistantAutoSave(...args) {
        assistantScheduleCalls.push(args);
      }
    }
  });
  controller.setStateForTest({
    localChatAppAvailable: true,
    localChatAppAvailabilityLoaded: true,
    localChatAutoSendEnabled: true,
    autoSendPreferenceLoaded: true
  });

  controller.injectButtons();

  const actionBar = document.querySelector('[data-cds="MessageActions"]');
  const saveButton = document.querySelector(`[${contentDom.markers.EXT_MARKER}]`);
  assert.ok(saveButton);
  assert.equal(actionBar.getAttribute(contentDom.markers.ACTION_BAR_VISIBLE_MARKER), 'true');
  assert.equal(assistantScheduleCalls.length, 1);
  assert.deepEqual(assistantScheduleCalls[0][3], {
    assumeNewest: true,
    providerCompletionSignal: true
  });
});

test('content runtime health checks update availability and invalidate sidebar after saves', async () => {
  installRuntimeDom('<main></main>');
  const chromeApi = createChromeMock({
    CHECK_LOCAL_CHAT_APP: { ok: true },
    SAVE_LOCAL_CHAT_MESSAGE: { ok: true, message: { id: 'msg_1' } }
  });
  const { controller, sidebarCalls } = createController({ chromeApi });

  assert.equal(await controller.checkLocalChatAppAvailability(true), true);
  assert.equal(controller.getStateForTest().localChatAppAvailable, true);

  await controller.sendLocalChatMessage({ text: 'Saved manually', sender: 'me' });

  assert.ok(chromeApi.calls.some((call) => call.type === 'CHECK_LOCAL_CHAT_APP'));
  assert.ok(chromeApi.calls.some((call) => call.type === 'SAVE_LOCAL_CHAT_MESSAGE'));
  assert.ok(sidebarCalls.includes('invalidate'));
  controller.resetForTest();
});

test('content runtime throttles host mutations and ignores extension-owned DOM changes', () => {
  installRuntimeDom('<main><div id="host-root"></div></main>');
  const timers = [];
  const { controller, autosaveCalls } = createController({
    deps: {
      setTimeout(callback, delay) {
        timers.push({ callback, delay });
        return timers.length;
      },
      clearTimeout() {}
    }
  });
  controller.setStateForTest({
    localChatAppAvailable: true,
    localChatAppAvailabilityLoaded: true,
    localChatAutoSendEnabled: false,
    autoSendPreferenceLoaded: true
  });

  const extensionButton = document.createElement('button');
  extensionButton.setAttribute(contentDom.markers.EXT_MARKER, 'true');
  assert.equal(
    controller.mutationNeedsInjection({ type: 'childList', addedNodes: [extensionButton], removedNodes: [] }),
    false
  );

  const extensionPanel = document.createElement('div');
  extensionPanel.setAttribute(contentDom.markers.LOCAL_SIDEBAR_MARKER, 'true');
  assert.equal(
    controller.mutationNeedsInjection({
      type: 'childList',
      target: extensionPanel,
      addedNodes: [],
      removedNodes: [document.createTextNode('old status')]
    }),
    false,
    'text replacement inside extension UI should not schedule another scan'
  );

  const irrelevantNode = document.createElement('div');
  assert.equal(
    controller.mutationNeedsInjection({ type: 'childList', addedNodes: [irrelevantNode], removedNodes: [] }),
    false,
    'unrelated page mutations should not trigger a whole-page scan'
  );

  const hostNode = document.createElement('button');
  const mutation = { type: 'childList', addedNodes: [hostNode], removedNodes: [] };
  assert.equal(controller.mutationNeedsInjection(mutation), true);

  controller.handleMutations([mutation]);
  controller.handleMutations([mutation]);
  controller.handleMutations([mutation]);

  assert.equal(timers.length, 1, 'repeated streaming mutations should share one scheduled scan');
  assert.equal(timers[0].delay, runtime.DEFAULTS.mutationInjectDelayMs);

  timers[0].callback();
  assert.equal(
    autosaveCalls.filter((call) => call[0] === 'schedule-outgoing').length,
    1,
    'the throttled scan should run once'
  );
});

test('content runtime only performs completion checks for the newest assistant turn', () => {
  installRuntimeDom(`
    <main>
      <article data-testid="conversation-turn-1">
        <div data-message-author-role="assistant"><div class="markdown">First completed response</div></div>
        <button aria-label="Copy message">Copy</button>
      </article>
      <article data-testid="conversation-turn-2">
        <div data-message-author-role="assistant"><div class="markdown">Second completed response</div></div>
        <button aria-label="Copy message">Copy</button>
      </article>
      <article data-testid="conversation-turn-3">
        <div data-message-author-role="assistant"><div class="markdown">Newest response</div></div>
        <button aria-label="Copy message">Copy</button>
      </article>
    </main>
  `);

  const readinessCalls = [];
  const assistantScheduleCalls = [];
  const { controller, sidebarCalls } = createController({
    autosaveController: {
      isAssistantMessageReadyForButton(container, options) {
        readinessCalls.push({ container, options });
        return true;
      },
      scheduleAssistantAutoSave(...args) {
        assistantScheduleCalls.push(args);
      }
    }
  });
  controller.setStateForTest({
    localChatAppAvailable: true,
    localChatAppAvailabilityLoaded: true,
    localChatAutoSendEnabled: true,
    autoSendPreferenceLoaded: true
  });

  controller.injectButtons();
  controller.injectButtons();

  const newestTurn = document.querySelector('[data-testid="conversation-turn-3"]');
  assert.equal(document.querySelectorAll(`[${contentDom.markers.EXT_MARKER}]`).length, 3);
  assert.deepEqual(
    readinessCalls.map((call) => call.container),
    [newestTurn, newestTurn]
  );
  assert.equal(readinessCalls[0].container, newestTurn);
  assert.deepEqual(readinessCalls[0].options, { assumeNewest: true });
  assert.ok(assistantScheduleCalls.every((call) => call[0] === newestTurn));
  assert.ok(assistantScheduleCalls.every((call) => call[3]?.assumeNewest === true));
  assert.equal(
    sidebarCalls.filter((call) => call === 'refresh:false').length,
    1,
    'expensive sidebar discovery should be rate-limited across rapid scans'
  );
});

test('content runtime does not autosave an older assistant while a newer user turn is awaiting a response', () => {
  installRuntimeDom(`
    <main>
      <article data-testid="conversation-turn-1">
        <div data-message-author-role="assistant"><div class="markdown">Previous assistant response</div></div>
        <button aria-label="Copy message">Copy</button>
      </article>
      <article data-testid="conversation-turn-2">
        <div data-message-author-role="user">Newest user prompt</div>
        <button aria-label="Copy message">Copy</button>
      </article>
    </main>
  `);

  const assistantScheduleCalls = [];
  const { controller } = createController({
    autosaveController: {
      isAssistantMessageReadyForButton: () => true,
      scheduleAssistantAutoSave(...args) {
        assistantScheduleCalls.push(args);
      }
    }
  });
  controller.setStateForTest({
    localChatAppAvailable: true,
    localChatAppAvailabilityLoaded: true,
    localChatAutoSendEnabled: true,
    autoSendPreferenceLoaded: true
  });

  const targets = controller.collectMessageSaveTargets();
  const assistantTarget = targets.find((target) => target.sender === 'bot');
  assert.ok(assistantTarget);
  assert.equal(assistantTarget.isNewestAssistant, true);
  assert.equal(assistantTarget.hasNewerUserTurn, true);

  controller.injectButtons();

  assert.equal(assistantScheduleCalls.length, 0);
  assert.equal(document.querySelectorAll(`[${contentDom.markers.EXT_MARKER}]`).length, 2);
});

test('content runtime keeps the Local toggle floating with the current ChatGPT data-composer-body layout', () => {
  installRuntimeDom(`
    <main>
      <form id="composer-form" data-chatgpt-composer>
        <div data-composer-layout="multiline">
          <div class="ComposerModeSurface-current">
            <div id="current-composer-body" data-composer-body data-composer-layout="single-line">
              <div id="current-composer-footer" data-composer-footer-responsive data-composer-layout="single-line">
                <div contenteditable="true" aria-label="Ask ChatGPT"></div>
                <button type="submit" aria-label="Send">Send</button>
              </div>
            </div>
          </div>
        </div>
      </form>
    </main>
  `);

  const body = document.querySelector('#current-composer-body');
  body.getBoundingClientRect = () => ({
    x: 100,
    y: 640,
    top: 640,
    left: 100,
    right: 600,
    bottom: 720,
    width: 500,
    height: 80
  });

  const { controller } = createController({
    deps: {
      findComposerContainer: () => document.querySelector('#current-composer-footer')
    }
  });
  controller.setStateForTest({
    localChatAppAvailable: true,
    localChatAppAvailabilityLoaded: true,
    localChatAutoSendEnabled: true,
    autoSendPreferenceLoaded: true
  });

  controller.injectAutoSendToggle();
  controller.injectAutoSendToggle();

  const mounts = document.querySelectorAll(`[${contentDom.markers.AUTO_SEND_TOGGLE_MOUNT_MARKER}]`);
  const mount = mounts[0];
  assert.equal(mounts.length, 1);
  assert.equal(mount.parentElement, document.documentElement);
  assert.equal(mount.classList.contains('is-floating'), true);
  assert.equal(body.hasAttribute('data-local-chat-auto-send-layout'), false);
  assert.equal(
    document.querySelector('#current-composer-footer').hasAttribute('data-local-chat-auto-send-composer'),
    false
  );
  assert.equal(body.contains(mount), false);
  assert.equal(mount.style.left, '608px');
});
