const test = require('node:test');
const assert = require('node:assert/strict');

const protocol = require('../browser-extension/content-compaction');
const contentDom = require('../browser-extension/content-dom');
const { createCompactionWorkflow } = require('../browser-extension/content-compaction-workflow');
const { createAutosaveController } = require('../browser-extension/content-autosave');

const SOURCE_EXPORT_TEXT = [
  'Below is the context from a previous conversation.',
  '',
  'Chat title: Source chat',
  '',
  'Messages:',
  '',
  '[1] Me',
  'Source user message that must be sent to the provider.',
  '',
  '[2] ChatGPT',
  'Source assistant response that must also be sent.'
].join('\n');

function memory(objective = 'Local Chat handoff snapshot.') {
  return {
    objective,
    constraints: [],
    decisions: [],
    facts: [],
    completed: [],
    openIssues: [],
    nextActions: [],
    corrections: []
  };
}

function responseText(requestId, objective) {
  return [
    protocol.RESPONSE_START_V2,
    JSON.stringify({ protocol: protocol.COMPACTION_PROTOCOL, version: 2, requestId, memory: memory(objective) }),
    protocol.RESPONSE_END_V2
  ].join('\n');
}

function planFor(requestId, extra = {}) {
  return {
    protocolVersion: 2,
    requestId,
    planId: 'plan:test-workflow',
    status: 'ready',
    expiresAt: new Date(Date.now() + 60000).toISOString(),
    coverageEnd: 2,
    summaryTargetTokens: 2701,
    previousMemory: null,
    nextBatch: {
      startIndex: 0,
      endNumber: 2,
      messages: [
        { sender: 'me', text: 'Source user message that must be sent to the provider.' },
        { sender: 'bot', text: 'Source assistant response that must also be sent.' }
      ]
    },
    ...extra
  };
}

function fakeContainer(sender, text) {
  const attributes = new Map();
  const classes = new Set();
  return {
    sender,
    text,
    attributes,
    classes,
    hasAttribute(name) {
      return attributes.has(name);
    },
    setAttribute(name, value) {
      attributes.set(name, value);
    },
    removeAttribute(name) {
      attributes.delete(name);
    },
    classList: {
      add(value) {
        classes.add(value);
      }
    }
  };
}

function createHarness(options = {}) {
  const requestId = options.requestId || 'compact:req:workflow-001';
  const workflowProtocol = {
    ...protocol,
    createCompactionRequestId: () => requestId
  };
  const stateChanges = [];
  const runtimeMessages = [];
  const toasts = [];
  const requestContainer = fakeContainer('me', '');
  const responseContainer = fakeContainer('bot', '');
  const containers = Array.isArray(options.initialContainers) ? [...options.initialContainers] : [];
  let target = { sessionId: 'chat_1700000000000_11111111', sessionTitle: 'Source chat' };
  let pageIdentity = 'https://chatgpt.com/c/source';
  let composerText = '';
  let sent = false;
  const prompts = [];
  let activeSessionUpdate = null;
  let refreshCount = 0;

  const workflow = createCompactionWorkflow(
    {
      protocol: workflowProtocol,
      providerInfo: () => ({ name: 'ChatGPT', key: 'chatgpt' }),
      currentLocalChatTarget: () => target,
      currentPageIdentity: () => pageIdentity,
      checkComposer: options.checkComposer || (() => {}),
      confirmRun: options.confirmRun,
      loadPreferences: options.loadPreferences,
      getProviderBudget: options.getProviderBudget,
      currentDocument: options.currentDocument,
      insertPrompt: async (text) => {
        composerText = text;
        await options.insertGate;
      },
      findComposerContainer: () => ({ id: 'composer' }),
      findSendButtonNear: () => ({
        isConnected: true,
        click() {
          sent = true;
          const request = prompts.length ? fakeContainer('me', '') : requestContainer;
          const reply = prompts.length ? fakeContainer('bot', '') : responseContainer;
          prompts.push(composerText);
          request.text = composerText;
          containers.push(request);
          if (options.response !== false) {
            reply.text = options.reply?.(prompts.length) || options.responseText || responseText(requestId);
            containers.push(reply);
          }
          options.afterSend?.({
            setPageIdentity(value) {
              pageIdentity = value;
            },
            setTarget(value) {
              target = value;
            }
          });
        }
      }),
      isDisabledControl: () => false,
      messageContainers: () => containers,
      visibleMessageContainers: () =>
        containers.filter(
          (container) =>
            !container.classes.has('hidden-for-test') &&
            !(options.hideMarkedTurnsFromVisible && container.attributes.has('data-local-chat-compaction-turn'))
        ),
      inferSender: (container) => container.sender,
      extractMessageTextFallback: (container) => container.text,
      cleanExtractedMessageText: contentDom.cleanExtractedMessageText,
      shouldSkipExtractedMessageText: contentDom.shouldSkipExtractedMessageText,
      hasStreamingMarker: (container) => Boolean(options.hasStreamingMarker?.(container)),
      isTransientAssistantStatusText: contentDom.isTransientAssistantStatusText,
      hasVisibleGenerationStopControl: () => Boolean(options.hasVisibleGenerationStopControl?.()),
      hasMessageCompletionCopyControl: (container) =>
        options.hasMessageCompletionCopyControl
          ? Boolean(options.hasMessageCompletionCopyControl(container))
          : container.sender === 'bot',
      sendRuntimeMessage: async (message) => {
        runtimeMessages.push(message);
        options.onRuntimeMessage?.(message);
        const override = options.runtime?.(message);
        if (override) return override;
        if (message.type === 'CHECK_LOCAL_CHAT_APP') return { ok: true, active: target };
        if (message.type === 'PLAN_LOCAL_CHAT_COMPACTION')
          return { ok: true, plan: options.plan || planFor(requestId) };
        if (message.type === 'UPSERT_LOCAL_CHAT_COMPACTION') {
          options.afterPersist?.({
            setPageIdentity(value) {
              pageIdentity = value;
            },
            setTarget(value) {
              target = value;
            }
          });
          return {
            ok: true,
            sessionId: 'chat_1700000000000_22222222',
            sessionTitle: 'Source chat (compacted)',
            session: {
              id: 'chat_1700000000000_22222222',
              title: 'Source chat (compacted)',
              kind: 'compacted',
              parentSessionId: target.sessionId
            }
          };
        }
        if (message.type === 'SET_ACTIVE_LOCAL_CHAT_SESSION') {
          return {
            ok: true,
            sessionId: message.payload.sessionId,
            sessionTitle: 'Source chat (compacted)'
          };
        }
        throw new Error(`Unexpected runtime message: ${message.type}`);
      },
      setActiveSession: (value) => {
        activeSessionUpdate = value;
        target = { sessionId: value.sessionId, sessionTitle: value.session?.title || 'Compacted chat' };
      },
      refreshSidebar: () => {
        refreshCount += 1;
      },
      showToast: (message, isError) => toasts.push({ message, isError: Boolean(isError) }),
      sleep: options.sleep
        ? (ms) => options.sleep(ms, { requestContainer, responseContainer, containers })
        : async () => {},
      onStateChange: (value) => stateChanges.push(value.phase)
    },
    {
      sendButtonTimeoutMs: options.sendButtonTimeoutMs ?? 50,
      responseTimeoutMs: options.responseTimeoutMs ?? 50,
      responseHardTimeoutMs: options.responseHardTimeoutMs ?? 500,
      responsePollMs: options.responsePollMs ?? 0,
      responseStableMs: options.responseStableMs ?? 0
    }
  );

  return {
    workflow,
    requestId,
    requestContainer,
    responseContainer,
    runtimeMessages,
    prompts,
    stateChanges,
    toasts,
    get composerText() {
      return composerText;
    },
    get sent() {
      return sent;
    },
    get activeSessionUpdate() {
      return activeSessionUpdate;
    },
    get refreshCount() {
      return refreshCount;
    }
  };
}

test('Compact workflow sends the protocol prompt, persists the response, and activates the compacted child', async () => {
  const harness = createHarness();
  const result = await harness.workflow.startCompaction();

  assert.equal(harness.sent, true);
  assert.equal(protocol.isCompactionRequestText(harness.composerText), true);
  assert.match(harness.composerText, new RegExp(harness.requestId.replaceAll(':', '\\:')));
  assert.match(harness.composerText, /Source user message that must be sent to the provider\./);
  assert.match(harness.composerText, /Source assistant response that must also be sent\./);
  assert.deepEqual(
    harness.runtimeMessages.map((message) => message.type),
    ['PLAN_LOCAL_CHAT_COMPACTION', 'UPSERT_LOCAL_CHAT_COMPACTION', 'SET_ACTIVE_LOCAL_CHAT_SESSION']
  );
  assert.deepEqual(harness.runtimeMessages[0].payload, {
    sessionId: 'chat_1700000000000_11111111',
    requestId: harness.requestId,
    providerKey: 'chatgpt'
  });
  assert.deepEqual(harness.runtimeMessages[1].payload, {
    sessionId: 'chat_1700000000000_11111111',
    requestId: harness.requestId,
    planId: 'plan:test-workflow',
    memory: memory(),
    providerKey: 'chatgpt'
  });
  assert.equal(harness.runtimeMessages[2].payload.sessionId, 'chat_1700000000000_22222222');
  assert.equal(result.sessionId, 'chat_1700000000000_22222222');
  assert.equal(harness.activeSessionUpdate.sessionId, result.sessionId);
  assert.equal(harness.refreshCount, 1);
  assert.deepEqual(harness.stateChanges, [
    'loading-source',
    'sending-request',
    'waiting-response',
    'validating',
    'persisting',
    'activating',
    'complete'
  ]);
  assert.equal(harness.requestContainer.attributes.get('data-local-chat-compaction-turn'), 'request');
  assert.equal(harness.responseContainer.attributes.get('data-local-chat-compaction-turn'), 'response');
  assert.equal(harness.toasts.at(-1).isError, false);
});

test('Plain, stale and legacy replies cannot satisfy a V2 request', async () => {
  for (const reply of [
    'Plain message',
    responseText('handoff:req:wrong-ID'),
    [protocol.RESPONSE_START, '{}', protocol.RESPONSE_END].join('\n')
  ]) {
    const harness = createHarness({
      responseText: reply,
      initialContainers: [fakeContainer('bot', responseText('compact:req:workflow-001'))]
    });
    await assert.rejects(harness.workflow.startCompaction(), /marker|does not match|version/i);
    assert.equal(harness.runtimeMessages.length, 1);
  }
});

test('Compact workflow keeps tracking an associated response after hiding it from visible message discovery', async () => {
  const plainReply = 'Plain handoff response that remains trackable after the provider turn is hidden.';
  const harness = createHarness({
    responseText: responseText('compact:req:workflow-001', plainReply),
    hideMarkedTurnsFromVisible: true,
    responseStableMs: 5,
    responsePollMs: 1,
    responseTimeoutMs: 100,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(ms, 1)))
  });

  const result = await harness.workflow.startCompaction();

  assert.equal(result.ok, true);
  assert.equal(harness.runtimeMessages[1].payload.memory.objective, plainReply);
  assert.equal(harness.responseContainer.attributes.get('data-local-chat-compaction-turn'), 'response');
});

test('Compact workflow rejects malformed matching provider responses without persisting them', async () => {
  const requestId = 'compact:req:workflow-bad';
  const harness = createHarness({
    requestId,
    responseText: [protocol.RESPONSE_START_V2, '{bad json', protocol.RESPONSE_END_V2].join('\n') + `\n${requestId}`
  });

  await assert.rejects(() => harness.workflow.startCompaction(), /text outside|invalid json|incomplete|missing/i);
  assert.deepEqual(
    harness.runtimeMessages.map((message) => message.type),
    ['PLAN_LOCAL_CHAT_COMPACTION']
  );
  assert.equal(harness.workflow.getState().phase, 'error');
  assert.equal(harness.toasts.at(-1).isError, true);
});

test('Compact workflow stops if the provider conversation changes while waiting', async () => {
  const harness = createHarness({
    response: false,
    afterSend({ setPageIdentity }) {
      setPageIdentity('https://chatgpt.com/c/another-chat');
    }
  });

  await assert.rejects(() => harness.workflow.startCompaction(), /provider conversation changed/i);
  assert.deepEqual(
    harness.runtimeMessages.map((message) => message.type),
    ['PLAN_LOCAL_CHAT_COMPACTION']
  );
});

test('Compact workflow does not steal activation if the user switches local sessions during persistence', async () => {
  const harness = createHarness({
    afterPersist({ setTarget }) {
      setTarget({ sessionId: 'chat_1700000000000_99999999', sessionTitle: 'Another local chat' });
    }
  });

  await assert.rejects(() => harness.workflow.startCompaction(), /active Local Chat session changed/i);
  assert.deepEqual(
    harness.runtimeMessages.map((message) => message.type),
    ['PLAN_LOCAL_CHAT_COMPACTION', 'UPSERT_LOCAL_CHAT_COMPACTION']
  );
});

test('Compact sends exactly the planned batch, previous structured memory and target', async () => {
  const plan = planFor('compact:req:workflow-001', { previousMemory: memory('Prior <memory>') });
  const harness = createHarness({ plan });
  await harness.workflow.startCompaction();
  assert.equal(harness.composerText, protocol.buildCompactionPromptV2({ ...plan, messages: plan.nextBatch.messages }));
});

test('Compact workflow does not persist while the provider response is still streaming', async () => {
  let streaming = true;
  let persistedWhileStreaming = false;
  let responsePolls = 0;
  const harness = createHarness({
    hasStreamingMarker: (container) => container.sender === 'bot' && streaming,
    responseStableMs: 0,
    responsePollMs: 0,
    sleep: async () => {
      responsePolls += 1;
      if (responsePolls >= 1) streaming = false;
    },
    onRuntimeMessage(message) {
      if (message.type === 'UPSERT_LOCAL_CHAT_COMPACTION' && streaming) persistedWhileStreaming = true;
    }
  });

  const result = await harness.workflow.startCompaction();

  assert.equal(result.ok, true);
  assert.equal(persistedWhileStreaming, false);
  assert.equal(streaming, false);
});

test('Compact workflow ignores ChatGPT Thinking status until the real assistant response arrives', async () => {
  const requestId = 'compact:req:workflow-thinking';
  let sleepCount = 0;
  const finalResponse = responseText(requestId, 'Finished handoff after thinking status.');
  const harness = createHarness({
    requestId,
    responseText: 'ChatGPT said:\nThinking',
    responseStableMs: 0,
    responsePollMs: 0,
    responseTimeoutMs: 100,
    sleep: async (_ms, { responseContainer }) => {
      sleepCount += 1;
      if (sleepCount >= 1) responseContainer.text = finalResponse;
    }
  });

  const result = await harness.workflow.startCompaction();

  assert.equal(result.ok, true);
  assert.ok(sleepCount >= 1);
  assert.equal(harness.runtimeMessages[1].type, 'UPSERT_LOCAL_CHAT_COMPACTION');
  assert.equal(harness.runtimeMessages[1].payload.memory.objective, 'Finished handoff after thinking status.');
  assert.notEqual(harness.runtimeMessages[1].payload.memory.objective, 'Thinking');
});

test('Compact workflow refreshes the inactivity deadline while a long provider generation is active', async () => {
  let generating = false;
  let sleepCount = 0;
  const harness = createHarness({
    hasVisibleGenerationStopControl: () => generating,
    afterSend() {
      generating = true;
    },
    responseStableMs: 0,
    responsePollMs: 1,
    responseTimeoutMs: 5,
    responseHardTimeoutMs: 200,
    sleep: async () => {
      sleepCount += 1;
      await new Promise((resolve) => setTimeout(resolve, 6));
      if (sleepCount >= 3) generating = false;
    }
  });

  const result = await harness.workflow.startCompaction();

  assert.equal(result.ok, true);
  assert.ok(sleepCount >= 3);
  assert.equal(harness.runtimeMessages[1].type, 'UPSERT_LOCAL_CHAT_COMPACTION');
});

test('Compact workflow waits while the provider exposes a generation stop control', async () => {
  let generating = false;
  let persistedWhileGenerating = false;
  let sleepCount = 0;
  const harness = createHarness({
    hasVisibleGenerationStopControl: () => generating,
    afterSend() {
      generating = true;
    },
    responseStableMs: 0,
    responsePollMs: 0,
    responseTimeoutMs: 100,
    sleep: async () => {
      sleepCount += 1;
      if (sleepCount >= 1) generating = false;
    },
    onRuntimeMessage(message) {
      if (message.type === 'UPSERT_LOCAL_CHAT_COMPACTION' && generating) persistedWhileGenerating = true;
    }
  });

  const result = await harness.workflow.startCompaction();

  assert.equal(result.ok, true);
  assert.equal(persistedWhileGenerating, false);
  assert.equal(generating, false);
});

test('Compact workflow waits for the final message Copy control before persisting or hiding the response', async () => {
  const requestId = 'compact:req:workflow-copy-ready';
  let copyReady = false;
  let sleepCount = 0;
  let persistedBeforeCopy = false;
  const partial =
    'I’m reading the latest portion of the full export so the handoff captures the newest fixes and unresolved state, not just the truncated preview.';
  const finalResponse = responseText(requestId, 'Finished handoff after the provider exposed Copy.');
  const harness = createHarness({
    requestId,
    responseText: partial,
    hasMessageCompletionCopyControl: (container) => container.sender === 'bot' && copyReady,
    responseStableMs: 0,
    responsePollMs: 0,
    responseTimeoutMs: 100,
    sleep: async (_ms, { responseContainer }) => {
      sleepCount += 1;
      assert.equal(responseContainer.attributes.get('data-local-chat-compaction-turn'), undefined);
      assert.equal(responseContainer.attributes.get('data-local-chat-compaction-pending-response'), 'true');
      assert.equal(responseContainer.classes.has('local-chat-compaction-protocol-turn'), false);
      if (sleepCount >= 1) {
        responseContainer.text = finalResponse;
        copyReady = true;
      }
    },
    onRuntimeMessage(message) {
      if (message.type === 'UPSERT_LOCAL_CHAT_COMPACTION' && !copyReady) persistedBeforeCopy = true;
    }
  });

  const result = await harness.workflow.startCompaction();

  assert.equal(result.ok, true);
  assert.ok(sleepCount >= 1);
  assert.equal(persistedBeforeCopy, false);
  assert.equal(
    harness.runtimeMessages[1].payload.memory.objective,
    'Finished handoff after the provider exposed Copy.'
  );
  assert.equal(harness.responseContainer.attributes.get('data-local-chat-compaction-pending-response'), undefined);
  assert.equal(harness.responseContainer.attributes.get('data-local-chat-compaction-turn'), 'response');
});

test('Compact workflow refuses a second concurrent compaction request', async () => {
  let releaseComposer;
  const composerGate = new Promise((resolve) => {
    releaseComposer = resolve;
  });
  const { workflow } = createHarness({ insertGate: composerGate });
  const first = workflow.startCompaction();
  await assert.rejects(() => workflow.startCompaction(), /already in progress/i);
  releaseComposer();
  assert.equal((await first).ok, true);
  assert.equal(workflow.isRunning(), false);
});

test('autosave skips structured compaction request and response turns', async () => {
  let sendCount = 0;
  const requestId = 'compact:req:autosave-001';
  const requestText = protocol.buildCompactionPrompt({ requestId, sourceConversation: SOURCE_EXPORT_TEXT });
  const response = responseText(requestId);
  const button = { textContent: 'Save local', disabled: false, dataset: {} };
  let extracted = requestText;

  const controller = createAutosaveController({
    normalizeText: (value) => String(value || '').trim(),
    providerInfo: () => ({ name: 'ChatGPT', key: 'chatgpt' }),
    inferSender: () => 'me',
    extractMessageText: async () => extracted,
    cleanExtractedMessageText: (value) => String(value || '').trim(),
    isCompactionProtocolText: (text) =>
      protocol.isCompactionRequestText(text) || protocol.isCompactionResponseText(text),
    sendLocalChatMessage: async () => {
      sendCount += 1;
      return { sessionTitle: 'Should not happen' };
    }
  });

  const requestResult = await controller.saveContainer({}, button);
  assert.equal(requestResult.reason, 'compaction-protocol');
  assert.equal(sendCount, 0);

  extracted = response;
  const responseResult = await controller.saveContainer({}, button);
  assert.equal(responseResult.reason, 'compaction-protocol');
  assert.equal(sendCount, 0);
});

test('extension wiring exposes Compact and hides protocol turns from extension capture UI', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = path.resolve(__dirname, '..');
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'browser-extension/manifest.json'), 'utf8'));
  const scripts = manifest.content_scripts[0].js;
  const workflowIndex = scripts.indexOf('content-compaction-workflow.js');
  const bootstrapIndex = scripts.indexOf('content.js');

  assert.ok(workflowIndex >= 0);
  assert.ok(workflowIndex < bootstrapIndex);

  const sidebar = fs.readFileSync(path.join(root, 'browser-extension/content-sidebar.js'), 'utf8');
  const runtime = fs.readFileSync(path.join(root, 'browser-extension/content-runtime.js'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'browser-extension/content.css'), 'utf8');
  const bootstrap = fs.readFileSync(path.join(root, 'browser-extension/content.js'), 'utf8');

  assert.match(sidebar, /data-local-sidebar-compact/);
  assert.match(runtime, /shouldHideMessageSaveTarget/);
  assert.match(css, /data-local-chat-compaction-turn/);
  assert.match(css, /display:\s*none\s*!important/);
  assert.match(bootstrap, /isCompactionProtocolText/);
  assert.match(bootstrap, /UPSERT_LOCAL_CHAT_COMPACTION|createCompactionWorkflow/);
});

test('outgoing autosave queue ignores a compaction protocol prompt before arming assistant capture', async () => {
  let sendCount = 0;
  let removedEmptyButtons = 0;
  const requestText = protocol.buildCompactionPrompt({
    requestId: 'compact:req:queue-001',
    sourceConversation: SOURCE_EXPORT_TEXT
  });
  const controller = createAutosaveController(
    {
      normalizeText: (value) => String(value || '').trim(),
      providerInfo: () => ({ name: 'ChatGPT', key: 'chatgpt' }),
      currentLocalChatTarget: () => ({ sessionId: 'chat_1700000000000_11111111' }),
      isAutoSendEnabled: () => true,
      isCompactionProtocolText: (text) =>
        protocol.isCompactionRequestText(text) || protocol.isCompactionResponseText(text),
      sendLocalChatMessage: async () => {
        sendCount += 1;
        return { ok: true };
      },
      removeEmptyChatOnlyButtons: () => {
        removedEmptyButtons += 1;
      }
    },
    { outgoingAutoSaveDelayMs: 0 }
  );

  controller.queueOutgoingPromptSave(requestText, 'send-button');
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(sendCount, 0);
  assert.equal(removedEmptyButtons, 1);
});

test('Compact workflow can be cancelled before persistence and reports a terminal cancelled state', async () => {
  let releaseComposer;
  const composerGate = new Promise((resolve) => {
    releaseComposer = resolve;
  });
  const { workflow, stateChanges, toasts } = createHarness({
    requestId: 'compact:req:cancel-001',
    insertGate: composerGate
  });
  const pending = workflow.startCompaction();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(workflow.getState().phase, 'sending-request');
  assert.equal(workflow.getState().cancellable, true);
  assert.equal(workflow.cancelCompaction(), true);
  assert.equal(workflow.getState().phase, 'cancelling');
  assert.equal(workflow.cancelCompaction(), false);

  releaseComposer();
  const result = await pending;

  assert.deepEqual(result, {
    ok: false,
    cancelled: true,
    requestId: 'compact:req:cancel-001',
    sessionId: 'chat_1700000000000_11111111'
  });
  assert.equal(workflow.getState().phase, 'cancelled');
  assert.equal(workflow.getState().running, false);
  assert.equal(workflow.getState().cancellable, false);
  assert.deepEqual(stateChanges, ['loading-source', 'sending-request', 'cancelling', 'cancelled']);
  assert.deepEqual(toasts, [{ message: 'Compaction cancelled.', isError: false }]);
});

test('Compact workflow status can be cleared only after the workflow is terminal', async () => {
  const harness = createHarness();
  const result = await harness.workflow.startCompaction();
  assert.equal(result.ok, true);
  assert.equal(harness.workflow.getState().phase, 'complete');
  assert.equal(harness.workflow.clearStatus(), true);
  assert.deepEqual(harness.workflow.getState(), {
    phase: 'idle',
    requestId: '',
    sessionId: '',
    error: '',
    running: false,
    cancellable: false
  });
});

test('Compact never sends a full export to an incompatible server', async () => {
  const harness = createHarness({ plan: { status: 'ready' } });
  await assert.rejects(harness.workflow.startCompaction(), /update/i);
  assert.equal(harness.sent, false);
});

test('no-op, expired plans and changed documents never send', async () => {
  const id = 'compact:req:workflow-001';
  const empty = createHarness({ plan: planFor(id, { status: 'noop', nextBatch: null }) });
  assert.equal((await empty.workflow.startCompaction()).noop, true);
  assert.equal(empty.sent, false);
  for (const options of [
    { plan: planFor(id, { expiresAt: new Date(0).toISOString() }) },
    { currentDocument: () => ({}) }
  ]) {
    const h = createHarness(options);
    await assert.rejects(h.workflow.startCompaction(), /expired|changed/i);
    assert.equal(h.sent, false);
  }
});

test('multi-request workflow asks first, stages cumulative memory and never saves a failed second batch', async () => {
  for (const mode of ['cancel', 'fail', 'finish']) {
    const plan = planFor('compact:req:workflow-001', { coverageEnd: 3 });
    const next = planFor('handoff:req:second', {
      ...plan,
      requestId: 'handoff:req:second',
      previousMemory: memory(),
      nextBatch: { startIndex: 2, endNumber: 3, messages: [{ sender: 'me', text: 'New message' }] }
    });
    let notice;
    const h = createHarness({
      plan,
      confirmRun: (text) => {
        notice = text;
        return mode !== 'cancel';
      },
      runtime: ({ type }) => type === 'NEXT_LOCAL_CHAT_COMPACTION' && { ok: true, plan: next },
      reply: (n) => n === 2 && (mode === 'finish' ? responseText(next.requestId) : 'invalid')
    });
    const pending = h.workflow.startCompaction();
    if (mode === 'fail') await assert.rejects(pending, /marker/i);
    else assert.equal((await pending).ok, mode === 'finish');
    assert.match(notice, /1–3.*ChatGPT.*2 request/);
    assert.equal(h.prompts.length, mode === 'cancel' ? 0 : 2);
    if (h.prompts.length) {
      assert.match(h.prompts[1], /Local Chat handoff snapshot/);
      assert.doesNotMatch(h.prompts[1], /Source user message/);
    }
    assert.equal(
      h.runtimeMessages.filter((m) => m.type === 'UPSERT_LOCAL_CHAT_COMPACTION').length,
      mode === 'finish' ? 1 : 0
    );
  }
});

test('uncertain persistence retries the identical PUT without resending to the provider', async () => {
  let lost = true;
  const h = createHarness({
    runtime: ({ type }) => {
      if (type === 'UPSERT_LOCAL_CHAT_COMPACTION' && lost) {
        lost = false;
        throw new Error('Connection lost');
      }
    }
  });
  await h.workflow.startCompaction();
  assert.deepEqual(h.runtimeMessages[1], h.runtimeMessages[2]);
  assert.equal(h.prompts.length, 1);
});

test('stale commit replans but requires confirmation before sending again', async () => {
  const h = createHarness({
    runtime: ({ type }) => type === 'UPSERT_LOCAL_CHAT_COMPACTION' && { ok: false, action: 'replan' },
    confirmRun: () => false
  });
  assert.equal((await h.workflow.startCompaction()).cancelled, true);
  assert.equal(h.prompts.length, 1);
  assert.equal(h.runtimeMessages.at(-1).type, 'PLAN_LOCAL_CHAT_COMPACTION');
});

test('segmented Copy followed by resumed generation persists only the newest stable response', async () => {
  let polls = 0;
  const h = createHarness({
    responseStableMs: 5,
    responseTimeoutMs: 300,
    hasVisibleGenerationStopControl: () => polls === 1,
    sleep: async (_ms, { containers }) => {
      polls++;
      if (polls === 2) containers.push(fakeContainer('bot', responseText(h.requestId, 'Final segment')));
      await new Promise((resolve) => setTimeout(resolve, 6));
    }
  });
  await h.workflow.startCompaction();
  assert.equal(h.runtimeMessages[1].payload.memory.objective, 'Final segment');
  assert.ok(polls >= 3);
});

test('busy providers and a changed draft block sending', async () => {
  for (const options of [
    { hasVisibleGenerationStopControl: () => true },
    { initialContainers: [fakeContainer('bot', 'Thinking')] },
    {
      checkComposer: (prompt) => {
        if (prompt) throw new Error('Draft changed');
      }
    }
  ]) {
    const h = createHarness(options);
    await assert.rejects(h.workflow.startCompaction(), /finish|draft/i);
    assert.equal(h.sent, false);
  }
});

test('a different tab switching sessions during batch confirmation stops the first send', async () => {
  const h = createHarness({
    plan: planFor('compact:req:workflow-001', { coverageEnd: 3 }),
    confirmRun: () => true,
    runtime: ({ type }) => type === 'CHECK_LOCAL_CHAT_APP' && { ok: true, active: { sessionId: 'other' } }
  });
  await assert.rejects(h.workflow.startCompaction(), /session changed/i);
  assert.equal(h.sent, false);
});

test('archive rebuild confirms provider work even for one batch and sends no previous memory', async () => {
  let notice;
  const h = createHarness({
    confirmRun: (text) => {
      notice = text;
      return false;
    }
  });
  assert.equal((await h.workflow.startCompaction({ rebuild: true })).cancelled, true);
  assert.equal(h.runtimeMessages[0].payload.rebuildFromParent, true);
  assert.match(notice, /Rebuild from original archive.*1 request/);
  assert.equal(h.prompts.length, 0);
});

test('cancelling a multi-batch archive rebuild while staging prevents later sends and persistence', async () => {
  const plan = planFor('compact:req:workflow-001', { coverageEnd: 3 });
  const next = {
    ...plan,
    requestId: 'handoff:req:rebuild-second',
    previousMemory: memory(),
    nextBatch: { startIndex: 2, endNumber: 3, messages: [{ sender: 'me', text: 'Third message' }] }
  };
  let releaseStage;
  let stageStarted;
  const started = new Promise((resolve) => {
    stageStarted = resolve;
  });
  const stage = new Promise((resolve) => {
    releaseStage = resolve;
  });
  const h = createHarness({
    plan,
    confirmRun: () => true,
    runtime: ({ type }) => {
      if (type !== 'NEXT_LOCAL_CHAT_COMPACTION') return;
      stageStarted();
      return stage;
    }
  });
  const pending = h.workflow.startCompaction({ rebuild: true });
  await started;
  assert.equal(h.workflow.cancelCompaction(), true);
  releaseStage({ ok: true, plan: next });
  assert.equal((await pending).cancelled, true);
  assert.equal(h.prompts.length, 1);
  assert.ok(!h.runtimeMessages.some(({ type }) => type === 'UPSERT_LOCAL_CHAT_COMPACTION'));
});

test('guided Compact & Continue reuses the frozen configuration after a conflict and reconfirms', async () => {
  const { resolvePreferences } = require('../browser-extension/compaction-preferences');
  const override = { preset: 'research', focus: 'Preserve exact URLs.\nΔ' };
  const expected = resolvePreferences(override);
  const preview = { start: 1, end: 2, requestCount: 1, beforeTokens: 9000, afterTokens: 4000 };
  const estimates = { promptTokens: 550, outputTargetTokens: 3000, inputTokenLimit: 10000, retainedMessages: 1 };
  let budgetReads = 0;
  let planCount = 0;
  let putCount = 0;
  const notices = [];
  const harness = createHarness({
    loadPreferences: () => assert.fail('The explicit override takes precedence over saved defaults'),
    getProviderBudget: () => (++budgetReads === 1 ? 10000 : 5000),
    confirmRun: (message) => {
      notices.push(message);
      return true;
    },
    runtime: ({ type, payload }) => {
      if (type === 'PLAN_LOCAL_CHAT_COMPACTION') {
        planCount++;
        assert.deepEqual(payload.preferences, expected);
        assert.equal(payload.providerBudget, 10000);
        return {
          ok: true,
          plan: planFor(payload.requestId, {
            settings: expected,
            providerBudget: 10000,
            summaryTargetTokens: 3000,
            preview,
            estimates
          })
        };
      }
      if (type === 'UPSERT_LOCAL_CHAT_COMPACTION' && ++putCount === 1) {
        override.focus = 'Wrong conversation';
        override.preset = 'aggressive';
        return { ok: false, action: 'replan', error: 'Compaction base changed.' };
      }
      return null;
    }
  });

  const result = await harness.workflow.startCompaction({ fresh: true, preferences: override });
  assert.equal(result.ok, true);
  assert.equal(budgetReads, 1);
  assert.equal(planCount, 2);
  assert.equal(notices.length, 2);
  assert.match(notices[1], /archive changed[\s\S]*Preserve exact URLs/i);
  assert.equal(harness.prompts.length, 2);
  for (const prompt of harness.prompts) {
    assert.match(prompt, /Preserve exact URLs/);
    assert.doesNotMatch(prompt, /Wrong conversation/);
  }
  assert.equal(
    harness.runtimeMessages.some(({ type }) => type === 'SET_ACTIVE_LOCAL_CHAT_SESSION'),
    false
  );
});

test('a modified or outdated configured plan cannot reach the provider', async () => {
  const harness = createHarness({
    loadPreferences: () => ({ preset: 'detailed' }),
    plan: planFor('compact:req:workflow-001')
  });
  await assert.rejects(harness.workflow.startCompaction(), /settings did not match/);
  assert.equal(harness.sent, false);
});

function automaticHarness(options = {}) {
  const { resolvePreferences } = require('../browser-extension/compaction-preferences');
  const requestId = 'compact:req:workflow-001';
  const parent = 'chat_1700000000000_11111111';
  const providerBudget = 30000;
  const plan = planFor(requestId, {
    parentSessionId: parent,
    settings: resolvePreferences({ preset: 'programming' }),
    providerBudget,
    summaryTargetTokens: 3000,
    preview: { start: 1, end: 2, requestCount: 1 },
    estimates: { promptTokens: 600, outputTargetTokens: 3000, inputTokenLimit: 30000, retainedMessages: 2 },
    ...options.plan
  });
  const authorization = [];
  const harness = createHarness({
    ...options,
    plan,
    confirmRun() {
      throw new Error('Automatic Compact unexpectedly requested manual confirmation.');
    }
  });
  const run = {
    budget: providerBudget,
    parent,
    check() {},
    checkCapacity() {},
    captureComposer() {},
    trackUndo() {},
    countdown: async () => {},
    async authorize(command) {
      authorization.push(command);
      return options.authorize?.(harness, command);
    }
  };
  return { ...harness, authorization, run, plan };
}

test('automatic mode uses saved preferences, rejects one-run focus and cannot rebuild or continue', async () => {
  const h = automaticHarness();
  const result = await h.workflow.startCompaction({
    automatic: h.run,
    fresh: true,
    rebuild: true,
    preferences: { preset: 'programming', focus: 'Private manual focus' }
  });
  assert.equal(result.ok, true);
  assert.equal(h.prompts.length, 1);
  assert.ok(protocol.isCompactionRequestText(h.prompts[0]));
  assert.doesNotMatch(h.prompts[0], /Private manual focus/);
  assert.deepEqual(h.authorization, ['dispatch', 'commit']);
  assert.deepEqual(
    h.runtimeMessages.map(({ type }) => type),
    ['PLAN_LOCAL_CHAT_COMPACTION', 'UPSERT_LOCAL_CHAT_COMPACTION', 'SET_ACTIVE_LOCAL_CHAT_SESSION']
  );
  assert.equal(h.runtimeMessages[0].payload.rebuildFromParent, undefined);
});

test('exceptional automatic plans stop before provider submission', async () => {
  for (const plan of [{ willPruneCheckpoint: true }, { rebuildRequired: true }]) {
    const h = automaticHarness({ plan });
    await assert.rejects(
      h.workflow.startCompaction({ automatic: h.run, preferences: { preset: 'programming' } }),
      /manual review/
    );
    assert.equal(h.prompts.length, 0);
  }
});

test('automatic cancel immediately before the click sends nothing', async () => {
  const h = automaticHarness({ authorize: async ({ workflow }) => workflow.cancelCompaction() });
  const result = await h.workflow.startCompaction({ automatic: h.run, preferences: { preset: 'programming' } });
  assert.equal(result.cancelled, true);
  assert.equal(h.prompts.length, 0);
});

test('automatic timeout, malformed output, or failed persistence never sends another provider request', async () => {
  for (const options of [
    { response: false, responseTimeoutMs: 1, sleep: () => new Promise((resolve) => setTimeout(resolve, 1)) },
    { responseText: 'Provider refusal' },
    { runtime: ({ type }) => type === 'UPSERT_LOCAL_CHAT_COMPACTION' && { ok: false, action: 'replan' } }
  ]) {
    const h = automaticHarness(options);
    await assert.rejects(h.workflow.startCompaction({ automatic: h.run, preferences: { preset: 'programming' } }));
    assert.equal(h.prompts.length, 1);
    assert.equal(h.runtimeMessages.filter(({ type }) => type === 'PLAN_LOCAL_CHAT_COMPACTION').length, 1);
    assert.ok(!h.runtimeMessages.some(({ type }) => type === 'SET_ACTIVE_LOCAL_CHAT_SESSION'));
  }
});

test('a reduced budget at the second automatic batch preserves the last committed memory', async () => {
  let next;
  let dispatches = 0;
  const h = automaticHarness({
    plan: { coverageEnd: 3 },
    runtime: ({ type }) => type === 'NEXT_LOCAL_CHAT_COMPACTION' && { ok: true, plan: next },
    authorize: async (_harness, command) => {
      if (command === 'dispatch' && ++dispatches === 2) throw new Error('Current budget is insufficient.');
    }
  });
  next = {
    ...h.plan,
    requestId: 'handoff:req:second',
    previousMemory: memory(),
    nextBatch: { startIndex: 2, endNumber: 3, messages: [{ sender: 'me', text: 'Next archived message.' }] }
  };
  await assert.rejects(
    h.workflow.startCompaction({ automatic: h.run, preferences: { preset: 'programming' } }),
    /budget is insufficient/
  );
  assert.deepEqual(h.authorization, ['dispatch', 'dispatch']);
  assert.equal(h.prompts.length, 1);
  assert.ok(!h.runtimeMessages.some(({ type }) => type === 'UPSERT_LOCAL_CHAT_COMPACTION'));
});
