'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { JSDOM } = require('jsdom');
const { providerConversationIdentity } = require('../browser-extension/content-providers');
const dom = require('../browser-extension/content-dom');
const protocol = require('../browser-extension/content-compaction');
const { planAutomaticCompaction } = require('../src/server/services/compaction-plan-service');
const { resolvePreferences } = require('../browser-extension/compaction-preferences');
const { createCompactionWorkflow } = require('../browser-extension/content-compaction-workflow');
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
  if (options.liveWindow) {
    dom.messageExtractionSource(turns[1], 'bot').textContent += ' ab'.repeat(
      Math.floor((options.liveWindow * 0.35 * 4) / 3)
    );
  }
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
  const plan = {
    estimates: { promptTokens: options.malformedEstimate ? undefined : 20 },
    summaryTargetTokens: 2000,
    automaticCapacity: { totalTokens: 2276, followUpTokens: 0 }
  };
  let controller;
  let cancelled = false;
  const mockWorkflow = {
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
            automatic.markDispatched();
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
  const wireTurns = [];
  const trigger = (hook) => options[hook]?.({ controller, state, input });
  const settings = resolvePreferences({ preset: 'programming' });
  const requestId = 'handoff:req:integration-1';
  const nextRequestId = 'handoff:req:integration-2';
  const capacity = {
    requestCount: options.secondBatch ? 2 : 1,
    totalTokens: options.secondBatch ? 16512 : 8256,
    followUpTokens: options.secondBatch ? 8256 : 0
  };
  const firstBatch = {
    protocolVersion: 2,
    requestId,
    settings,
    planId: 'plan:integration',
    expiresAt: new Date(60000).toISOString(),
    status: 'ready',
    parentSessionId: 'parent',
    providerBudget: 20000,
    previousMemory: null,
    summaryTargetTokens: settings.summaryTargetTokens,
    coverageEnd: options.secondBatch ? 2 : 1,
    estimates: { promptTokens: 5000 },
    preview: { start: 1, end: options.secondBatch ? 2 : 1, requestCount: capacity.requestCount },
    automaticCapacity: capacity,
    nextBatch: { startIndex: 0, endNumber: 1, messages: [{ sender: 'me', text: 'Synthetic archive' }] }
  };
  function livePlan({ providerBudget, automaticObservedTokens }) {
    const messages = Array.from({ length: 32 }, (_, index) => ({
      id: 'synthetic-' + index,
      sender: index % 2 ? 'bot' : 'me',
      text: index + ' ' + 'data'.repeat(Math.floor(automaticObservedTokens / 32))
    }));
    const result = planAutomaticCompaction(messages, {
      requestId,
      settings,
      observed: automaticObservedTokens,
      budget: providerBudget
    });
    return {
      ...firstBatch,
      providerBudget,
      status: result.status,
      warning: result.warning,
      summaryTargetTokens: result.estimates.outputTargetTokens,
      coverageEnd: result.retainedRange.startIndex,
      estimates: result.estimates,
      previousMemory: result.previousSummary.memory ?? null,
      nextBatch: result.batch,
      automaticCapacity: result.automaticCapacity
    };
  }
  const workflowTurns = () => [...wireTurns];
  const appendWireTurn = (sender, text) => {
    const element = window.document.createElement('div');
    element.dataset.sender = sender;
    element.textContent = text;
    wireTurns.push(element);
  };
  function checkComposer(expected = '') {
    if (state.protected || input.value !== expected) throw new Error('Composer changed.');
    return input;
  }
  const workflow = options.integrated
    ? createCompactionWorkflow(
        {
          protocol: { ...protocol, createCompactionRequestId: () => requestId },
          providerInfo: () => ({ key: 'chatgpt', name: 'ChatGPT' }),
          currentLocalChatTarget: () => ({ sessionId: 'parent' }),
          checkComposer,
          async insertPrompt(text) {
            input.value = text;
            state.inserted++;
            await trigger('onInsert');
            return () => {
              if (input.value === text) input.value = '';
            };
          },
          findComposerContainer: () => input,
          findSendButtonNear: () => ({
            isConnected: true,
            click() {
              appendWireTurn('me', input.value);
              const id = state.sent ? nextRequestId : requestId;
              input.value = '';
              state.sent++;
              const memory = {
                objective: 'Verified fixture memory',
                constraints: [],
                decisions: [],
                facts: [],
                completed: [],
                openIssues: [],
                nextActions: [],
                corrections: []
              };
              appendWireTurn(
                'bot',
                [
                  protocol.RESPONSE_START_V2,
                  JSON.stringify({ protocol: protocol.COMPACTION_PROTOCOL, version: 2, requestId: id, memory }),
                  protocol.RESPONSE_END_V2
                ].join('\n')
              );
            }
          }),
          messageContainers: workflowTurns,
          visibleMessageContainers: workflowTurns,
          inferSender: (turn) => turn.dataset.sender,
          extractMessageTextFallback: (turn) => turn.textContent,
          hasMessageCompletionCopyControl: () => true,
          async sendRuntimeMessage({ type, payload }) {
            state.requests.push(type);
            if (type === 'PLAN_LOCAL_CHAT_COMPACTION')
              return { ok: true, plan: options.liveWindow ? livePlan(payload) : firstBatch };
            if (type === 'NEXT_LOCAL_CHAT_COMPACTION') {
              await trigger('onStage');
              return {
                ok: true,
                plan: {
                  ...firstBatch,
                  requestId: nextRequestId,
                  nextBatch: {
                    startIndex: 1,
                    endNumber: 2,
                    messages: [{ sender: 'bot', text: 'Second archived message' }]
                  }
                }
              };
            }
            if (type === 'UPSERT_LOCAL_CHAT_COMPACTION') return { ok: true, sessionId: 'parent' };
            throw new Error(`Unexpected request ${type}`);
          },
          sleep: async (ms) => t.mock.timers.tick(ms)
        },
        { responseStableMs: 0 }
      )
    : mockWorkflow;
  controller = createController({
    target: () => ({ sessionId: state.sessions }),
    identity: () => providerConversationIdentity(window.location),
    turns: () => [...turns, ...wireTurns],
    role: (turn) => turn.dataset.sender || dom.inferSender(turn),
    text: (container, role) =>
      container.dataset.sender
        ? container.textContent
        : dom.extractMessageTextFallback(container, role, { ignoreSelection: true }),
    protocol: (_turn, _role, text) => protocol.isCompactionRequestText(text) || protocol.isCompactionResponseText(text),
    visible: () => state.visible,
    autosaveEnabled: () => true,
    protectedDraft: () => state.restored,
    conflict: () => state.conflict,
    saveInProgress: () => state.pendingSave,
    generating: () => state.generating,
    exchangeCurrent: () => state.expected,
    checkComposer,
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
          budget: options.liveWindow ? Math.floor(options.liveWindow * 0.85) : (options.budget ?? 20000),
          preferences: { preset: 'programming' },
          key: 'scope',
          parent: 'parent'
        };
      }
      if (command === 'disable' && options.onDisable) return options.onDisable();
      if (command === 'commit') return (await trigger('onCommit')) ?? { ok: true };
      if (command === 'dispatch') return trigger('onPermit') ?? { ok: true, deadline: Date.now() + 1000 };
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

test('Disable in the owner invalidates a pending permit before the worker acknowledges it', async (t) => {
  let finishDisable;
  let disable;
  const { controller, state, exchange } = fixture(t, 'chatgpt', {
    onDisable: () =>
      new Promise((resolve) => {
        finishDisable = resolve;
      }),
    async onPermit({ controller }) {
      disable = controller.settings('disable');
      await Promise.resolve();
      return { ok: true, deadline: Date.now() + 1000 };
    }
  });
  await controller.saved(exchange);
  assert.equal(state.sent, 0);
  assert.equal(state.outcome, 'cancelled');
  finishDisable({ ok: false });
  assert.equal((await disable).ok, false);
  await controller.saved(exchange);
  assert.equal(state.sent, 0);
});

for (const [phase, hook, sends] of [
  ['countdown', 'onTick', 0],
  ['insertion', 'onInsert', 0],
  ['authorization', 'onPermit', 0],
  ['validation', 'onCommit', 1],
  ['between batches', 'onStage', 1]
]) {
  test(`owning-tab Disable at ${phase} stops the real Compact workflow before acknowledgement`, async (t) => {
    let acknowledge;
    let disable;
    const { controller, state, exchange, input } = fixture(t, 'chatgpt', {
      integrated: true,
      secondBatch: phase === 'between batches',
      onDisable: () =>
        new Promise((resolve) => {
          acknowledge = resolve;
        }),
      [hook]({ controller }) {
        disable ??= controller.settings('disable');
        return { ok: true, deadline: Date.now() + 1000 };
      }
    });
    await controller.saved(exchange);
    assert.equal(state.sent, sends);
    assert.equal(state.outcome, 'cancelled');
    assert.equal(input.value, '');
    assert.equal(state.requests.includes('UPSERT_LOCAL_CHAT_COMPACTION'), false);
    acknowledge({ ok: true });
    assert.equal((await disable).ok, true);
  });
}

for (const liveWindow of [32000, 60000, 128000, 200000]) {
  test(`the real automatic workflow sends and commits a safe plan in a ${liveWindow} window`, async (t) => {
    const { controller, state, exchange } = fixture(t, 'chatgpt', { liveWindow, integrated: true });
    await controller.saved(exchange);
    assert.equal(state.sent, 1);
    assert.equal(state.requests.filter((request) => request === 'UPSERT_LOCAL_CHAT_COMPACTION').length, 1);
    assert.equal(state.outcome, 'complete');
  });
}

test('an absent prompt estimate fails closed before inserting an automatic request', async (t) => {
  const { controller, state, exchange } = fixture(t, 'chatgpt', { malformedEstimate: true });
  await assert.rejects(controller.saved(exchange), /insufficient estimated room/);
  assert.equal(state.inserted, 0);
  assert.equal(state.sent, 0);
});
