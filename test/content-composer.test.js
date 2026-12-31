const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const composer = require('../browser-extension/content-composer');
const contentDom = require('../browser-extension/content-dom');

function installComposerDom(bodyHtml = '') {
  const dom = new JSDOM(`<!doctype html><html><body>${bodyHtml}</body></html>`, {
    url: 'https://chatgpt.com/c/test?temporary-chat=true',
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
  global.InputEvent = window.InputEvent;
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
    if (this.hasAttribute('hidden') || this.getAttribute('aria-hidden') === 'true' || this.dataset.hidden === 'true') {
      return { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 };
    }
    if (this.textContent?.trim() === '+') {
      return { x: 8, y: 8, top: 8, left: 8, right: 48, bottom: 48, width: 40, height: 40 };
    }
    return { x: 10, y: 10, top: 10, left: 10, right: 410, bottom: 90, width: 400, height: 80 };
  };

  return dom;
}

function createChromeMock(responses) {
  const calls = [];
  return {
    calls,
    runtime: {
      async sendMessage(message) {
        calls.push(message);
        const handler = responses[message.type];
        if (typeof handler === 'function') return handler(message, calls);
        if (message.type === 'LOAD_LOCAL_CHAT_EXPORT') return { expectedSessionId: 'chat_alpha', ...handler };
        if (message.type === 'SET_ACTIVE_LOCAL_CHAT_SESSION')
          return handler || { ok: true, sessionId: message.payload.sessionId };
        return handler || { ok: true };
      }
    }
  };
}

function createController(overrides = {}, options = {}) {
  const toasts = [];
  const activeExports = [];
  const scheduledRefreshes = [];
  const pinEvents = [];
  const controller = composer.createComposerController(
    {
      markers: contentDom.markers,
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
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 5))),
      shouldExposeLocalChatUi: () => true,
      showToast: (message, isError = false) => toasts.push({ message, isError }),
      resetComposerSnapshot: () => {},
      getSidebarData: () => ({
        folders: [
          { id: 'folder_work', name: 'Work' },
          { id: 'folder_personal', name: 'Personal' }
        ],
        activeSessionId: 'chat_alpha'
      }),
      getActiveLocalSidebarSession: () => ({ id: 'chat_alpha', title: 'Alpha', pinnedFolderId: 'folder_work' }),
      setActiveSessionFromExport: (...args) => activeExports.push(args),
      requestLocalSidebarData: async () => ({ folders: [], sessions: [], activeSessionId: 'chat_alpha' }),
      scheduleLocalSidebarRefresh: (force = false) => scheduledRefreshes.push(force),
      isLocalPinSelectElement: (element) => Boolean(element?.matches?.('[data-local-sidebar-pin-select]')),
      markLocalPinSelectInteraction: () => pinEvents.push('mark'),
      isLocalPinSelectInteracting: () => false,
      handleLocalPinSelectInteractionEvent: () => pinEvents.push('interact'),
      handleLocalSidebarChange: (event) => pinEvents.push(`change:${event.target?.value || ''}`),
      chromeApi: createChromeMock({}),
      ...overrides
    },
    {
      pastedAttachmentWatchMs: 1,
      pastedAttachmentPollMs: 1,
      composerReadyTimeoutMs: 30,
      composerReadyPollMs: 1,
      composerClearSettleMs: 0,
      modalSearchDebounceMs: 1,
      ...options
    }
  );

  return { controller, toasts, activeExports, scheduledRefreshes, pinEvents };
}

async function waitFor(condition, timeoutMs = 120) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(condition(), 'condition was not met before timeout');
}

test.afterEach(() => {
  delete global.window;
  delete global.document;
  delete global.Node;
  delete global.Element;
  delete global.HTMLElement;
  delete global.navigator;
  delete global.location;
  delete global.InputEvent;
  delete global.Event;
});

test('content composer detects composer, attach button, send button, and current text', () => {
  installComposerDom(`
    <main>
      <form id="composer-form">
        <button id="attach" aria-label="Attach file">+</button>
        <textarea id="prompt" aria-label="Message ChatGPT">Draft prompt</textarea>
        <button id="send" aria-label="Send message">Send</button>
      </form>
    </main>
  `);
  const { controller } = createController();
  const input = document.querySelector('#prompt');

  assert.equal(controller.findComposerContainer().id, 'composer-form');
  assert.equal(controller.composerInputs(controller.findComposerContainer())[0], input);
  assert.equal(controller.textFromComposer(controller.findComposerContainer()), 'Draft prompt');
  assert.equal(controller.findAttachButton().id, 'attach');
  assert.equal(controller.findSendButtonNear(input).id, 'send');
  assert.equal(controller.isSendButton(document.querySelector('#attach')), false);
});

test('content composer replaces an empty composer and emits input/change events', async () => {
  installComposerDom(`
    <main>
      <form id="composer-form">
        <textarea id="prompt" aria-label="Message ChatGPT"></textarea>
        <button aria-label="Send message">Send</button>
      </form>
    </main>
  `);
  const { controller } = createController();
  const input = document.querySelector('#prompt');
  const events = [];
  input.addEventListener('input', () => events.push('input'));
  input.addEventListener('change', () => events.push('change'));

  await controller.replaceComposerWithText('Loaded local transcript');

  assert.equal(input.value, 'Loaded local transcript');
  assert.ok(events.includes('input'));
  assert.ok(events.includes('change'));
});

test('content composer detects pasted-text attachments and clears duplicate textbox content', async () => {
  installComposerDom(`
    <main>
      <form id="composer-form">
        <textarea id="prompt" aria-label="Message ChatGPT">Very long pasted transcript</textarea>
        <button aria-label="Send message">Send</button>
        <div id="chip" aria-label="Pasted text too long to show">
          Pasted text attachment
          <button id="remove" aria-label="Remove pasted text attachment">×</button>
        </div>
      </form>
    </main>
  `);
  const { controller, toasts } = createController();
  const input = document.querySelector('#prompt');
  const chip = document.querySelector('#chip');
  document.querySelector('#remove').addEventListener('click', () => chip.remove());

  assert.equal(controller.hasPastedTextAttachment(controller.findComposerContainer()), true);
  assert.equal(await controller.clearComposerTextIfPastedAttachmentAppears(input, 'Very long pasted transcript'), true);
  assert.equal(input.value, '');
  assert.ok(toasts.some((toast) => /pasted-text attachment/i.test(toast.message)));

  assert.equal(await controller.removePastedTextAttachmentsNearComposer(controller.findComposerContainer()), true);
  assert.equal(document.querySelector('#chip'), null);
});

test('content composer renders load-past modal, searches, loads export, and pastes transcript', async () => {
  installComposerDom(`
    <main>
      <form id="composer-form">
        <textarea id="prompt" aria-label="Message ChatGPT"></textarea>
        <button aria-label="Send message">Send</button>
      </form>
    </main>
  `);

  const chromeApi = createChromeMock({
    LIST_RECENT_LOCAL_CHATS: {
      ok: true,
      chats: [
        { id: 'chat_alpha', title: 'Alpha', aiName: 'ChatGPT', messageCount: 2, updatedAt: '2026-07-09T10:00:00Z' }
      ]
    },
    SEARCH_LOCAL_CHATS: {
      ok: true,
      chats: [
        {
          id: 'chat_beta',
          title: 'Beta <unsafe>',
          aiName: 'Claude',
          messageCount: 3,
          updatedAt: '2026-07-09T11:00:00Z',
          match: { messageCount: 1, preview: '<script>match</script>' }
        }
      ]
    },
    LOAD_LOCAL_CHAT_EXPORT: { ok: true, text: 'Exported Beta transcript', session: { id: 'chat_beta', title: 'Beta' } }
  });
  const { controller, activeExports, scheduledRefreshes, toasts } = createController({ chromeApi });

  controller.openLoadPastModal();
  await waitFor(() => /Alpha/.test(document.querySelector('.local-chat-modal-list')?.textContent || ''));

  const searchInput = document.querySelector('.local-chat-modal-search');
  searchInput.value = 'beta';
  searchInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  await waitFor(() => /Beta <unsafe>/.test(document.querySelector('.local-chat-modal-list')?.textContent || ''));

  assert.equal(document.querySelector('.local-chat-modal-list').innerHTML.includes('<script>'), false);
  document.querySelector('[data-local-chat-session-id="chat_beta"]').click();

  await waitFor(() => document.querySelector('#prompt').value === 'Exported Beta transcript');
  await waitFor(() => !document.querySelector('#local-chat-load-past-modal'));
  assert.equal(activeExports.length, 1);
  assert.equal(activeExports[0][1], 'chat_beta');
  assert.deepEqual(scheduledRefreshes, [true]);
  assert.ok(toasts.some((toast) => /Selected local conversation → Beta/.test(toast.message)));
  assert.equal(document.querySelector('#local-chat-load-past-modal'), null);
});

test('content composer injects top load controls and wires active-folder changes', async () => {
  installComposerDom(`
    <main>
      <form id="composer-form">
        <textarea id="prompt" aria-label="Message ChatGPT"></textarea>
        <button aria-label="Send message">Send</button>
      </form>
    </main>
  `);
  const { controller, pinEvents } = createController();

  controller.injectLoadPastButton();
  await waitFor(() => document.querySelector(`[${contentDom.markers.LOAD_PAST_MARKER}]`));

  const controls = document.querySelector(`[${contentDom.markers.LOAD_PAST_MARKER}]`);
  const select = controls.querySelector('[data-local-sidebar-pin-select]');
  assert.ok(controls.textContent.includes('Load past conversations'));
  assert.equal(select.value, 'folder_work');

  select.value = 'folder_personal';
  select.dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.ok(pinEvents.includes('change:folder_personal'));

  const message = document.createElement('article');
  message.setAttribute('data-message-author-role', 'assistant');
  message.innerHTML = '<p>A visible assistant answer</p><button>Copy</button>';
  document.body.appendChild(message);

  controller.injectLoadPastButton();
  assert.equal(document.querySelector(`[${contentDom.markers.LOAD_PAST_MARKER}]`), null);
});

test('content composer never overwrites an existing draft and still clears for explicit deletion', async () => {
  installComposerDom(`
    <main>
      <form id="composer-form">
        <textarea id="prompt" aria-label="Message ChatGPT">Keep my draft</textarea>
        <button aria-label="Send message">Send</button>
      </form>
    </main>
  `);
  const { controller } = createController();
  const input = document.querySelector('#prompt');

  await assert.rejects(controller.replaceComposerWithText('Replacement transcript'), /composer already has a draft/i);
  assert.equal(input.value, 'Keep my draft');

  await controller.replaceComposerWithText('');
  assert.equal(input.value, '');
});

test('content composer measures serialized context with UTF-8 bytes and budget metadata', () => {
  installComposerDom(`
    <main><form id="composer-form"><textarea id="prompt" aria-label="Message ChatGPT"></textarea></form></main>
  `);
  const { controller } = createController({}, { contextBudgetTokens: 128000 });

  const text = 'abc\n😀';
  const measurement = controller.measureSerializedContext(text);
  assert.equal(measurement.estimator, 'utf8-bytes-divided-by-4-v1');
  assert.equal(measurement.characterCount, text.length);
  assert.equal(measurement.byteCount, Buffer.byteLength(text, 'utf8'));
  assert.equal(measurement.estimatedTokens, Math.ceil(measurement.byteCount / 4));
  assert.equal(measurement.budgetTokens, 128000);
  assert.equal(measurement.fitsBudget, true);
  assert.equal(measurement.overByTokens, 0);

  const oversize = controller.measureSerializedContext(text, { budgetTokens: 1 });
  assert.equal(oversize.fitsBudget, false);
  assert.equal(oversize.overByTokens, oversize.estimatedTokens - 1);
});

test('content composer explains oversize context and loads full text after an injected budget increase', async () => {
  installComposerDom(`
    <main>
      <form id="composer-form">
        <textarea id="prompt" aria-label="Message ChatGPT"></textarea>
        <button aria-label="Send message">Send</button>
      </form>
    </main>
  `);
  const requests = [];
  const longText = 'Required context line.\n'.repeat(80);
  const { controller } = createController(
    {
      requestContextBudgetAdjustment: async ({ measurement, text }) => {
        requests.push({ measurement, text });
        return measurement.estimatedTokens + 10;
      }
    },
    { contextBudgetTokens: 20 }
  );
  const input = document.querySelector('#prompt');

  await controller.replaceComposerWithText(longText);

  assert.equal(input.value, longText);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].text, longText);
  assert.equal(requests[0].measurement.fitsBudget, false);
  assert.equal(requests[0].measurement.budgetTokens, 20);
  assert.equal(
    controller.measureSerializedContext(longText).budgetTokens,
    requests[0].measurement.estimatedTokens + 10
  );
});

test('content composer oversize dialog explains limits, keeps the draft on cancel, and loads full text on budget increase', async () => {
  installComposerDom(`
    <main>
      <form id="composer-form">
        <textarea id="prompt" aria-label="Message ChatGPT">Existing draft</textarea>
        <button aria-label="Send message">Send</button>
      </form>
    </main>
  `);
  const longText = ['```js', 'const repeated = "same";', 'const repeated = "same";', '```', 'Tail text'].join('\n');
  const { controller } = createController({}, { contextBudgetTokens: 8 });
  const input = document.querySelector('#prompt');
  input.value = '';

  const pending = controller.replaceComposerWithText(longText);
  await waitFor(() => document.querySelector('#local-chat-context-budget-modal'));
  const dialog = document.querySelector('#local-chat-context-budget-modal');
  assert.match(dialog.textContent, /estimated tokens/);
  assert.match(dialog.textContent, /budget is 8 tokens/);
  assert.match(dialog.textContent, /draft is unchanged/i);
  assert.equal(input.value, '');

  dialog.querySelector('[data-local-chat-dialog-cancel]').click();
  await assert.rejects(pending, /too large to load/i);
  assert.equal(input.value, '');
  assert.equal(document.querySelector('#local-chat-context-budget-modal'), null);

  const retry = controller.replaceComposerWithText(longText);
  await waitFor(() => document.querySelector('#local-chat-context-budget-modal'));
  const retryDialog = document.querySelector('#local-chat-context-budget-modal');
  const budgetInput = retryDialog.querySelector('#localChatContextBudgetInput');
  const needed = controller.measureSerializedContext(longText).estimatedTokens;
  budgetInput.value = String(needed);
  retryDialog.querySelector('[data-local-chat-dialog-submit]').click();
  await retry;
  assert.equal(input.value, longText);
  assert.equal(document.querySelector('#local-chat-context-budget-modal'), null);
});

test('content composer load past inserts exact multiline repeated and hostile export text', async () => {
  installComposerDom(`
    <main>
      <form id="composer-form">
        <textarea id="prompt" aria-label="Message ChatGPT"></textarea>
        <button aria-label="Send message">Send</button>
      </form>
    </main>
  `);
  const transcript = [
    '===== BEGIN PREVIOUS CONVERSATION CONTEXT =====',
    '```python',
    'print("same line")',
    'print("same line")',
    '```',
    '<img src=x onerror=alert(1)>',
    '[No retained messages]',
    '===== END PREVIOUS CONVERSATION CONTEXT ====='
  ].join('\n');
  const chromeApi = createChromeMock({
    LIST_RECENT_LOCAL_CHATS: { ok: true, chats: [{ id: 'chat_child', title: 'Child', aiName: 'ChatGPT' }] },
    LOAD_LOCAL_CHAT_EXPORT: {
      ok: true,
      text: transcript,
      session: { id: 'chat_child', title: 'Child' },
      context: { budgetTokens: 128000 }
    }
  });
  const { controller } = createController({ chromeApi });

  controller.openLoadPastModal();
  await waitFor(() => document.querySelector('[data-local-chat-session-id="chat_child"]'));
  document.querySelector('[data-local-chat-session-id="chat_child"]').click();
  await waitFor(() => document.querySelector('#prompt').value === transcript);
  await waitFor(() => !document.querySelector('#local-chat-load-past-modal'));

  assert.equal(document.querySelector('#prompt').value, transcript);
  assert.equal(document.querySelector('#local-chat-load-past-modal'), null);
});

test('content composer load past offers a budget adjustment for oversize export context', async () => {
  installComposerDom(`
    <main>
      <form id="composer-form">
        <textarea id="prompt" aria-label="Message ChatGPT"></textarea>
        <button aria-label="Send message">Send</button>
      </form>
    </main>
  `);
  const transcript = 'Required context.\n'.repeat(60);
  const chromeApi = createChromeMock({
    LIST_RECENT_LOCAL_CHATS: { ok: true, chats: [{ id: 'chat_big', title: 'Big', aiName: 'ChatGPT' }] },
    LOAD_LOCAL_CHAT_EXPORT: {
      ok: true,
      text: transcript,
      session: { id: 'chat_big', title: 'Big' },
      context: { budgetTokens: 5 }
    }
  });
  const { controller, activeExports } = createController({ chromeApi });

  controller.openLoadPastModal();
  await waitFor(() => document.querySelector('[data-local-chat-session-id="chat_big"]'));
  document.querySelector('[data-local-chat-session-id="chat_big"]').click();
  await waitFor(() => document.querySelector('#local-chat-context-budget-modal'));
  assert.equal(document.querySelector('#prompt').value, '');
  assert.equal(activeExports.length, 0);
  const dialog = document.querySelector('#local-chat-context-budget-modal');
  dialog.querySelector('[data-local-chat-dialog-cancel]').click();
  await waitFor(() => !document.querySelector('#local-chat-context-budget-modal'));
  assert.equal(activeExports.length, 0);
  assert.equal(document.querySelector('#prompt').value, '');
  assert.notEqual(document.querySelector('#local-chat-load-past-modal'), null);

  await waitFor(() => !document.querySelector('[data-local-chat-session-id="chat_big"]').disabled);
  document.querySelector('[data-local-chat-session-id="chat_big"]').click();
  await waitFor(() => document.querySelector('#local-chat-context-budget-modal'));
  const retryDialog = document.querySelector('#local-chat-context-budget-modal');
  retryDialog.querySelector('#localChatContextBudgetInput').value = String(
    controller.measureSerializedContext(transcript).estimatedTokens
  );
  retryDialog.querySelector('[data-local-chat-dialog-submit]').click();
  await waitFor(() => document.querySelector('#prompt').value === transcript);
  await waitFor(() => !document.querySelector('#local-chat-load-past-modal'));

  assert.equal(activeExports.length, 1);
  assert.equal(document.querySelector('#prompt').value, transcript);
  assert.equal(document.querySelector('#local-chat-load-past-modal'), null);

  document.querySelector('#prompt').value = '';
  await controller.replaceComposerWithText(transcript, { budgetTokens: 5 });
  assert.equal(document.querySelector('#prompt').value, transcript);
  assert.equal(document.querySelector('#local-chat-context-budget-modal'), null);
});

test('content composer load past keeps the draft and reports stale export errors', async () => {
  installComposerDom(`
    <main>
      <form id="composer-form">
        <textarea id="prompt" aria-label="Message ChatGPT">Keep my draft</textarea>
        <button aria-label="Send message">Send</button>
      </form>
    </main>
  `);
  const chromeApi = createChromeMock({
    LIST_RECENT_LOCAL_CHATS: { ok: true, chats: [{ id: 'chat_stale', title: 'Stale', aiName: 'ChatGPT' }] },
    LOAD_LOCAL_CHAT_EXPORT: {
      ok: false,
      error: 'This summary is out of date. Rebuild it from the original chat or copy the original chat instead.'
    }
  });
  const { controller, activeExports, toasts } = createController({ chromeApi });

  controller.openLoadPastModal();
  await waitFor(() => document.querySelector('[data-local-chat-session-id="chat_stale"]'));
  document.querySelector('[data-local-chat-session-id="chat_stale"]').click();
  await waitFor(() => toasts.some((toast) => /out of date/i.test(toast.message)));

  assert.equal(document.querySelector('#prompt').value, 'Keep my draft');
  assert.equal(activeExports.length, 0);
  assert.notEqual(document.querySelector('#local-chat-load-past-modal'), null);
});

test('content composer load past preserves an older v1 export with no tail exactly', async () => {
  installComposerDom(`
    <main>
      <form id="composer-form">
        <textarea id="prompt" aria-label="Message ChatGPT"></textarea>
        <button aria-label="Send message">Send</button>
      </form>
    </main>
  `);
  const exportService = require('../src/server/services/export-service');
  const v1Text = exportService.buildChatExportText(
    {
      title: 'Legacy clipboard',
      aiName: 'ChatGPT',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:01:00.000Z',
      kind: 'compacted',
      compaction: {
        text: ['## Older summary', '', 'Repeated line', 'Repeated line', '<img src=x onerror=alert(1)>'].join('\n'),
        sourceMessageCount: 2,
        throughMessageId: 'msg_2_legacy'
      },
      messages: []
    },
    { locale: 'en-US', timeZone: 'UTC' }
  );
  const chromeApi = createChromeMock({
    LIST_RECENT_LOCAL_CHATS: { ok: true, chats: [{ id: 'chat_v1', title: 'Legacy', aiName: 'ChatGPT' }] },
    LOAD_LOCAL_CHAT_EXPORT: {
      ok: true,
      text: v1Text,
      session: { id: 'chat_v1', title: 'Legacy' },
      context: { budgetTokens: 128000 }
    }
  });
  const { controller } = createController({ chromeApi });

  controller.openLoadPastModal();
  await waitFor(() => document.querySelector('[data-local-chat-session-id="chat_v1"]'));
  document.querySelector('[data-local-chat-session-id="chat_v1"]').click();
  await waitFor(() => document.querySelector('#prompt').value === v1Text);
  await waitFor(() => !document.querySelector('#local-chat-load-past-modal'));

  assert.equal(document.querySelector('#prompt').value, v1Text);
  assert.match(v1Text, /Messages after compaction:/);
  assert.match(v1Text, /\[No messages after compaction\]/);
  assert.equal(v1Text.split('Repeated line').length - 1, 2);
  assert.ok(v1Text.includes('<img src=x onerror=alert(1)>'));
});

for (const change of ['typing', 'replacement', 'readonly', 'upload']) {
  test(`continuation aborts on ${change} while the composer settles`, async () => {
    installComposerDom('<form><textarea id="prompt"></textarea></form>');
    const input = document.querySelector('textarea');
    let changed = false;
    const { controller } = createController({
      sleep: async () => {
        if (changed) return;
        changed = true;
        if (change === 'typing') input.value = 'My new draft';
        if (change === 'replacement') input.replaceWith(input.cloneNode());
        if (change === 'readonly') input.readOnly = true;
        if (change === 'upload') input.insertAdjacentHTML('afterend', '<progress></progress>');
      }
    });
    await assert.rejects(controller.replaceComposerWithText('Continuation'), /draft|composer|upload/i);
    assert.equal(document.querySelector('textarea').value, change === 'typing' ? 'My new draft' : '');
  });
}

for (const attachment of [
  '<div aria-label="Pasted text too long to show"><button type="button" aria-label="Remove pasted text attachment">×</button></div>',
  '<input type="file" hidden>',
  '<img alt="My image">',
  '<div data-file-id="file"></div>',
  '<div role="progressbar"></div>'
]) {
  test(`continuation leaves existing composer attachments untouched ${attachment}`, async () => {
    installComposerDom(`<form>${attachment}<textarea id="prompt"></textarea></form>`);
    const existing = document.querySelector('form').firstElementChild;
    if (existing.matches('input'))
      Object.defineProperty(existing, 'files', { value: [new window.File(['file'], 'file.txt')] });
    existing.addEventListener('click', () => existing.remove());
    const { controller } = createController();
    await assert.rejects(controller.replaceComposerWithText('Continuation'), /attachment|upload/i);
    assert.ok(existing.isConnected);
    assert.equal(document.querySelector('textarea').value, '');
  });
}

test('historical pasted text mentions and unrelated chips cannot clear a continuation', async () => {
  installComposerDom(`
    <article><div>Can you explain the pasted text?</div></article>
    <form><textarea id="prompt"></textarea><button aria-label="Attach files">+</button></form>
  `);
  const { controller } = createController();
  await controller.replaceComposerWithText('Continuation');
  assert.equal(document.querySelector('textarea').value, 'Continuation');
  document.querySelector('article').innerHTML = '<div data-attachment>Pasted text<button>Remove</button></div>';
  assert.equal(controller.hasPastedTextAttachment(controller.findComposerContainer()), false);
});

test('a new pasted attachment aborts continuation without deleting text or clicking remove', async () => {
  installComposerDom('<form><textarea id="prompt"></textarea></form>');
  const input = document.querySelector('textarea');
  input.addEventListener(
    'input',
    () => {
      input.insertAdjacentHTML('afterend', '<div data-attachment>Pasted text<button>Remove</button></div>');
    },
    { once: true }
  );
  const { controller } = createController();
  await assert.rejects(controller.replaceComposerWithText('Continuation'), /attachment/i);
  assert.ok(document.querySelector('[data-attachment]'));
  assert.equal(input.value, 'Continuation');
});

const literalContinuation = ['Repeated', 'Repeated', '```js', '  const x = "<img onerror=alert(1)>";', '```', ''].join(
  '\n'
);

for (const change of ['truncate', 'empty', 'whitespace', 'late edit', 'late attachment', 'disconnected']) {
  test(`continuation verification rejects ${change} without recovery writes`, async () => {
    installComposerDom('<form><textarea id="prompt"></textarea></form>');
    const input = document.querySelector('textarea');
    let inputEvents = 0;
    input.addEventListener('input', () => {
      inputEvents++;
      if (change === 'truncate') input.value = input.value.slice(0, 5);
      if (change === 'empty') input.value = '';
      if (change === 'whitespace') input.value = input.value.replace('  ', ' ');
    });
    const { controller } = createController({
      sleep: async () => {
        if (!inputEvents) return;
        if (change === 'late edit') input.value += 'My own text';
        if (change === 'late attachment')
          input.insertAdjacentHTML('afterend', '<div data-attachment>Pasted text</div>');
        if (change === 'disconnected') input.remove();
      }
    });
    await assert.rejects(controller.replaceComposerWithText(literalContinuation), /complete|composer|attachment/i);
    assert.equal(inputEvents, 1);
    if (change === 'late edit') assert.equal(input.value, literalContinuation + 'My own text');
  });
}

for (const key of ['claude', 'gemini', 'chatgpt', 'deepseek']) {
  test(`${key} verifies complete literal contenteditable paste and refuses partial acceptance`, async (t) => {
    installComposerDom('<form><div contenteditable="true" id="prompt-textarea"></div></form>');
    const input = document.querySelector('[contenteditable]');
    const { controller } = createController({ providerInfo: () => ({ key }) });
    global.DataTransfer = class {
      setData(type, value) {
        this[type] = value;
      }
    };
    global.ClipboardEvent = class extends window.Event {
      constructor(type, options) {
        super(type, options);
        this.clipboardData = options.clipboardData;
      }
    };
    t.after(() => {
      delete global.DataTransfer;
      delete global.ClipboardEvent;
    });
    let partial = true;
    input.addEventListener('paste', (event) => {
      event.preventDefault();
      const text = event.clipboardData['text/plain'];
      input.textContent = partial ? text.slice(0, 8) : text.replaceAll('\r\n', '\n');
    });
    await assert.rejects(controller.replaceComposerWithText(literalContinuation), /complete/i);
    assert.equal(input.textContent, 'Repeated');
    partial = false;
    input.textContent = '';
    await controller.replaceComposerWithText(literalContinuation.replaceAll('\n', '\r\n'));
    assert.equal(input.textContent, literalContinuation);
    assert.equal(input.children.length, 0);
  });
}

test('an empty Load past export cannot trigger explicit draft deletion', async () => {
  installComposerDom('<form><textarea id="prompt">Draft</textarea></form>');
  const chromeApi = createChromeMock({
    LIST_RECENT_LOCAL_CHATS: { ok: true, chats: [{ id: 'chat_empty' }] },
    LOAD_LOCAL_CHAT_EXPORT: { ok: true, text: '' }
  });
  const { controller, activeExports, toasts } = createController({ chromeApi });
  controller.openLoadPastModal();
  await waitFor(() => document.querySelector('[data-local-chat-session-id]'));
  document.querySelector('[data-local-chat-session-id]').click();
  await waitFor(() => toasts.length);
  assert.equal(document.querySelector('textarea').value, 'Draft');
  assert.equal(activeExports.length, 0);
  assert.match(toasts[0].message, /empty/i);
});

for (const scenario of ['close', 'navigation', 'switch', 'overlap', 'activation failure', 'truncation']) {
  test(`Load past guards active selection during ${scenario}`, async () => {
    installComposerDom('<button id="opener">Load</button><form><textarea id="prompt"></textarea></form>');
    const input = document.querySelector('textarea');
    let active = 'chat_alpha';
    let finish;
    const pending = new Promise((resolve) => {
      finish = resolve;
    });
    const chromeApi = createChromeMock({
      LIST_RECENT_LOCAL_CHATS: { ok: true, chats: [{ id: 'chat_beta' }, { id: 'chat_gamma' }] },
      LOAD_LOCAL_CHAT_EXPORT: async ({ payload }) => {
        if (payload.sessionId === 'chat_beta') await pending;
        return { ok: true, text: payload.sessionId, sessionId: payload.sessionId, expectedSessionId: 'chat_alpha' };
      },
      SET_ACTIVE_LOCAL_CHAT_SESSION: ({ payload }) => {
        assert.equal(payload.expectedSessionId, 'chat_alpha');
        assert.equal(input.value, payload.sessionId);
        return scenario === 'activation failure'
          ? { ok: false, error: 'Activation refused' }
          : { ok: true, sessionId: payload.sessionId };
      }
    });
    const { controller, activeExports, toasts } = createController({
      chromeApi,
      getSidebarData: () => ({ activeSessionId: active })
    });
    document.querySelector('#opener').focus();
    controller.openLoadPastModal();
    const button = (id) => document.querySelector('[data-local-chat-session-id="chat_' + id + '"]');
    await waitFor(() => button('beta'));
    button('beta').click();
    if (scenario === 'close') controller.closeLoadPastModal();
    if (scenario === 'navigation') window.history.pushState({}, '', '/c/changed');
    if (scenario === 'switch') active = 'chat_gamma';
    if (scenario === 'overlap') button('gamma').click();
    if (scenario === 'truncation')
      input.addEventListener('input', () => {
        input.value = input.value.slice(0, 1);
      });
    finish();
    await waitFor(() => !button('beta') || !button('beta').disabled);
    if (scenario === 'overlap') await waitFor(() => activeExports.length);
    assert.ok(
      chromeApi.calls.filter((c) => c.type === 'LOAD_LOCAL_CHAT_EXPORT').every((c) => c.payload.activate === false)
    );
    const activations = chromeApi.calls.filter((c) => c.type === 'SET_ACTIVE_LOCAL_CHAT_SESSION');
    assert.deepEqual(
      activations.map((c) => c.payload.sessionId),
      scenario === 'overlap' ? ['chat_gamma'] : scenario === 'activation failure' ? ['chat_beta'] : []
    );
    assert.deepEqual(
      activeExports.map(([, id]) => id),
      scenario === 'overlap' ? ['chat_gamma'] : []
    );
    if (scenario === 'activation failure') assert.ok(toasts.some((t) => t.isError && /refused/i.test(t.message)));
    if (scenario === 'close') assert.equal(document.activeElement.id, 'opener');
    if (['close', 'switch', 'navigation'].includes(scenario)) assert.equal(input.value, '');
  });
}

test('pinned Load past previews in an isolated dialog and rejects a changed revision before insertion', async () => {
  const dom = installComposerDom('<form data-chatgpt-composer><textarea id="prompt-textarea"></textarea></form>');
  const text = 'Pinned context:\n<script>private synthetic note</script>';
  let dialog;
  dom.window.HTMLDialogElement.prototype.showModal = function () {
    dialog = this;
  };
  const chromeApi = createChromeMock({
    LOAD_LOCAL_CHAT_EXPORT: ({ payload }) =>
      payload.handoff
        ? { ok: false, error: 'The continuation changed.' }
        : {
            ok: true,
            text,
            revision: 'preview-revision',
            expectedSessionId: 'chat_alpha',
            session: { id: 'chat_beta' },
            context: { pinnedContextCount: 1 }
          }
  });
  const { controller, activeExports } = createController({ chromeApi });
  const loading = controller.loadContinuation('chat_beta');
  const rejected = assert.rejects(loading, /continuation changed/);
  await waitFor(() => dialog);
  assert.equal(dialog.querySelector('pre').textContent, text);
  assert.equal(dialog.querySelector('script'), null);
  assert.ok(!document.body.textContent.includes('private synthetic note'));
  dialog.querySelector('button:last-child').click();
  await rejected;
  assert.equal(document.querySelector('textarea').value, '');
  assert.equal(activeExports.length, 0);
  assert.deepEqual(
    chromeApi.calls.map((message) => message.type),
    ['LOAD_LOCAL_CHAT_EXPORT', 'LOAD_LOCAL_CHAT_EXPORT']
  );
  dom.window.close();
});

test('a configured provider reserve blocks pinned continuation overflow before composer writes', async (t) => {
  const dom = installComposerDom('<form><textarea id="prompt-textarea"></textarea></form>');
  t.after(() => dom.window.close());
  const { controller } = createController({ getContinuationBudget: async () => 2 });
  const text = '🧪🧪🧪';
  await assert.rejects(
    controller.replaceComposerWithText(text, { hasPins: true }),
    /configured provider budget after reply reserve.*Remove pins or adjust Context settings/
  );
  assert.equal(document.querySelector('textarea').value, '');
  await controller.replaceComposerWithText('🧪🧪', { hasPins: true });
  assert.equal(document.querySelector('textarea').value, '🧪🧪');
});

for (const latest of [2, 200]) {
  test(`pinned insertion uses the latest provider budget of ${latest} after validation`, async (t) => {
    const dom = installComposerDom('<form><textarea id="prompt-textarea"></textarea></form>');
    t.after(() => dom.window.close());
    let budget = 100;
    const reads = [];
    const { controller } = createController({
      getContinuationBudget: async () => {
        reads.push(budget);
        return budget;
      }
    });
    const text = '🧪🧪🧪';
    const transfer = controller.replaceComposerWithText(text, {
      hasPins: true,
      async validate() {
        await Promise.resolve();
        budget = latest;
      }
    });
    if (latest < 3) await assert.rejects(transfer, /configured provider budget.*2/);
    else await transfer;
    assert.deepEqual(reads, [100, latest]);
    assert.equal(document.querySelector('textarea').value, latest < 3 ? '' : text);
  });
}
