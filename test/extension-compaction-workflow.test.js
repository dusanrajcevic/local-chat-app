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

function responseText(requestId, compactedMessage = 'Local Chat handoff snapshot.') {
  return [
    protocol.RESPONSE_START,
    JSON.stringify({
      protocol: protocol.COMPACTION_PROTOCOL,
      version: protocol.COMPACTION_PROTOCOL_VERSION,
      requestId,
      handoffMessage: compactedMessage
    }),
    protocol.RESPONSE_END
  ].join('\n');
}

function fakeContainer(sender, text) {
  const attributes = new Map();
  const classes = new Set();
  return {
    sender,
    text,
    attributes,
    classes,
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
  let activeSessionUpdate = null;
  let refreshCount = 0;

  const workflow = createCompactionWorkflow(
    {
      protocol: workflowProtocol,
      providerInfo: () => ({ name: 'ChatGPT', key: 'chatgpt' }),
      currentLocalChatTarget: () => target,
      currentPageIdentity: () => pageIdentity,
      replaceComposerWithText: async (text) => {
        composerText = text;
      },
      findComposerContainer: () => ({ id: 'composer' }),
      findSendButtonNear: () => ({
        click() {
          sent = true;
          requestContainer.text = composerText;
          containers.push(requestContainer);
          if (options.response !== false) {
            responseContainer.text = options.responseText || responseText(requestId);
            containers.push(responseContainer);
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
      hasVisibleGenerationStopControl: () => Boolean(options.hasVisibleGenerationStopControl?.()),
      hasMessageCompletionCopyControl: (container) =>
        options.hasMessageCompletionCopyControl
          ? Boolean(options.hasMessageCompletionCopyControl(container))
          : container === responseContainer,
      sendRuntimeMessage: async (message) => {
        runtimeMessages.push(message);
        options.onRuntimeMessage?.(message);
        if (message.type === 'LOAD_LOCAL_CHAT_EXPORT') {
          if (typeof options.loadExportResponse === 'function') {
            return options.loadExportResponse(message, target);
          }
          return {
            ok: true,
            sessionId: target.sessionId,
            text: options.sourceConversation || SOURCE_EXPORT_TEXT,
            session: { id: target.sessionId, title: target.sessionTitle || 'Source chat' }
          };
        }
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
    ['LOAD_LOCAL_CHAT_EXPORT', 'UPSERT_LOCAL_CHAT_COMPACTION', 'SET_ACTIVE_LOCAL_CHAT_SESSION']
  );
  assert.deepEqual(harness.runtimeMessages[0].payload, {
    sessionId: 'chat_1700000000000_11111111',
    activate: false
  });
  assert.deepEqual(harness.runtimeMessages[1].payload, {
    sessionId: 'chat_1700000000000_11111111',
    requestId: harness.requestId,
    compactedMessage: 'Local Chat handoff snapshot.',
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
    'persisting',
    'activating',
    'complete'
  ]);
  assert.equal(harness.requestContainer.attributes.get('data-local-chat-compaction-turn'), 'request');
  assert.equal(harness.responseContainer.attributes.get('data-local-chat-compaction-turn'), 'response');
  assert.equal(harness.toasts.at(-1).isError, false);
});

test('Compact workflow associates a plain ChatGPT-style reply with the exact request instead of an older assistant turn', async () => {
  const oldAssistant = fakeContainer('bot', 'Older assistant reply that must never be used for this handoff.');
  const plainReply =
    'Conversation state: Preserve the current Local Chat App work, verified fixes, and the next pending action.';
  const harness = createHarness({
    initialContainers: [oldAssistant],
    responseText: plainReply
  });

  const result = await harness.workflow.startCompaction();

  assert.equal(result.ok, true);
  assert.equal(harness.runtimeMessages[1].type, 'UPSERT_LOCAL_CHAT_COMPACTION');
  assert.equal(harness.runtimeMessages[1].payload.compactedMessage, plainReply);
  assert.notEqual(harness.runtimeMessages[1].payload.compactedMessage, oldAssistant.text);
  assert.equal(harness.responseContainer.attributes.get('data-local-chat-compaction-turn'), 'response');
  assert.equal(oldAssistant.attributes.has('data-local-chat-compaction-turn'), false);
});

test('Compact workflow keeps tracking an associated response after hiding it from visible message discovery', async () => {
  const plainReply = 'Plain handoff response that remains trackable after the provider turn is hidden.';
  const harness = createHarness({
    responseText: plainReply,
    hideMarkedTurnsFromVisible: true,
    responseStableMs: 5,
    responsePollMs: 1,
    responseTimeoutMs: 100,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(ms, 1)))
  });

  const result = await harness.workflow.startCompaction();

  assert.equal(result.ok, true);
  assert.equal(harness.runtimeMessages[1].payload.compactedMessage, plainReply);
  assert.equal(harness.responseContainer.attributes.get('data-local-chat-compaction-turn'), 'response');
});

test('Compact workflow rejects malformed matching provider responses without persisting them', async () => {
  const requestId = 'compact:req:workflow-bad';
  const harness = createHarness({
    requestId,
    responseText: [protocol.RESPONSE_START, '{bad json', protocol.RESPONSE_END].join('\n') + `\n${requestId}`
  });

  await assert.rejects(() => harness.workflow.startCompaction(), /text outside|invalid json/i);
  assert.deepEqual(
    harness.runtimeMessages.map((message) => message.type),
    ['LOAD_LOCAL_CHAT_EXPORT']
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
    ['LOAD_LOCAL_CHAT_EXPORT']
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
    ['LOAD_LOCAL_CHAT_EXPORT', 'UPSERT_LOCAL_CHAT_COMPACTION']
  );
});

test('Compact workflow uses the normal parent export when re-compacting an existing compacted child', async () => {
  const childId = 'chat_1700000000000_11111111';
  const parentId = 'chat_1700000000000_00000000';
  const parentExport = `${SOURCE_EXPORT_TEXT}\nParent archive continuation message.`;
  const harness = createHarness({
    loadExportResponse(message) {
      if (message.payload.sessionId === childId) {
        return {
          ok: true,
          sessionId: childId,
          text: 'Compacted child export that must not be used as the source.',
          session: {
            id: childId,
            title: 'Source chat (compacted)',
            kind: 'compacted',
            parentSessionId: parentId
          }
        };
      }
      if (message.payload.sessionId === parentId) {
        return {
          ok: true,
          sessionId: parentId,
          text: parentExport,
          session: { id: parentId, title: 'Source chat', kind: 'normal' }
        };
      }
      throw new Error(`Unexpected source export: ${message.payload.sessionId}`);
    }
  });

  const result = await harness.workflow.startCompaction();

  assert.equal(result.ok, true);
  assert.deepEqual(
    harness.runtimeMessages.slice(0, 2).map((message) => message.payload.sessionId),
    [childId, parentId]
  );
  assert.match(harness.composerText, /Parent archive continuation message\./);
  assert.doesNotMatch(harness.composerText, /Compacted child export that must not be used as the source\./);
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
  assert.equal(harness.runtimeMessages[1].payload.compactedMessage, 'Finished handoff after thinking status.');
  assert.notEqual(harness.runtimeMessages[1].payload.compactedMessage, 'Thinking');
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
    harness.runtimeMessages[1].payload.compactedMessage,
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
  const harness = createHarness();
  const original = harness.workflow;
  const protocolWithId = { ...protocol, createCompactionRequestId: () => 'compact:req:concurrent-001' };
  const workflow = createCompactionWorkflow(
    {
      protocol: protocolWithId,
      providerInfo: () => ({ name: 'ChatGPT', key: 'chatgpt' }),
      currentLocalChatTarget: () => ({ sessionId: 'chat_1700000000000_11111111', sessionTitle: 'Source' }),
      currentPageIdentity: () => 'https://chatgpt.com/c/source',
      replaceComposerWithText: async () => composerGate,
      findComposerContainer: () => null,
      visibleMessageContainers: () => [],
      sendRuntimeMessage: async (message) => {
        if (message.type === 'LOAD_LOCAL_CHAT_EXPORT') {
          return {
            ok: true,
            sessionId: 'chat_1700000000000_11111111',
            text: SOURCE_EXPORT_TEXT,
            session: { id: 'chat_1700000000000_11111111', title: 'Source' }
          };
        }
        return { ok: true };
      },
      showToast: () => {},
      sleep: async () => {}
    },
    { sendButtonTimeoutMs: 1, responseTimeoutMs: 1, responsePollMs: 0, responseStableMs: 0 }
  );

  const first = workflow.startCompaction();
  await assert.rejects(() => workflow.startCompaction(), /already in progress/i);
  releaseComposer();
  await assert.rejects(first, /send button/i);
  assert.equal(workflow.isRunning(), false);
  assert.equal(original.isRunning(), false);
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
  const stateChanges = [];
  const toasts = [];
  const workflow = createCompactionWorkflow(
    {
      protocol: { ...protocol, createCompactionRequestId: () => 'compact:req:cancel-001' },
      providerInfo: () => ({ name: 'ChatGPT', key: 'chatgpt' }),
      currentLocalChatTarget: () => ({ sessionId: 'chat_1700000000000_11111111', sessionTitle: 'Source' }),
      currentPageIdentity: () => 'https://chatgpt.com/c/source',
      replaceComposerWithText: async () => composerGate,
      findComposerContainer: () => ({ id: 'composer' }),
      findSendButtonNear: () => ({ click() {} }),
      visibleMessageContainers: () => [],
      sendRuntimeMessage: async (message) => {
        if (message.type === 'LOAD_LOCAL_CHAT_EXPORT') {
          return {
            ok: true,
            sessionId: 'chat_1700000000000_11111111',
            text: SOURCE_EXPORT_TEXT,
            session: { id: 'chat_1700000000000_11111111', title: 'Source' }
          };
        }
        throw new Error('persistence should not run after cancellation');
      },
      showToast: (message, isError) => toasts.push({ message, isError: Boolean(isError) }),
      sleep: async () => {},
      onStateChange: (value) => stateChanges.push(value.phase)
    },
    { sendButtonTimeoutMs: 50, responseTimeoutMs: 50, responsePollMs: 0, responseStableMs: 0 }
  );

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

test('Compact workflow explicitly requires protocol version 1 responses and rejects V2 replies', async () => {
  const requestId = 'compact:req:workflow-v2-reject';
  const v2Reply = [
    protocol.RESPONSE_START_V2,
    JSON.stringify({
      protocol: protocol.COMPACTION_PROTOCOL,
      version: protocol.COMPACTION_PROTOCOL_VERSION_V2,
      requestId,
      memory: {
        objective: 'Should not be accepted by the V1 workflow.',
        constraints: [],
        decisions: [],
        facts: [],
        completed: [],
        openIssues: [],
        nextActions: [],
        corrections: []
      }
    }),
    protocol.RESPONSE_END_V2
  ].join('\n');
  const harness = createHarness({ requestId, responseText: v2Reply });

  await assert.rejects(() => harness.workflow.startCompaction(), /unsupported protocol version/i);
  assert.deepEqual(
    harness.runtimeMessages.map((message) => message.type),
    ['LOAD_LOCAL_CHAT_EXPORT']
  );
  assert.equal(harness.workflow.getState().phase, 'error');
});
