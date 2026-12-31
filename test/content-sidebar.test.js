const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { createComposerController } = require('../browser-extension/content-composer');
const sidebar = require('../browser-extension/content-sidebar');
const contentDom = require('../browser-extension/content-dom');

function installSidebarDom() {
  const dom = new JSDOM(
    `<!doctype html><html><body>
    <nav id="provider-sidebar" aria-label="Chat history">
      <button id="new-chat">New chat</button>
      <section id="native-history" class="chat-list">
        <h2>Chats</h2>
        <button>Native chat one</button>
        <button>Native chat two</button>
      </section>
    </nav>
    <main><textarea id="composer"></textarea></main>
  </body></html>`,
    {
      url: 'https://chatgpt.com/c/test?temporary-chat=true',
      pretendToBeVisual: true
    }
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

function createChromeMock(responses) {
  const calls = [];
  const storage = {};
  return {
    calls,
    runtime: {
      async sendMessage(message) {
        calls.push(message);
        const handler = responses[message.type];
        if (typeof handler === 'function') return handler(message, calls);
        if (handler) return handler;
        return { ok: true };
      }
    },
    storage: {
      local: {
        async get(defaults) {
          return { ...defaults, ...storage };
        },
        async set(values) {
          Object.assign(storage, values);
        }
      }
    }
  };
}

function createController(chromeApi, overrides = {}) {
  const toasts = [];
  const pasted = [];
  const loadPastUpdates = [];
  const availability = [];
  const composer = createComposerController({
    chromeApi,
    getSidebarData: () => controller.getData(),
    setActiveSessionFromExport: (...args) => controller.setActiveSessionFromExport(...args),
    sleep: async () => {}
  });
  const input = document.querySelector('#composer');
  input.addEventListener('input', () => pasted.push(input.value));
  const controller = sidebar.createSidebarController(
    {
      markers: contentDom.markers,
      providerInfo: () => ({ name: 'ChatGPT', key: 'chatgpt' }),
      normalizeText: contentDom.normalizeText,
      isVisibleElement: (element) => {
        const rect = element?.getBoundingClientRect?.();
        return Boolean(rect && rect.width > 0 && rect.height > 0);
      },
      escapeHtml(value) {
        return String(value ?? '').replace(
          /[&<>"']/g,
          (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]
        );
      },
      formatLocalDate: () => 'Jul 9',
      isAutoSendEnabled: () => true,
      shouldExposeLocalChatUi: () => true,
      ensureTemporaryChatUrlForLocalMode: () => false,
      isLocalChatAppConnectionError: (message) => /failed|network/i.test(String(message || '')),
      setLocalChatAppAvailability: (available, error) => availability.push({ available, error }),
      replaceComposerWithText: composer.replaceComposerWithText,
      loadContinuation: composer.loadContinuation,
      updateLoadPastControls: (options) => loadPastUpdates.push(options || {}),
      showToast: (message, isError = false) => toasts.push({ message, isError }),
      chromeApi,
      ...overrides
    },
    { localSidebarRefreshMs: 50 }
  );

  return { controller, toasts, pasted, loadPastUpdates, availability };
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

const sidebarPayload = {
  ok: true,
  folders: [
    { id: 'folder_work', name: 'Work' },
    { id: 'folder_personal', name: 'Personal' }
  ],
  sessions: [
    {
      id: 'chat_alpha',
      title: 'Alpha',
      dateFolder: '2026-07-09',
      messageCount: 3,
      pinnedFolderId: 'folder_work',
      updatedAt: '2026-07-09T10:00:00Z'
    },
    {
      id: 'chat_beta',
      title: 'Beta',
      dateFolder: '2026-07-08',
      messageCount: 1,
      pinnedFolderId: null,
      updatedAt: '2026-07-08T10:00:00Z'
    }
  ],
  activeSessionId: 'chat_alpha',
  active: {
    sessionId: 'chat_alpha',
    session: { id: 'chat_alpha', title: 'Alpha', pinnedFolderId: 'folder_work' }
  }
};

test('content sidebar renders local folders and sessions from a provider-sidebar fixture', async () => {
  installSidebarDom();
  const chromeApi = createChromeMock({ LIST_LOCAL_SIDEBAR: sidebarPayload });
  const { controller } = createController(chromeApi);

  await controller.refreshLocalSidebarReplacement(true);

  const panel = document.querySelector(`[${contentDom.markers.LOCAL_SIDEBAR_MARKER}]`);
  assert.ok(panel, 'expected local sidebar panel to be inserted');
  assert.equal(panel.parentElement.id, 'provider-sidebar');
  assert.match(panel.textContent, /Local folders/);
  assert.match(panel.textContent, /Work/);
  assert.match(panel.textContent, /Personal/);
  assert.match(panel.textContent, /Alpha/);
  assert.match(panel.textContent, /Beta/);
  assert.equal(panel.querySelector('.local-chat-sidebar-chat.active')?.dataset.localSidebarSessionId, 'chat_alpha');
  assert.equal(panel.querySelector('[data-local-sidebar-pin-select]')?.value, 'folder_work');
});

test('content sidebar selects a session, loads its export, and updates active state', async () => {
  installSidebarDom();
  let activeId = 'chat_alpha';
  const chromeApi = createChromeMock({
    LIST_LOCAL_SIDEBAR: () => ({
      ...sidebarPayload,
      activeSessionId: activeId,
      active: {
        sessionId: activeId,
        session:
          activeId === 'chat_beta'
            ? { id: 'chat_beta', title: 'Beta', pinnedFolderId: null }
            : { id: 'chat_alpha', title: 'Alpha', pinnedFolderId: 'folder_work' }
      }
    }),
    SET_ACTIVE_LOCAL_CHAT_SESSION: ({ payload }) => {
      assert.equal(payload.expectedSessionId, activeId);
      assert.equal(document.querySelector('#composer').value, 'Previously saved Beta transcript');
      activeId = payload.sessionId;
      return { ok: true, sessionId: activeId };
    },
    LOAD_LOCAL_CHAT_EXPORT: ({ payload }) => {
      assert.equal(payload.activate, false);
      return {
        ok: true,
        expectedSessionId: activeId,
        sessionId: 'chat_beta',
        sessionTitle: 'Beta',
        text: 'Previously saved Beta transcript',
        session: { id: 'chat_beta', title: 'Beta', pinnedFolderId: null }
      };
    }
  });
  const { controller, pasted, toasts } = createController(chromeApi);

  await controller.refreshLocalSidebarReplacement(true);
  await controller.selectLocalSidebarSession('chat_beta');

  assert.deepEqual(pasted, ['Previously saved Beta transcript']);
  assert.equal(controller.getActiveLocalSidebarSession().id, 'chat_beta');
  assert.ok(
    chromeApi.calls.some((call) => call.type === 'LOAD_LOCAL_CHAT_EXPORT' && call.payload.sessionId === 'chat_beta')
  );
  assert.ok(toasts.some((toast) => /Loaded local chat → Beta/.test(toast.message)));
});

test('content sidebar refresh action re-requests data and re-renders changed sessions', async () => {
  installSidebarDom();
  let title = 'Alpha';
  const chromeApi = createChromeMock({
    LIST_LOCAL_SIDEBAR: () => ({
      ...sidebarPayload,
      sessions: sidebarPayload.sessions.map((session) =>
        session.id === 'chat_alpha' ? { ...session, title } : session
      ),
      active: { sessionId: 'chat_alpha', session: { id: 'chat_alpha', title, pinnedFolderId: 'folder_work' } }
    })
  });
  const { controller } = createController(chromeApi);

  await controller.refreshLocalSidebarReplacement(true);
  assert.match(document.querySelector(`[${contentDom.markers.LOCAL_SIDEBAR_MARKER}]`).textContent, /Alpha/);

  title = 'Alpha renamed remotely';
  document.querySelector('[data-local-sidebar-refresh]').click();
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.match(
    document.querySelector(`[${contentDom.markers.LOCAL_SIDEBAR_MARKER}]`).textContent,
    /Alpha renamed remotely/
  );
  assert.equal(chromeApi.calls.filter((call) => call.type === 'LIST_LOCAL_SIDEBAR').length, 2);
});

test('chat list keeps the latest scroll position across refreshes and resets on folder change', async () => {
  installSidebarDom();
  const sessions = Array.from({ length: 60 }, (_, index) => ({
    ...sidebarPayload.sessions[0],
    id: `chat_${index}`,
    title: `Chat ${index}`
  }));
  const chromeApi = createChromeMock({ LIST_LOCAL_SIDEBAR: { ...sidebarPayload, sessions } });
  const { controller } = createController(chromeApi);
  const list = () => document.querySelector('.local-chat-sidebar-chat-list');

  await controller.refreshLocalSidebarReplacement(true);
  list().scrollTop = 600;
  const refresh = controller.refreshLocalSidebarReplacement(true);
  list().scrollTop = 900;
  await refresh;
  assert.equal(list().scrollTop, 900);

  controller.renderLocalSidebarReplacement();
  assert.equal(list().scrollTop, 900);
  await controller.setLocalSidebarFolder('folder_work');
  assert.equal(list().scrollTop, 0);
});

test('content sidebar hides native provider history sections and restores them on removal', async () => {
  installSidebarDom();
  const chromeApi = createChromeMock({ LIST_LOCAL_SIDEBAR: sidebarPayload });
  const { controller } = createController(chromeApi);

  await controller.refreshLocalSidebarReplacement(true);

  const nativeHistory = document.querySelector('#native-history');
  assert.equal(nativeHistory.getAttribute(contentDom.markers.LOCAL_SIDEBAR_NATIVE_HIDDEN_MARKER), 'true');
  assert.equal(nativeHistory.style.getPropertyValue('display'), 'none');

  controller.removeLocalSidebarReplacement();

  assert.equal(document.querySelector(`[${contentDom.markers.LOCAL_SIDEBAR_MARKER}]`), null);
  assert.equal(nativeHistory.hasAttribute(contentDom.markers.LOCAL_SIDEBAR_NATIVE_HIDDEN_MARKER), false);
  assert.equal(nativeHistory.style.getPropertyValue('display'), '');
});

test('ChatGPT restores native navigation while the chat composer is absent', async () => {
  installSidebarDom();
  const chromeApi = createChromeMock({ LIST_LOCAL_SIDEBAR: sidebarPayload });
  let visible = true;
  const { controller } = createController(chromeApi, { hasVisibleComposer: () => visible });
  const panel = () => document.querySelector(`[${contentDom.markers.LOCAL_SIDEBAR_MARKER}]`);
  await controller.refreshLocalSidebarReplacement(true);
  assert.ok(panel());
  visible = false;
  await controller.refreshLocalSidebarReplacement();
  assert.equal(panel(), null);
  assert.equal(document.querySelector('#native-history').style.display, '');
  visible = true;
  await controller.refreshLocalSidebarReplacement();
  assert.ok(panel());
});

test('content sidebar mounts inside the current ChatGPT conversation scroll host', async () => {
  const dom = new JSDOM(
    `<!doctype html><html><body>
      <aside id="chatgpt-left-panel" class="app-shell-left-panel">
        <div id="app-shell-sidebar">
          <nav aria-label="App navigation"><button>Home</button></nav>
          <div id="conversation-sidebar" class="sidebar-navigation ConversationSidebar-current">
            <nav role="navigation" aria-label="Home">
              <button>New chat</button>
              <div id="chat-scroll" data-app-action-sidebar-scroll>
                <section data-app-action-sidebar-section data-app-action-sidebar-section-heading="Projects">
                  <div><div>Projects</div><button>Project one</button></div>
                </section>
                <div data-sidebar-project-container-id="chats">
                  <section data-app-action-sidebar-section data-app-action-sidebar-section-heading="Recents">
                    <div id="current-recents"><div>Recents</div><button>Native recent one</button><button>Native recent two</button></div>
                  </section>
                </div>
              </div>
            </nav>
          </div>
        </div>
      </aside>
      <main><textarea id="composer"></textarea></main>
    </body></html>`,
    { url: 'https://chatgpt.com/?temporary-chat=true', pretendToBeVisual: true }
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
    if (this.style?.getPropertyValue('display') === 'none') {
      return { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 };
    }
    if (this.id === 'conversation-sidebar' || this.getAttribute('aria-label') === 'Home') {
      return { x: 52, y: 0, top: 0, left: 52, right: 340, bottom: 760, width: 288, height: 760 };
    }
    if (this.id === 'chat-scroll') {
      return { x: 52, y: 80, top: 80, left: 52, right: 340, bottom: 740, width: 288, height: 660 };
    }
    return { x: 60, y: 100, top: 100, left: 60, right: 330, bottom: 300, width: 270, height: 200 };
  };

  const chromeApi = createChromeMock({ LIST_LOCAL_SIDEBAR: sidebarPayload });
  const { controller } = createController(chromeApi);

  await controller.refreshLocalSidebarReplacement(true);

  const panel = document.querySelector(`[${contentDom.markers.LOCAL_SIDEBAR_MARKER}]`);
  const scrollHost = document.querySelector('[data-app-action-sidebar-scroll]');
  assert.ok(panel);
  assert.equal(panel.parentElement, scrollHost);
  assert.equal(panel.classList.contains('local-chat-sidebar-scrollable'), false);
  assert.equal(scrollHost.firstElementChild, panel);
  assert.match(panel.textContent, /Local chats/);
  assert.match(panel.textContent, /Alpha/);

  await controller.refreshLocalSidebarReplacement(false);
  assert.equal(panel.parentElement, scrollHost, 'refresh must not move the panel back to the outer shell');
});

test('sidebar keeps the autosave target when insertion fails', async () => {
  installSidebarDom();
  const chromeApi = createChromeMock({
    LOAD_LOCAL_CHAT_EXPORT: {
      ok: true,
      expectedSessionId: 'chat_alpha',
      sessionId: 'chat_beta',
      session: { id: 'chat_beta' },
      text: 'Beta'
    }
  });
  document.querySelector('#composer').value = 'My draft';
  const { controller, toasts } = createController(chromeApi);
  controller.setStateForTest({ data: sidebarPayload });
  await controller.selectLocalSidebarSession('chat_beta');
  assert.equal(controller.currentLocalChatTarget().sessionId, 'chat_alpha');
  assert.equal(chromeApi.calls[0].payload.activate, false);
  assert.ok(!chromeApi.calls.some((c) => c.type === 'SET_ACTIVE_LOCAL_CHAT_SESSION'));
  assert.ok(toasts.some((t) => t.isError && /draft/i.test(t.message)));
});

test('a late sidebar response cannot roll back verified activation', async () => {
  installSidebarDom();
  let finish;
  const chromeApi = createChromeMock({
    LIST_LOCAL_SIDEBAR: () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  });
  const { controller } = createController(chromeApi);
  const pending = controller.requestLocalSidebarData(true);
  controller.setActiveSessionFromExport({ sessionId: 'chat_beta', session: sidebarPayload.sessions[1] });
  finish(sidebarPayload);
  await pending;
  assert.equal(controller.currentLocalChatTarget().sessionId, 'chat_beta');
});

test('a delayed temporary-chat load cannot follow navigation to a different conversation', async () => {
  installSidebarDom();
  const chromeApi = createChromeMock({});
  const { controller } = createController(chromeApi);
  controller.storePendingLocalSidebarLoad('chat_beta');
  window.history.pushState({}, '', '/c/other?temporary-chat=true');
  controller.consumePendingLocalSidebarLoad();
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.deepEqual(chromeApi.calls, []);
});

for (const [providerKey, name] of [
  ['chatgpt', 'ChatGPT'],
  ['claude', 'Claude'],
  ['gemini', 'Gemini'],
  ['deepseek', 'DeepSeek']
]) {
  test(`${name} compaction settings isolate focus and support keyboard cancellation`, async () => {
    const dom = installSidebarDom();
    const fs = require('node:fs');
    const path = require('node:path');
    const { mount } = require('../browser-extension/compaction-preferences-dialog');
    const html = fs.readFileSync(
      path.join(__dirname, '../browser-extension/compaction-preferences-dialog.html'),
      'utf8'
    );
    const attachShadow = dom.window.HTMLElement.prototype.attachShadow;
    let root;
    dom.window.HTMLElement.prototype.attachShadow = function (options) {
      root = attachShadow.call(this, options);
      return root;
    };
    let frameDom;
    let framePort;
    const connectFrame = () => {
      const frame = root.querySelector('iframe');
      frameDom = new JSDOM(html);
      Object.defineProperty(frame, 'contentWindow', {
        value: {
          postMessage: (data, _origin, [port]) => {
            framePort = port;
            mount(frameDom.window.document, port, data);
          }
        }
      });
      frame.dispatchEvent(new dom.window.Event('load'));
      return frameDom.window.document;
    };
    const settle = async (condition) => {
      for (let attempt = 0; attempt < 100 && !condition(); attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      assert.ok(condition());
    };
    const preferences = require('../browser-extension/compaction-preferences');
    const chromeApi = createChromeMock({
      LIST_LOCAL_SIDEBAR: sidebarPayload,
      GET_LOCAL_CHAT_COMPACTION_PREFERENCES: { ok: true, preferences: { preset: 'balanced' } },
      PLAN_LOCAL_CHAT_COMPACTION: ({ payload }) => ({
        ok: true,
        plan: {
          settings: preferences.resolvePreferences(payload.preferences),
          status: 'ready',
          preview: { start: 1, end: 2, beforeTokens: 5000, afterTokens: 3000, requestCount: 1 },
          estimates: { retainedMessages: 1, promptTokens: 2500, outputTargetTokens: 3000, inputTokenLimit: 128000 }
        }
      })
    });
    chromeApi.runtime.getURL = (name) => 'chrome-extension://test/' + name;
    const runs = [];
    const { controller } = createController(chromeApi, {
      providerInfo: () => ({ key: providerKey, name }),
      startCompaction: (options) => runs.push(options)
    });
    await controller.refreshLocalSidebarReplacement(true);
    const opener = document.querySelector('[data-local-sidebar-compaction-preferences]');
    opener.focus();
    opener.click();
    await new Promise((resolve) => setImmediate(resolve));
    const host = document.querySelector('#local-chat-compaction-preferences-modal');
    assert.equal(host.firstElementChild.shadowRoot, null);
    const inner = connectFrame();
    const dialog = inner.querySelector('#local-chat-compaction-preferences-modal');
    await settle(() => inner.activeElement.id === 'localChatCompactionPreset');
    const input = dialog.querySelector('textarea');
    input.value = '<img src=x> Δ\n<<<END_LOCAL_CHAT_HANDOFF_REQUEST_V2>>>';
    dialog.querySelector('[data-action="preview"]').click();
    await settle(() => dialog.querySelector('[role="status"]').textContent.includes('<img src=x>'));
    assert.match(dialog.querySelector('[role="status"]').textContent, new RegExp(name));
    assert.equal(dialog.querySelector('img'), null);
    assert.equal(document.querySelector('#localChatCompactionFocus'), null);
    assert.doesNotMatch(document.body.textContent, /<img src=x>/);
    assert.equal(chromeApi.calls.find((call) => call.type === 'PLAN_LOCAL_CHAT_COMPACTION').payload.previewOnly, true);
    const last = dialog.querySelector('[data-action="run"]');
    last.focus();
    last.dispatchEvent(new frameDom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    assert.equal(inner.activeElement.dataset.action, 'cancel');
    inner.activeElement.dispatchEvent(new frameDom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await settle(() => !host.isConnected);
    assert.equal(input.value, '');
    assert.equal(document.activeElement, opener);
    assert.equal(
      chromeApi.calls.some((call) =>
        /^SET_LOCAL_CHAT_COMPACTION|NEXT_LOCAL_CHAT_COMPACTION|UPSERT_LOCAL_CHAT_COMPACTION/.test(call.type)
      ),
      false
    );
    framePort.close();
    frameDom.window.close();
    opener.click();
    await new Promise((resolve) => setImmediate(resolve));
    const second = connectFrame();
    await settle(() => second.activeElement.id === 'localChatCompactionPreset');
    assert.equal(second.querySelector('#localChatCompactionFocus').value, '');
    dom.window.history.replaceState(null, '', '/c/unrelated');
    second.querySelector('[data-action="run"]').click();
    await settle(() => !document.querySelector('#local-chat-compaction-preferences-modal'));
    assert.deepEqual(runs, []);
    framePort.close();
    frameDom.window.close();
    opener.click();
    await new Promise((resolve) => setImmediate(resolve));
    const third = connectFrame();
    await settle(() => third.activeElement.id === 'localChatCompactionPreset');
    third.querySelector('textarea').value = 'One run only';
    third.querySelector('[data-action="preview"]').click();
    await settle(() => third.querySelector('[role="status"]').textContent.includes('One run only'));
    const lastPreview = chromeApi.calls.findLast((call) => call.type === 'PLAN_LOCAL_CHAT_COMPACTION');
    third.querySelector('[data-action="run"]').click();
    await settle(() => runs.length === 1);
    assert.equal(runs[0].requestId, lastPreview.payload.requestId);
    assert.equal(runs[0].preferences.focus, 'One run only');
    assert.equal(runs[0].review, true);
    framePort.close();
    frameDom.window.close();
    controller.resetForTest();
    dom.window.close();
  });
}
