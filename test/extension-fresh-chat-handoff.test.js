const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHandoffRegistry, splitRestoredContext } = require('../browser-extension/fresh-chat-handoff');

const entry = {
  tabId: 12,
  origin: 'https://chatgpt.com',
  destination: 'https://chatgpt.com/',
  sessionId: 'child',
  revision: 'revision'
};
const sender = { tab: { id: 12 }, frameId: 0, origin: entry.origin, url: entry.destination };

test('handoff is bound to the exact destination and top-level tab, and consumed once', () => {
  const registry = createHandoffRegistry();
  registry.bind(entry);
  assert.equal(registry.claim({ ...sender, tab: { id: 13 } }), null);
  assert.equal(registry.claim({ ...sender, frameId: 1 }), null);
  assert.equal(registry.claim({ ...sender, url: `${entry.destination}c/existing` }), null);
  assert.equal(registry.claim({ ...sender, origin: 'https://example.com' }), null);
  assert.deepEqual(registry.claim(sender), { sessionId: 'child', revision: 'revision' });
  assert.equal(registry.claim(sender), null);
});

test('handoff expires, can be discarded, and does not survive worker restart', () => {
  let time = 0;
  const registry = createHandoffRegistry({ now: () => time, ttlMs: 100 });
  registry.bind(entry);
  assert.equal(createHandoffRegistry().claim(sender), null);
  time = 100;
  assert.equal(registry.claim(sender), null);
  registry.bind(entry);
  registry.discard(entry.tabId);
  assert.equal(registry.claim(sender), null);
});

test('rejects duplicate bindings and destinations carrying URL data', () => {
  const registry = createHandoffRegistry();
  registry.bind(entry);
  assert.throws(() => registry.bind(entry), /Invalid/);
  assert.throws(
    () => registry.bind({ ...entry, tabId: 13, destination: `${entry.destination}?text=secret` }),
    /Invalid/
  );
});

test('only exact restored context is stripped; edits require explicit resolution', () => {
  const context = 'Memory\nRecent turns';
  assert.deepEqual(splitRestoredContext(context, context), { status: 'context-only', text: '' });
  assert.deepEqual(splitRestoredContext(`${context}\n\nNew question`, context), {
    status: 'appended',
    text: 'New question'
  });
  assert.deepEqual(splitRestoredContext('Edited memory\nRecent turns', context), { status: 'edited', text: null });
  assert.deepEqual(splitRestoredContext(`${context}edited`, context), { status: 'edited', text: null });
});

test('fresh destinations are exact HTTPS provider origins without source conversation data', () => {
  const { freshChatDestination } = require('../browser-extension/content-providers');
  for (const [source, destination] of [
    ['https://chatgpt.com/c/secret', 'https://chatgpt.com/?temporary-chat=true'],
    ['https://chat.openai.com/c/secret', 'https://chat.openai.com/?temporary-chat=true'],
    ['https://claude.ai/chat/secret', 'https://claude.ai/new'],
    ['https://gemini.google.com/app/secret', 'https://gemini.google.com/app'],
    ['https://chat.deepseek.com/a/chat/s/secret', 'https://chat.deepseek.com/']
  ]) {
    assert.equal(freshChatDestination({ href: `${source}?private=1#draft` }), destination);
  }
  for (const href of [
    'https://chatgpt.com.example.com/',
    'https://example.com/',
    'http://chatgpt.com/',
    'https://chatgpt.com:8443/',
    'https://user@chatgpt.com/',
    'invalid'
  ]) {
    assert.equal(freshChatDestination({ href }), null);
  }
});

const { JSDOM } = require('jsdom');
const { freshChatDestination } = require('../browser-extension/content-providers');
const { createFreshChatBackground } = require('../browser-extension/background-fresh-chat');
const { createFreshChatController } = require('../browser-extension/content-fresh-chat');
const { createComposerController } = require('../browser-extension/content-composer');

const revision = 'a'.repeat(64);
const sourceSender = {
  ...sender,
  url: 'https://chatgpt.com/c/source',
  tab: { id: 7, windowId: 1 },
  documentId: 'source-document'
};
const chatGptFreshUrl = 'https://chatgpt.com/?temporary-chat=true';
const destinationSender = { ...sender, url: chatGptFreshUrl, documentId: 'destination-document' };

function workerFixture(options = {}) {
  const calls = [];
  const state = { active: 'parent', revision };
  const worker = createFreshChatBackground({
    registry: createHandoffRegistry({ isAllowedDestination: (url) => freshChatDestination(url) === url.href }),
    destinationFor: freshChatDestination,
    tabs: {
      async create(details) {
        calls.push(['create', details]);
        return { id: sender.tab.id };
      },
      async update(id, details) {
        calls.push(['update', id, details]);
      }
    },
    async getActive() {
      return { sessionId: state.active };
    },
    async getExport(sessionId, expected) {
      calls.push(['export', sessionId, expected]);
      if (expected === 'prepare') return { revision: state.revision };
      if (expected !== state.revision) throw new Error('The continuation changed.');
      return { revision, text: 'Fixture context', session: { id: sessionId } };
    },
    async activate(payload) {
      calls.push(['activate', payload]);
      state.active = payload.sessionId;
    },
    ...options
  });
  return { worker, state, calls };
}

async function openTransfer(worker) {
  const outcome = worker.open({ sessionId: 'child', expectedSessionId: 'parent', revision }, sourceSender);
  await new Promise(setImmediate);
  return { outcome };
}

test('worker binds identifiers to a fresh document and activates only after one verified insertion', async () => {
  const { worker, calls } = workerFixture();
  assert.deepEqual(await worker.prepare({ sessionId: 'child', expectedSessionId: 'parent' }, sourceSender), {
    ok: true,
    revision
  });
  const { outcome } = await openTransfer(worker);
  assert.deepEqual(calls.slice(1), [
    ['create', { url: 'about:blank', active: true, windowId: 1 }],
    ['update', 12, { url: chatGptFreshUrl }]
  ]);
  assert.equal((await worker.receive('FRESH_CHAT_PROBE', { ...destinationSender, tab: { id: 99 } })).ok, false);
  assert.equal((await worker.receive('FRESH_CHAT_PROBE', destinationSender)).ok, true);
  const reloaded = { ...destinationSender, documentId: 'reloaded' };
  assert.equal((await worker.receive('FRESH_CHAT_PROBE', reloaded)).ok, false);
  assert.equal((await worker.receive('FRESH_CHAT_CLAIM', reloaded)).ok, false);
  assert.equal((await workerFixture().worker.receive('FRESH_CHAT_CLAIM', destinationSender)).ok, false);
  assert.equal((await worker.receive('FRESH_CHAT_CLAIM', destinationSender)).text, 'Fixture context');
  assert.equal((await worker.receive('FRESH_CHAT_CLAIM', destinationSender)).ok, false);
  assert.equal((await worker.receive('FRESH_CHAT_VALIDATE', destinationSender)).ok, true);
  assert.equal(
    calls.some(([name]) => name === 'activate'),
    false
  );
  assert.equal((await worker.receive('FRESH_CHAT_READY', destinationSender)).ok, true);
  assert.deepEqual(await outcome, { ok: true });
  assert.deepEqual(calls.at(-1), ['activate', { sessionId: 'child', expectedSessionId: 'parent' }]);
  assert.equal((await worker.receive('FRESH_CHAT_READY', destinationSender)).ok, false);
});

test('worker rejects source redirects, changed revisions and active-session changes', async () => {
  const { worker, state, calls } = workerFixture();
  await assert.rejects(
    worker.open({ revision }, { ...sourceSender, url: 'https://chatgpt.com.example.com/' }),
    /does not support/
  );
  assert.deepEqual(calls, []);

  let { outcome } = await openTransfer(worker);
  await worker.receive('FRESH_CHAT_PROBE', destinationSender);
  state.active = 'different';
  assert.equal((await worker.receive('FRESH_CHAT_CLAIM', destinationSender)).ok, false);
  assert.match((await outcome).error, /active local session changed/);
  assert.equal(
    calls.some(([name]) => name === 'export'),
    false
  );

  state.active = 'parent';
  ({ outcome } = await openTransfer(worker));
  await worker.receive('FRESH_CHAT_PROBE', destinationSender);
  state.revision = 'b'.repeat(64);
  assert.equal((await worker.receive('FRESH_CHAT_CLAIM', destinationSender)).ok, false);
  assert.match((await outcome).error, /continuation changed/i);

  state.revision = revision;
  ({ outcome } = await openTransfer(worker));
  await worker.receive('FRESH_CHAT_PROBE', destinationSender);
  await worker.receive('FRESH_CHAT_CLAIM', destinationSender);
  state.revision = 'c'.repeat(64);
  assert.equal((await worker.receive('FRESH_CHAT_VALIDATE', destinationSender)).ok, false);
  assert.match((await outcome).error, /continuation changed/i);
  assert.equal(
    calls.some(([name]) => name === 'activate'),
    false
  );
});

test('worker times out wrong-origin navigation and clears both closed destination and source tabs', async () => {
  const { worker } = workerFixture({ timeout: 30 });
  let { outcome } = await openTransfer(worker);
  assert.equal(
    (await worker.receive('FRESH_CHAT_PROBE', { ...destinationSender, origin: 'https://example.org' })).ok,
    false
  );
  assert.match((await outcome).error, /in time/);
  assert.equal((await worker.receive('FRESH_CHAT_PROBE', destinationSender)).ok, false);

  ({ outcome } = await openTransfer(worker));
  worker.close(12);
  assert.match((await outcome).error, /fresh chat was closed/);
  ({ outcome } = await openTransfer(worker));
  worker.close(7);
  assert.match((await outcome).error, /source chat was closed/);
});

function contentFixture(t, url, overrides = {}) {
  const dom = new JSDOM('<body><main></main></body>', { url });
  const saved = new Map();
  for (const key of ['window', 'document', 'location', 'Node', 'Event', 'InputEvent', 'navigator']) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, value: dom.window[key] });
  }
  t.after(() => {
    dom.window.close();
    for (const [key, value] of saved) {
      if (value) Object.defineProperty(globalThis, key, value);
      else delete globalThis[key];
    }
  });
  const context = 'Restored memory\n\nRecent exchange';
  const calls = [];
  const notices = [];
  const composer = createComposerController(
    { isVisibleElement: (element) => !element.hidden },
    {
      composerReadyTimeoutMs: 300,
      composerReadyPollMs: 5,
      composerClearSettleMs: 5,
      continuationSettleMs: 5
    }
  );
  const controller = createFreshChatController({
    composer,
    workflow: {
      async startCompaction() {
        return { ok: true, sourceSessionId: 'parent', sessionId: 'child' };
      }
    },
    destinationFor: freshChatDestination,
    splitRestoredContext,
    async send({ type, payload }) {
      calls.push([type, payload]);
      if (type === 'FRESH_CHAT_CLAIM') return { ok: true, text: context, session: { id: 'child', title: 'Child' } };
      return { ok: true };
    },
    turns: () => [...document.querySelectorAll('[data-author]')],
    inferSender: (element) => element.dataset.author,
    extractUserText: (element) => element.textContent,
    normalizeText: (text) => String(text || '').trim(),
    activeSessionId: () => 'parent',
    updateSession: (result) => notices.push(result.session.id),
    isGenerating: () => false,
    hasLoginForm: () => false,
    showToast: (message) => notices.push(message),
    ...overrides
  });
  const addInput = () => {
    document.querySelector('main').innerHTML =
      '<form><textarea id="prompt-textarea" placeholder="Message"></textarea><button type="button" aria-label="Send">Send</button></form>';
    const input = document.querySelector('textarea');
    input.getBoundingClientRect = () => ({ width: 100, height: 30, left: 0, top: 0, right: 100, bottom: 30 });
    return input;
  };
  return { context, calls, notices, controller, addInput };
}

for (const [name, url] of [
  ['ChatGPT', chatGptFreshUrl],
  ['Claude', 'https://claude.ai/new'],
  ['Gemini', 'https://gemini.google.com/app'],
  ['DeepSeek', 'https://chat.deepseek.com/']
]) {
  test(`${name} fixture waits for the composer and restores once without sending`, async (t) => {
    const { controller, context, calls, notices, addInput } = contentFixture(t, url);
    const receiving = controller.receive();
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.deepEqual(
      calls.map(([type]) => type),
      ['FRESH_CHAT_PROBE']
    );
    const input = addInput();
    let submits = 0;
    document.querySelector('button').addEventListener('click', () => submits++);
    await receiving;
    assert.equal(input.value, context, document.querySelector('.local-chat-fresh-status')?.textContent);
    assert.equal(document.activeElement, input);
    assert.equal(submits, 0);
    assert.deepEqual(notices, ['child', 'Ready to review']);
    assert.deepEqual(
      calls.map(([type]) => type),
      ['FRESH_CHAT_PROBE', 'FRESH_CHAT_CLAIM', 'FRESH_CHAT_VALIDATE', 'FRESH_CHAT_READY']
    );
    assert.deepEqual(controller.captureSubmission(`${context}\n\nMy question`), {
      text: 'My question',
      target: { sessionId: 'child', sessionTitle: 'Child' }
    });
    assert.deepEqual(controller.captureSubmission(`${context}\n\nMy question`), { skip: true });
    assert.equal(controller.takeFreshSubmission(), null, 'provider has not rendered a user turn');
  });

  test(`${name} revalidates pinned continuations after insertion before enabling submission`, async (t) => {
    let validations = 0;
    const { controller, addInput } = contentFixture(t, url, {
      async send({ type }) {
        if (type === 'FRESH_CHAT_CLAIM') {
          return {
            ok: true,
            text: 'Private synthetic pin 🧪',
            session: { id: 'child' },
            context: { pinnedContextCount: 1 }
          };
        }
        if (type === 'FRESH_CHAT_VALIDATE' && ++validations === 2) {
          return { ok: false, error: 'The continuation changed.' };
        }
        return { ok: true };
      }
    });
    addInput();
    await controller.receive();
    assert.equal(validations, 2);
    const click = new window.Event('click', { cancelable: true });
    assert.deepEqual(controller.captureSubmission('Private synthetic pin 🧪', click), { skip: true });
    assert.equal(click.defaultPrevented, true);
  });
  test(`${name} protects restored historical excerpts without pins after a transient clear`, async (t) => {
    const text = [
      '===== BEGIN PREVIOUS CONVERSATION CONTEXT =====',
      'Chat title: Fixture',
      'AI name: Assistant',
      'Created: 2020-01-01',
      'Last updated: 2020-01-02',
      'Quoted historical evidence (may have been corrected or superseded):',
      '[Historical excerpt 1] Me',
      '>     npm run verify -- --history-fixture',
      'Retained history (2 source messages covered by compacted context; 0 retained):',
      '===== END PREVIOUS CONVERSATION CONTEXT ====='
    ].join('\n');
    let active = 'child';
    const { controller, addInput } = contentFixture(t, url, {
      activeSessionId: () => active,
      async send({ type }) {
        return type === 'FRESH_CHAT_CLAIM'
          ? { ok: true, text, session: { id: 'child' }, context: { retrievedExcerptCount: 1, retrieval: {} } }
          : { ok: true };
      }
    });
    const input = addInput();
    await controller.receive();
    assert.equal(input.value, text);
    input.value = '';
    controller.observeComposerInput(input);
    input.value = text.replace('Retained history (2', 'Retained history (3');
    controller.observeComposerInput(input);
    active = 'different';
    const attempt = new window.Event('click', { cancelable: true });
    assert.deepEqual(controller.captureSubmission(input.value, attempt), { skip: true });
    assert.equal(attempt.defaultPrevented, true);
    active = 'child';
    window.prompt = () => 'New question only';
    assert.equal(controller.captureSubmission(input.value).text, 'New question only');
    const first = document.createElement('article');
    first.dataset.author = 'me';
    first.textContent = input.value;
    document.querySelector('main').prepend(first);
    assert.equal(controller.takeFreshSubmission().text, 'New question only');
    assert.equal(controller.isRestoredTurn(first, 'me'), true);
    assert.equal(controller.captureSubmission('Next ordinary question'), null);
  });
}

test('destination preserves a draft that appears while the export is pending and offers Load past', async (t) => {
  let input;
  const calls = [];
  const { controller, addInput } = contentFixture(t, chatGptFreshUrl, {
    async send({ type }) {
      calls.push(type);
      if (type === 'FRESH_CHAT_CLAIM') {
        input.value = 'My replacement draft';
        return { ok: true, text: 'Context', session: { id: 'child' } };
      }
      return { ok: true };
    }
  });
  input = addInput();
  await controller.receive();
  assert.equal(input.value, 'My replacement draft');
  assert.deepEqual(calls, ['FRESH_CHAT_PROBE', 'FRESH_CHAT_CLAIM', 'FRESH_CHAT_ABORT']);
  assert.match(document.querySelector('.local-chat-fresh-status').textContent, /Load past conversations/);
});

test('edited context requires an explicit new message and cancelled resolution blocks submission', async (t) => {
  const { controller, addInput, context } = contentFixture(t, chatGptFreshUrl);
  addInput();
  await controller.receive();
  let blocked = false;
  window.prompt = () => null;
  assert.deepEqual(
    controller.captureSubmission(context.replace('memory', 'edited memory'), {
      type: 'click',
      preventDefault: () => {
        blocked = true;
      },
      stopImmediatePropagation() {}
    }),
    { skip: true }
  );
  assert.equal(blocked, true);
  window.prompt = () => 'Only my new question';
  assert.equal(controller.captureSubmission('Edited context and question').text, 'Only my new question');
  const first = document.createElement('article');
  first.dataset.author = 'me';
  first.textContent = 'Edited context and question';
  document.querySelector('main').prepend(first);
  assert.equal(controller.takeFreshSubmission().text, 'Only my new question');
  assert.equal(controller.takeFreshSubmission(), null);
  assert.equal(controller.isRestoredTurn(first, 'me'), true);
  assert.equal(controller.captureSubmission('Ordinary follow-up'), null);
  const ordinary = first.cloneNode();
  ordinary.textContent = 'Ordinary message';
  first.after(ordinary);
  assert.equal(controller.isRestoredTurn(ordinary, 'me'), false);
});

test('manual fallback offers Copy context and a retry reuses the committed child', async (t) => {
  const calls = [];
  let attempts = 0;
  let compactions = 0;
  let copied;
  let active = 'parent';
  const { controller, notices } = contentFixture(t, 'https://chatgpt.com/c/source', {
    activeSessionId: () => active,
    workflow: {
      async startCompaction() {
        compactions++;
        return { ok: true, sourceSessionId: 'parent', sessionId: 'child' };
      }
    },
    async send({ type, payload }) {
      calls.push([type, payload]);
      if (type === 'FRESH_CHAT_OPEN' && ++attempts === 1) return { ok: false, error: 'Destination timed out.' };
      if (type === 'LOAD_LOCAL_CHAT_EXPORT') return { ok: true, text: 'Current committed context' };
      return { ok: true, revision };
    }
  });
  Object.defineProperty(navigator, 'clipboard', {
    value: {
      async writeText(text) {
        copied = text;
      }
    }
  });
  await controller.start();
  const status = document.querySelector('.local-chat-fresh-status');
  assert.match(status.textContent, /Destination timed out.*Load past conversations/);
  assert.equal(status.querySelector('button').textContent, 'Copy context');
  status.querySelector('button').click();
  await new Promise(setImmediate);
  assert.equal(copied, 'Current committed context');
  active = 'other-chat';
  [...status.querySelectorAll('button')].find((button) => button.textContent === 'Find history and copy').click();
  assert.match(notices.at(-1), /active local session changed/);
  active = 'parent';
  await controller.start();
  assert.equal(compactions, 1);
  assert.deepEqual(
    calls.filter(([type]) => type === 'FRESH_CHAT_OPEN').map(([, payload]) => payload.sessionId),
    ['child', 'child']
  );
  assert.equal(document.querySelector('.local-chat-fresh-status'), null);
});

test('fresh destination rejects existing turns, login forms and ambiguous composers before claiming', async (t) => {
  const { controller, calls, addInput } = contentFixture(t, chatGptFreshUrl, {
    hasLoginForm: () => Boolean(document.querySelector('input[type="password"]'))
  });
  addInput();
  const main = document.querySelector('main');
  const history = document.createElement('article');
  history.dataset.author = 'me';
  history.textContent = 'Existing turn';
  main.prepend(history);
  await controller.receive();
  assert.deepEqual(
    calls.map(([type]) => type),
    ['FRESH_CHAT_PROBE', 'FRESH_CHAT_ABORT']
  );
  history.remove();

  const password = document.createElement('input');
  password.type = 'password';
  main.prepend(password);
  calls.length = 0;
  await controller.receive();
  assert.deepEqual(
    calls.map(([type]) => type),
    ['FRESH_CHAT_PROBE', 'FRESH_CHAT_ABORT']
  );
  password.remove();

  const clone = document.querySelector('form').cloneNode(true);
  clone.querySelector('textarea').getBoundingClientRect = () => ({ left: 0, top: 0, right: 100, bottom: 30 });
  main.append(clone);
  calls.length = 0;
  await controller.receive();
  assert.deepEqual(
    calls.map(([type]) => type),
    ['FRESH_CHAT_PROBE', 'FRESH_CHAT_ABORT']
  );
});

test('pinned fresh-chat preparation binds the preview to the source document and current revision', async () => {
  const context = { pinnedContextCount: 1 };
  let current = revision;
  const { worker } = workerFixture({
    async getExport(sessionId, expected) {
      if (expected === 'prepare')
        return { revision: current, context, text: 'Private note', sourceSessionIds: ['parent', 'child'] };
      if (expected !== current) throw new Error('The continuation changed.');
      return { revision: current, context, text: 'Private note', session: { id: sessionId } };
    }
  });
  const payload = { sessionId: 'child', expectedSessionId: 'parent' };
  assert.equal((await worker.prepare(payload, sourceSender)).text, 'Private note');
  await assert.rejects(worker.open({ ...payload, revision }, { ...sourceSender, documentId: 'different' }), /expired/);
  await worker.prepare(payload, sourceSender);
  const { outcome } = await openTransfer(worker);
  await worker.receive('FRESH_CHAT_PROBE', destinationSender);
  assert.equal((await worker.receive('FRESH_CHAT_CLAIM', destinationSender)).text, 'Private note');
  current = 'f'.repeat(64);
  assert.equal((await worker.receive('FRESH_CHAT_VALIDATE', destinationSender)).ok, false);
  assert.match((await outcome).error, /continuation changed/);
});

for (const existingConversation of [false, true]) {
  test(`autosave blocks a retained or restored pinned draft after navigation (${existingConversation ? 'Load past' : 'Compact & Continue'})`, async (t) => {
    const { createAutosaveController } = require('../browser-extension/content-autosave');
    let activeSession = 'child';
    const { controller, addInput, notices } = contentFixture(t, chatGptFreshUrl, {
      activeSessionId: () => activeSession
    });
    const input = addInput();
    const saves = [];
    const form = input.closest('form');
    const button = form.querySelector('button');
    const autosave = createAutosaveController(
      {
        hashText: (value) => value,
        findComposerContainerNear: () => form,
        isSendButton: (control) => control === button,
        freshComposerText: controller.freshComposerText,
        captureFreshSubmission: controller.captureSubmission,
        takeFreshSubmission: controller.takeFreshSubmission,
        textFromComposer: () => input.value,
        currentLocalChatTarget: () => ({ sessionId: activeSession }),
        sendLocalChatMessage: async (message) => {
          saves.push(message);
          return {};
        }
      },
      { outgoingAutoSaveDelayMs: 0, outgoingAutoSaveDedupMs: 5 }
    );
    document.addEventListener('input', (event) => controller.observeComposerInput(event.target), true);
    autosave.installOutgoingPromptAutoSave();
    const { buildChatExport } = require('../src/server/services/export-service');
    const note = 'Private pinned note for review 🧪.';
    const { text, context } = buildChatExport(
      {
        id: 'child',
        title: 'Original conversation',
        messages: [{ id: 'message', sender: 'me', text: 'Synthetic history entry.' }],
        pinnedMemory: { revision: 1, pins: [{ id: 'note', type: 'note', text: note }] }
      },
      { includePins: true }
    );
    assert.equal(context.pinnedContextCount, 1);
    assert.ok(text.includes(note));
    controller.trackInsertion({ text, session: { id: 'child' }, context }, existingConversation)(true);
    input.value = text + '\n\nNew question';
    const send = () => button.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
    button.addEventListener('click', (event) => event.preventDefault(), { once: true });
    assert.equal(send(), false, 'the provider cancels the initial send');
    window.history.pushState({}, '', '/c/unrelated');
    activeSession = 'unrelated';
    assert.equal(send(), false);
    assert.equal(input.value, text + '\n\nNew question');
    assert.match(notices.at(-1), /clear.*reload/i);
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.deepEqual(saves, []);
    for (const draft of [
      text,
      text.replace('Synthetic history entry.', 'Synthetic history entry!'),
      text.replace(/^=+.*=+$/gm, '  $&  ').replace('Synthetic history entry.', 'Synthetic   history entry.'),
      text.replace(note, note.replace('review', 'reviewed')),
      text.replace('Chat title: Original conversation', 'Chat title: Edited title').replace(/^===== END .*$/m, '')
    ]) {
      input.value = '';
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
      input.value = draft + '\n\nNew question';
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
      assert.equal(send(), false, 'a provider restoring an edited or formatted draft must not release the guard');
      assert.equal(input.value, draft + '\n\nNew question');
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.deepEqual(saves, []);
    input.value = '';
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    const ordinaryDraft = `Ordinary new draft quoting a line: ${note}`;
    input.value = ordinaryDraft;
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    assert.equal(send(), true);
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.deepEqual(
      saves.map(({ text, sessionId }) => [text, sessionId]),
      [[ordinaryDraft, 'unrelated']]
    );

    controller.trackInsertion({ text, session: { id: 'unrelated' }, context }, existingConversation)(true);
    let prompted = false;
    window.prompt = () => {
      prompted = true;
      return 'Confirmed question';
    };
    input.value = text.replace('Synthetic history entry.', 'Synthetic history entry!') + '\n\nConfirmed question';
    assert.equal(send(), true);
    assert.equal(prompted, true, 'edited content in its intended conversation still requires confirmation');
    const turn = document.createElement('article');
    turn.dataset.author = 'me';
    turn.textContent = input.value;
    form.before(turn);
    autosave.scheduleOutgoingDomSaveIfNeeded();
    input.value = '';
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    window.history.pushState({}, '', '/c/after-send');
    activeSession = 'after-send';
    input.value = 'Follow-up after confirmed send';
    assert.equal(send(), true);
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.deepEqual(
      saves.slice(1).map(({ text, sessionId }) => [text, sessionId]),
      [
        ['Confirmed question', 'unrelated'],
        ['Follow-up after confirmed send', 'after-send']
      ]
    );
  });
}

test('a retrieval-only fresh transfer revalidates against its source before destination claim and readiness', async () => {
  const checks = [];
  const historical = { sessionId: 'child', activeSessionId: 'parent', transfer: 'fresh', handoff: revision };
  const { worker, calls } = workerFixture({
    async verifyHistoricalSource(boundSender, offeredRevision) {
      assert.equal(boundSender, sourceSender);
      assert.equal(offeredRevision, revision);
    },
    async getHistory(payload, boundSender) {
      assert.deepEqual(payload, { ...historical, action: 'validate' });
      assert.equal(boundSender, sourceSender);
      checks.push(payload);
      return { revision, text: 'Reviewed archive excerpt', context: { retrievedExcerptCount: 1 } };
    }
  });
  await worker.prepare({ sessionId: 'child', expectedSessionId: 'parent', historical }, sourceSender);
  const { outcome } = await openTransfer(worker);
  assert.equal((await worker.receive('FRESH_CHAT_PROBE', destinationSender)).ok, true);
  assert.equal((await worker.receive('FRESH_CHAT_CLAIM', destinationSender)).text, 'Reviewed archive excerpt');
  assert.equal((await worker.receive('FRESH_CHAT_VALIDATE', destinationSender)).ok, true);
  assert.equal(checks.length, 4);
  worker.abortSource({ revision }, { ...sourceSender, url: 'https://chatgpt.com/c/navigated' });
  assert.match((await outcome).error, /source provider conversation changed/);
  assert.equal((await worker.receive('FRESH_CHAT_READY', destinationSender)).ok, false);
  assert.ok(!calls.some(([name]) => name === 'activate'));
});
