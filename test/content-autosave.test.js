const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const autosave = require('../browser-extension/content-autosave');
const contentDom = require('../browser-extension/content-dom');

function installDom() {
  const dom = new JSDOM(
    '<!doctype html><html><body><article id="msg">Assistant answer</article><button id="save">Save local</button></body></html>'
  );
  global.window = dom.window;
  global.document = dom.window.document;
  global.Node = dom.window.Node;
  global.Element = dom.window.Element;
  global.HTMLElement = dom.window.HTMLElement;
  return dom;
}

test.afterEach(() => {
  delete global.window;
  delete global.document;
  delete global.Node;
  delete global.Element;
  delete global.HTMLElement;
});

test('content autosave builds stable sanitized idempotency keys', () => {
  const controller = autosave.createAutosaveController({
    normalizeText: contentDom.normalizeText,
    hashText: contentDom.hashText,
    providerInfo: () => ({ name: 'ChatGPT', key: 'chatgpt' })
  });

  const keyA = controller.buildSaveIdempotencyKey('auto-submit', 'chatgpt', 'me', '  Hello world  ', 'chat_1');
  const keyB = controller.buildSaveIdempotencyKey('auto-submit', 'chatgpt', 'me', 'Hello world', 'chat_1');

  assert.equal(keyA, keyB);
  assert.match(keyA, /^lc-auto-submit-chatgpt-me-chat_1-11-/);
  assert.doesNotMatch(keyA, /\s/);
});

test('an in-flight assistant autosave keeps its original target and idempotency key when another send arms', async () => {
  installDom();
  const payloads = [];
  const extraction = Promise.withResolvers();
  const container = document.querySelector('#msg');
  const button = document.querySelector('#save');

  const controller = autosave.createAutosaveController({
    normalizeText: contentDom.normalizeText,
    hashText: contentDom.hashText,
    providerInfo: () => ({ name: 'ChatGPT', key: 'chatgpt' }),
    currentLocalChatTarget: () => ({ sessionId: 'chat_active', sessionTitle: 'Active' }),
    inferSender: () => 'bot',
    extractMessageText: () => extraction.promise,
    cleanExtractedMessageText: contentDom.cleanExtractedMessageText,
    shouldSkipExtractedMessageText: () => false,
    sendLocalChatMessage: async (payload) => {
      payloads.push(payload);
      return { sessionTitle: payload.sessionTitle || 'Target' };
    },
    showToast: () => {}
  });

  controller.armAssistantAutoSave('What is local-first?', {
    sessionId: 'chat_1700000000000_target',
    sessionTitle: 'Pinned target'
  });

  const saving = controller.saveContainer(container, button, null, { auto: true });
  controller.armAssistantAutoSave('Different question', { sessionId: 'chat_new_target', sessionTitle: 'New target' });
  extraction.resolve('Assistant answer');

  assert.equal((await saving).ok, true);
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0].sessionId, 'chat_1700000000000_target');
  assert.equal(payloads[0].sessionTitle, 'Pinned target');
  assert.equal(payloads[0].source, 'auto-assistant-complete');
  assert.equal(payloads[0].sender, 'bot');
  assert.match(payloads[0].idempotencyKey, /^lc-auto-assistant-complete-chatgpt-bot-chat_1700000000000_target-/);
});

test('content autosave queues outgoing prompts once within the dedupe window', async () => {
  const payloads = [];
  const controller = autosave.createAutosaveController(
    {
      normalizeText: contentDom.normalizeText,
      hashText: contentDom.hashText,
      providerInfo: () => ({ name: 'Claude', key: 'claude' }),
      currentLocalChatTarget: () => ({ sessionId: 'chat_target', sessionTitle: 'Target' }),
      isAutoSendEnabled: () => true,
      sendLocalChatMessage: async (payload) => {
        payloads.push(payload);
        return { sessionTitle: 'Target' };
      },
      showToast: () => {},
      removeEmptyChatOnlyButtons: () => {}
    },
    {
      outgoingAutoSaveDelayMs: 1,
      outgoingAutoSaveDedupMs: 50
    }
  );

  controller.queueOutgoingPromptSave('  Save this prompt  ', 'enter');
  controller.queueOutgoingPromptSave('Save this prompt', 'send-button');

  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(payloads.length, 1);
  assert.equal(payloads[0].sender, 'me');
  assert.equal(payloads[0].text, 'Save this prompt');
  assert.equal(payloads[0].source, 'auto-submit');
  assert.equal(payloads[0].sessionId, 'chat_target');
  assert.match(payloads[0].idempotencyKey, /^lc-auto-submit-claude-me-chat_target-/);
});

test('content autosave separates early prompt capture from first-submission evidence', () => {
  const notes = [];
  let restored = null;
  const controller = autosave.createAutosaveController(
    {
      normalizeText: contentDom.normalizeText,
      hashText: contentDom.hashText,
      providerInfo: () => ({ name: 'ChatGPT', key: 'chatgpt' }),
      isAutoSendEnabled: () => false,
      captureFreshSubmission: () => restored,
      noteProviderSubmission: (details) => {
        notes.push(details?.trigger || '');
        return true;
      },
      currentLocalChatTarget: () => null,
      removeEmptyChatOnlyButtons: () => {}
    },
    { outgoingAutoSaveDelayMs: 1, outgoingAutoSaveDedupMs: 1 }
  );

  controller.queueOutgoingPromptSave('  First message  ', 'enter');
  controller.queueOutgoingPromptSave('   ', 'send-button');
  assert.deepEqual(notes, [], 'early prompt capture does not report submission evidence');

  assert.equal(controller.noteProviderSendActivation('enter', null, { text: '  First message  ' }), true);
  assert.equal(controller.noteProviderSendActivation('send-button', null, { text: '   ' }), false);
  restored = { skip: true };
  assert.equal(controller.queueOutgoingPromptSave('Ignored fresh submission', 'form-submit'), false);
  restored = { text: 'Kept fresh draft', target: { sessionId: 'chat_child' } };
  assert.equal(controller.queueOutgoingPromptSave('Kept fresh draft', 'send-button'), true);
  assert.equal(controller.noteProviderSendActivation('send-button', null, { text: 'Kept fresh draft' }), true);

  assert.deepEqual(notes, ['enter', 'send-button']);
});

test('content autosave requires provider acceptance when a send event is cancelled during propagation', async () => {
  const notes = [];
  let composerValue = 'Draft prompt';
  let input = null;
  const composer = { id: 'composer' };
  const controller = autosave.createAutosaveController({
    normalizeText: contentDom.normalizeText,
    hashText: contentDom.hashText,
    providerInfo: () => ({ name: 'ChatGPT', key: 'chatgpt' }),
    isAutoSendEnabled: () => false,
    textFromComposer: (container, preferredInput) =>
      container === composer && preferredInput === input ? composerValue : '',
    noteProviderSubmission: (details) => {
      notes.push(details);
      return true;
    },
    currentLocalChatTarget: () => null,
    removeEmptyChatOnlyButtons: () => {}
  });

  function activate() {
    const event = { defaultPrevented: false };
    assert.equal(
      controller.noteProviderSendActivation('click', event, { text: 'Draft prompt', composer, input }),
      true
    );
    return { event, confirmation: notes.at(-1).confirmation };
  }

  const uncancelled = activate();
  assert.equal(await uncancelled.confirmation, true, 'an uncancelled activation is confirmed');

  const cancelled = activate();
  cancelled.event.defaultPrevented = true;
  assert.equal(await cancelled.confirmation, false, 'cancellation with an unchanged draft is not confirmed');
  composerValue = '';
  assert.equal(await cancelled.confirmation, false, 'a later change cannot confirm a rejected send');

  composerValue = 'Draft prompt';
  const accepted = activate();
  accepted.event.defaultPrevented = true;
  composerValue = '';
  assert.equal(await accepted.confirmation, true, 'a provider that clears the composer confirms the send');
  composerValue = 'Draft prompt';
  assert.equal(await accepted.confirmation, true, 'a later draft cannot undo confirmation');

  assert.equal(
    controller.noteProviderSendActivation(
      'click',
      { defaultPrevented: true },
      { text: 'Draft prompt', composer, input }
    ),
    false,
    'an event cancelled before the capture listener does not report evidence'
  );
  assert.equal(notes.length, 3);
});

test('content autosave trusts provider completion signals once streaming has ended', () => {
  installDom();
  const container = document.querySelector('#msg');
  let streaming = false;

  const controller = autosave.createAutosaveController(
    {
      normalizeText: contentDom.normalizeText,
      inferSender: () => 'bot',
      assistantContentSignature: () => '16:provider-complete',
      hasStreamingMarker: () => streaming
    },
    { assistantReadyForButtonStableMs: 10_000 }
  );

  assert.equal(
    controller.isAssistantMessageReadyForButton(container, { providerCompletionSignal: true }),
    true,
    'a provider-declared completion toolbar should not wait for the generic stability timer'
  );

  streaming = true;
  assert.equal(
    controller.isAssistantMessageReadyForButton(container, { providerCompletionSignal: true }),
    false,
    'an explicit streaming marker must still win over the provider completion signal'
  );
});

test('content autosave keeps its response slot when a transient Claude render disappears', async () => {
  installDom();
  const firstContainer = document.querySelector('#msg');
  const firstButton = document.querySelector('#save');
  const firstCopy = document.createElement('button');
  firstCopy.textContent = 'Copy';
  document.body.appendChild(firstCopy);

  const payloads = [];
  const controller = autosave.createAutosaveController(
    {
      normalizeText: contentDom.normalizeText,
      hashText: contentDom.hashText,
      providerInfo: () => ({ name: 'Claude', key: 'claude' }),
      currentLocalChatTarget: () => ({ sessionId: 'chat_target', sessionTitle: 'Target' }),
      isAutoSendEnabled: () => true,
      inferSender: () => 'bot',
      assistantContentSignature: (container) => contentDom.normalizeText(container?.textContent || ''),
      hasStreamingMarker: () => false,
      extractMessageText: async (container) => contentDom.normalizeText(container?.textContent || ''),
      cleanExtractedMessageText: (value) => contentDom.normalizeText(value),
      shouldSkipExtractedMessageText: () => false,
      sendLocalChatMessage: async (payload) => {
        payloads.push(payload);
        return { sessionTitle: 'Target' };
      },
      showToast: () => {},
      sleep: async () => {}
    },
    {
      autoAssistantSaveDelayMs: 1,
      assistantCompletePollMs: 1,
      assistantCompleteTimeoutMs: 25
    }
  );

  controller.armAssistantAutoSave('User prompt', {
    sessionId: 'chat_target',
    sessionTitle: 'Target'
  });

  controller.scheduleAssistantAutoSave(firstContainer, firstButton, firstCopy, {
    assumeNewest: true,
    providerCompletionSignal: true
  });

  firstContainer.remove();
  firstButton.remove();
  firstCopy.remove();
  await new Promise((resolve) => setTimeout(resolve, 10));

  const replacementContainer = document.createElement('article');
  replacementContainer.textContent = 'Final Claude answer';
  const replacementCopy = document.createElement('button');
  replacementCopy.textContent = 'Copy';
  const replacementSave = document.createElement('button');
  replacementSave.textContent = 'Save local';
  document.body.append(replacementContainer, replacementCopy, replacementSave);

  controller.scheduleAssistantAutoSave(replacementContainer, replacementSave, replacementCopy, {
    assumeNewest: true,
    providerCompletionSignal: true
  });

  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(payloads.length, 1);
  assert.equal(payloads[0].text, 'Final Claude answer');
  assert.equal(payloads[0].source, 'auto-assistant-complete');
});

test('content autosave does not let a pre-arm assistant consume a later response slot', async () => {
  installDom();
  const staleContainer = document.querySelector('#msg');
  const staleButton = document.querySelector('#save');
  const staleCopy = document.createElement('button');
  staleCopy.textContent = 'Copy';
  document.body.appendChild(staleCopy);

  const payloads = [];
  const controller = autosave.createAutosaveController(
    {
      normalizeText: contentDom.normalizeText,
      hashText: contentDom.hashText,
      providerInfo: () => ({ name: 'ChatGPT', key: 'chatgpt' }),
      currentLocalChatTarget: () => ({ sessionId: 'chat_target', sessionTitle: 'Target' }),
      isAutoSendEnabled: () => true,
      inferSender: () => 'bot',
      assistantContentSignature: (container) => contentDom.normalizeText(container?.textContent || ''),
      hasStreamingMarker: () => false,
      extractMessageText: async (container) => contentDom.normalizeText(container?.textContent || ''),
      cleanExtractedMessageText: (value) => contentDom.normalizeText(value),
      shouldSkipExtractedMessageText: () => false,
      sendLocalChatMessage: async (payload) => {
        payloads.push(payload);
        return { sessionTitle: 'Target' };
      },
      showToast: () => {},
      sleep: async () => {}
    },
    {
      autoAssistantSaveDelayMs: 1,
      assistantCompletePollMs: 1,
      assistantCompleteTimeoutMs: 25
    }
  );

  // This is the provider response already present when the page loads. With no
  // outgoing prompt armed, it must not leave behind work that can consume a
  // future prompt's autosave budget.
  controller.scheduleAssistantAutoSave(staleContainer, staleButton, staleCopy, {
    assumeNewest: true,
    providerCompletionSignal: true
  });

  controller.armAssistantAutoSave('Continue after compacting the conversation.', {
    sessionId: 'chat_target',
    sessionTitle: 'Target'
  });

  const continuationContainer = document.createElement('article');
  continuationContainer.textContent = 'Continuation response';
  const continuationCopy = document.createElement('button');
  continuationCopy.textContent = 'Copy';
  const continuationSave = document.createElement('button');
  continuationSave.textContent = 'Save local';
  document.body.append(continuationContainer, continuationCopy, continuationSave);

  controller.scheduleAssistantAutoSave(continuationContainer, continuationSave, continuationCopy, {
    assumeNewest: true,
    providerCompletionSignal: true
  });

  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(payloads.length, 1);
  assert.equal(payloads[0].text, 'Continuation response');
  assert.equal(payloads[0].sessionId, 'chat_target');
});

test('content autosave ignores provider action-bar assistants that existed when a prompt was armed', async () => {
  installDom();
  const staleContainer = document.querySelector('#msg');
  const staleButton = document.querySelector('#save');
  const staleCopy = document.createElement('button');
  staleCopy.textContent = 'Copy';
  document.body.appendChild(staleCopy);

  const payloads = [];
  const controller = autosave.createAutosaveController(
    {
      normalizeText: contentDom.normalizeText,
      hashText: contentDom.hashText,
      providerInfo: () => ({ name: 'DeepSeek', key: 'deepseek' }),
      currentLocalChatTarget: () => ({ sessionId: 'chat_target', sessionTitle: 'Target' }),
      isAutoSendEnabled: () => true,
      inferSender: () => 'bot',
      findMessageContainer: (element) => element,
      isVisibleElement: () => true,
      visibleMessageContainers: () => [],
      providerActionBarSaveTargets: () => [{ container: staleContainer, copyButton: staleCopy, sender: 'bot' }],
      assistantContentSignature: (container) => contentDom.normalizeText(container?.textContent || ''),
      hasStreamingMarker: () => false,
      extractMessageText: async (container) => contentDom.normalizeText(container?.textContent || ''),
      cleanExtractedMessageText: (value) => contentDom.normalizeText(value),
      shouldSkipExtractedMessageText: () => false,
      sendLocalChatMessage: async (payload) => {
        payloads.push(payload);
        return { sessionTitle: 'Target' };
      },
      showToast: () => {},
      sleep: async () => {}
    },
    {
      autoAssistantSaveDelayMs: 1,
      assistantCompletePollMs: 1,
      assistantCompleteTimeoutMs: 25
    }
  );

  controller.armAssistantAutoSave('New DeepSeek prompt', {
    sessionId: 'chat_target',
    sessionTitle: 'Target'
  });

  controller.scheduleAssistantAutoSave(staleContainer, staleButton, staleCopy, {
    assumeNewest: true,
    providerCompletionSignal: true
  });

  const freshContainer = document.createElement('article');
  freshContainer.textContent = 'Fresh DeepSeek response';
  const freshCopy = document.createElement('button');
  freshCopy.textContent = 'Copy';
  const freshSave = document.createElement('button');
  freshSave.textContent = 'Save local';
  document.body.append(freshContainer, freshCopy, freshSave);

  controller.scheduleAssistantAutoSave(freshContainer, freshSave, freshCopy, {
    assumeNewest: true,
    providerCompletionSignal: true
  });

  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(payloads.length, 1);
  assert.equal(payloads[0].text, 'Fresh DeepSeek response');
  assert.equal(payloads[0].providerKey, 'deepseek');
});
