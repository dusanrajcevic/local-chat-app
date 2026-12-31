'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { JSDOM } = require('jsdom');
const { providerConversationIdentity } = require('../browser-extension/content-providers');
const dom = require('../browser-extension/content-dom');
const { createController, COUNTDOWN_MS } = require('../browser-extension/content-automation');

const PROVIDERS = {
  chatgpt: 'https://chatgpt.com/c/fixture',
  claude: 'https://claude.ai/chat/fixture',
  gemini: 'https://gemini.google.com/app/fixture',
  deepseek: 'https://chat.deepseek.com/a/chat/s/fixture'
};

function fixture(t, provider = 'chatgpt', options = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 100 });
  const window = new JSDOM(readFileSync(join(__dirname, 'fixtures', 'provider-dom', provider + '.html'), 'utf8'), {
    url: PROVIDERS[provider]
  }).window;
  for (const [key, value] of Object.entries({
    window,
    location: window.location,
    document: window.document,
    Node: window.Node,
    Element: window.Element
  })) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => (old ? Object.defineProperty(globalThis, key, old) : delete globalThis[key]));
  }
  t.after(() => window.close());
  const input = window.document.createElement('textarea');
  window.document.body.append(input);
  const turns = dom.providerTurns();
  assert.equal(turns.length, 2);
  const state = {
    visible: true,
    protected: false,
    generating: false,
    pendingSave: false,
    restored: false,
    conflict: false,
    sessions: 'parent',
    expected: true,
    requests: [],
    sent: 0,
    inserted: 0,
    outcome: null,
    phase: null
  };
  const plan = { estimates: { promptTokens: 20 }, summaryTargetTokens: 2000 };
  let controller;
  let cancelled = false;
  const workflow = {
    isRunning: () => false,
    cancelCompaction() {
      cancelled = true;
    },
    async startCompaction({ automatic, preferences, ...other }) {
      assert.deepEqual(preferences, { preset: 'programming' });
      assert.deepEqual(other, {});
      try {
        await automatic.countdown({ start: 1, end: 2, estimate: 1, settings: preferences, plan });
        if (cancelled) return { cancelled: true };
        automatic.captureComposer();
        input.value = 'Internal protocol request';
        state.inserted++;
        automatic.trackUndo(() => {
          if (input.value === 'Internal protocol request') input.value = '';
        });
        try {
          await automatic.authorize('dispatch', { plan, prompt: 'Internal protocol request' });
          if (!cancelled) {
            input.value = '';
            state.sent++;
          }
        } finally {
          if (input.value === 'Internal protocol request') input.value = '';
          automatic.trackUndo(null);
        }
        await options.afterDispatch?.({ controller, state, input });
        if (options.secondBatch) {
          automatic.checkCapacity(plan);
          await automatic.authorize('dispatch', { plan });
          state.sent++;
        }
        return { ok: true };
      } catch (error) {
        if (cancelled) return { cancelled: true };
        throw error;
      }
    }
  };
  controller = createController({
    target: () => ({ sessionId: state.sessions }),
    identity: () => providerConversationIdentity(window.location),
    turns: () => turns,
    role: dom.inferSender,
    text: (container, role) => dom.extractMessageTextFallback(container, role, { ignoreSelection: true }),
    protocol: () => false,
    visible: () => state.visible,
    autosaveEnabled: () => true,
    protectedDraft: () => state.restored,
    conflict: () => state.conflict,
    saveInProgress: () => state.pendingSave,
    generating: () => state.generating,
    exchangeCurrent: () => state.expected,
    checkComposer(expected = '') {
      if (state.protected || input.value !== expected) throw new Error('Composer changed.');
      return input;
    },
    workflow: () => workflow,
    render: () => {
      state.phase = controller.status().status;
    },
    sleep: async (ms) => {
      t.mock.timers.tick(ms);
      await options.onTick?.({ state, controller, input, window });
    },
    send: async ({ command, payload }) => {
      state.requests.push(command);
      if (command === 'observe') {
        if (!payload.eligible || options.noConsent) return { ok: true };
        return {
          ok: true,
          enabled: true,
          runId: 'one',
          currentConfig: 'test',
          budget: options.budget ?? 20000,
          preferences: { preset: 'programming' },
          key: 'scope'
        };
      }
      if (command === 'dispatch')
        return options.onPermit?.({ input, controller, state }) ?? { ok: true, deadline: Date.now() + 1000 };
      if (command === 'finish') {
        state.outcome = payload.outcome;
        return { ok: true, status: payload.outcome };
      }
      return { ok: true };
    }
  });
  const exchange = {
    scope: controller.capture(),
    messageId: 'saved-bot',
    promptMessageId: 'saved-user',
    prompt: dom.extractMessageTextFallback(turns[0], 'me'),
    answer: dom.extractMessageTextFallback(turns[1], 'bot')
  };
  return { controller, state, input, exchange };
}

for (const provider of Object.keys(PROVIDERS)) {
  test(`${provider} verifies the rendered pair and waits the complete countdown`, async (t) => {
    const { controller, state, exchange } = fixture(t, provider);
    await controller.saved(exchange);
    assert.equal(Date.now(), 100 + COUNTDOWN_MS);
    assert.equal(state.sent, 1);
    assert.equal(state.outcome, 'complete');
    assert.equal(state.requests.filter((command) => command === 'dispatch').length, 1);
  });
}

for (const condition of [
  'protected',
  'restored',
  'generating',
  'pendingSave',
  'conflict',
  'draft',
  'hidden',
  'stale',
  'off'
]) {
  test(`${condition} prevents scheduling a provider request`, async (t) => {
    const { controller, state, exchange, input } = fixture(t, 'chatgpt', { noConsent: condition === 'off' });
    if (condition === 'hidden') state.visible = false;
    else if (condition === 'draft') input.value = 'My own draft';
    else if (condition === 'stale') state.expected = false;
    else state[condition] = true;
    await controller.saved(exchange);
    assert.equal(state.sent, 0);
    assert.equal(state.inserted, 0);
    if (condition === 'draft') assert.equal(input.value, 'My own draft');
  });
}

test('typing or cancelling during countdown produces zero provider sends', async (t) => {
  const { controller, state, exchange, input } = fixture(t, 'chatgpt', {
    onTick({ controller, input }) {
      input.value = 'Draft typed during countdown';
      controller.noteInput();
    }
  });
  await controller.saved(exchange);
  assert.equal(state.sent, 0);
  assert.equal(state.inserted, 0);
  assert.equal(state.outcome, 'cancelled');
  assert.equal(input.value, 'Draft typed during countdown');
});

test('typing while a dispatch permit is pending preserves the draft', async (t) => {
  const { controller, state, exchange, input } = fixture(t, 'chatgpt', {
    async onPermit({ input, controller }) {
      await Promise.resolve();
      controller.noteInput();
      input.value = 'Draft entered during validation';
      return { ok: true, deadline: Date.now() + 1000 };
    }
  });
  await controller.saved(exchange);
  assert.equal(state.sent, 0);
  assert.equal(input.value, 'Draft entered during validation');
});

test('navigation or resumed streaming during the countdown discards the run', async (t) => {
  const { controller, state, exchange } = fixture(t, 'chatgpt', {
    onTick({ window, state }) {
      window.history.pushState({}, '', '/c/other');
      state.generating = true;
    }
  });
  await assert.rejects(controller.saved(exchange), /paused/);
  assert.equal(state.sent, 0);
  assert.equal(state.outcome, 'paused');
});

test('an insufficient budget pauses before prompt insertion', async (t) => {
  const { controller, state, exchange } = fixture(t, 'chatgpt', { budget: 1000 });
  await assert.rejects(controller.saved(exchange), /insufficient estimated room/);
  assert.equal(state.inserted, 0);
  assert.equal(state.outcome, 'paused');
});

test('a dispatch followed by disablement cannot proceed to a second batch', async (t) => {
  const { controller, state, exchange } = fixture(t, 'chatgpt', {
    secondBatch: true,
    afterDispatch: ({ controller }) => controller.disabled('scope')
  });
  await controller.saved(exchange);
  assert.equal(state.sent, 1);
  assert.equal(state.requests.filter((command) => command === 'dispatch').length, 1);
});
