const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { JSDOM } = require('jsdom');
const { createAutosaveController } = require('../browser-extension/content-autosave');
const { normalizeText } = require('../browser-extension/content-dom');

const dataDir = path.join(os.tmpdir(), `local-chat-autosave-integrity-${process.pid}`);
process.env.LOCAL_CHAT_DATA_DIR = dataDir;
const sessions = require('../src/server/services/session-service');
test.after(() => fs.rm(dataDir, { recursive: true, force: true }));

async function fixture(t) {
  const parent = await sessions.createSession({ title: 'Autosave archive fixture' });
  let active = parent.id;
  let loseResponse = false;
  const writes = [];
  const dom = new JSDOM('<main></main><form><textarea></textarea><button type="button">Send</button></form>');
  const { window } = dom;
  const { document } = window;
  const { form } = document.querySelector('textarea');
  const input = form.querySelector('textarea');
  const button = form.querySelector('button');
  const transcript = document.querySelector('main');
  const turns = () => [...transcript.children];
  const globals = { window, document, Node: window.Node };
  for (const [key, value] of Object.entries(globals)) global[key] = value;
  t.after(() => {
    dom.window.close();
    for (const key of Object.keys(globals)) delete global[key];
  });

  const controller = createAutosaveController(
    {
      normalizeText,
      providerInfo: () => ({ name: 'ChatGPT', key: 'chatgpt' }),
      currentLocalChatTarget: () => ({ sessionId: active }),
      inferSender: (turn) => turn.dataset.sender,
      findComposerContainerNear: (node) => node?.closest('form'),
      findComposerInputFromTarget: (node) => (node === input ? input : null),
      textFromComposer: () => input.value,
      isSendButton: (node) => node === button,
      visibleMessageContainers: turns,
      providerTurns: () => turns().filter((node) => !node.dataset.generic),
      extractMessageTextFallback: (turn) => turn.textContent,
      extractMessageText: async (turn) => turn.textContent,
      assistantContentSignature: (turn) => turn.textContent,
      sleep: async () => {},
      sendLocalChatMessage: async (payload) => {
        const result = await sessions.addMessage(payload.sessionId, payload, payload.idempotencyKey);
        writes.push({ payload, result });
        if (loseResponse) {
          loseResponse = false;
          throw new Error('Server response lost after committing the write');
        }
        return { sessionId: payload.sessionId, ...result };
      }
    },
    { outgoingAutoSaveDelayMs: 0, userMessageDomSaveDelayMs: 0, autoAssistantSaveDelayMs: 0 }
  );
  controller.installOutgoingPromptAutoSave();
  const inputEvent = () => input.dispatchEvent(new window.Event('input', { bubbles: true }));
  function click(type, providerAction) {
    if (providerAction) button.addEventListener(type, providerAction, { once: true });
    button.dispatchEvent(new window.PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1 }));
  }
  const formSubmit = (useSendButton = false) =>
    form.dispatchEvent(
      new window.SubmitEvent('submit', {
        bubbles: true,
        cancelable: true,
        submitter: useSendButton ? button : null
      })
    );
  function turn(sender, text) {
    const node = document.createElement('article');
    node.dataset.sender = sender;
    node.textContent = text;
    transcript.append(node);
    return node;
  }
  function editDraft(text) {
    input.value = text;
    inputEvent();
  }
  function submit(text, { duplicateEvents = false, edit = true } = {}) {
    if (edit) editDraft(text);
    if (duplicateEvents)
      input.dispatchEvent(
        new window.KeyboardEvent('keydown', {
          key: 'Enter',
          bubbles: true,
          cancelable: true
        })
      );
    click('pointerdown');
    if (duplicateEvents) inputEvent();
    click('click');
    if (duplicateEvents) formSubmit();
    input.value = '';
    inputEvent();
    if (duplicateEvents) formSubmit();
    turn('me', text);
    controller.scheduleOutgoingDomSaveIfNeeded();
  }
  async function settle() {
    for (let attempt = 0; attempt < 100; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      if (!controller.hasSaveInProgress()) return;
    }
    assert.fail('Autosave did not settle');
  }
  return {
    parent,
    controller,
    writes,
    settle,
    submit,
    editDraft,
    pointer: click,
    turn,
    formSubmit,
    target(id) {
      active = id;
    },
    loseResponse() {
      loseResponse = true;
    }
  };
}

test('repeated prompts survive rolling V2 compaction with distinct IDs and an ordered mirrored suffix', async (t) => {
  const f = await fixture(t);
  f.submit('Continue', { duplicateEvents: true });
  await f.settle();
  await sessions.addMessage(f.parent.id, { sender: 'bot', text: 'First response' });
  f.submit('Intervening prompt');
  await f.settle();
  await sessions.addMessage(f.parent.id, { sender: 'bot', text: 'Intervening response' });
  async function compact(run) {
    const requestId = `handoff:req:autosave-integrity-${run}`;
    const plan = await sessions.planSessionCompaction(f.parent.id, {
      requestId,
      providerKey: 'chatgpt',
      preferences: { preset: 'custom', summaryTargetTokens: 2000, retainTokens: 0 }
    });
    return (
      await sessions.upsertCompactedSession(f.parent.id, {
        requestId,
        providerKey: 'chatgpt',
        planId: plan.planId,
        memory: {
          objective: 'Preserve every submission',
          constraints: [],
          decisions: [],
          facts: [],
          completed: [],
          openIssues: [],
          nextActions: [],
          corrections: []
        }
      })
    ).session;
  }
  const child = await compact(1);
  await sessions.addMessage(child.id, { sender: 'me', text: 'Another intervening prompt' });
  await sessions.addMessage(child.id, { sender: 'bot', text: 'Another intervening response' });
  const rolled = await compact(2);
  assert.equal(rolled.id, child.id);
  const before = await sessions.readSession(f.parent.id);
  f.submit('Continue', { duplicateEvents: true });
  await f.settle();
  const archive = await sessions.readSession(f.parent.id);
  const compacted = await sessions.readSession(child.id);
  assert.deepEqual(archive.messages.slice(0, -1), before.messages);
  assert.equal(archive.messages.at(-1).text, 'Continue');
  assert.notEqual(archive.messages.at(-1).id, before.messages[0].id);
  assert.deepEqual(compacted.messages, archive.messages.slice(compacted.compaction.snapshot.coveredMessageCount));
  assert.equal(compacted.compaction.snapshot.lastCoveredMessageId, before.messages[3].id);
  assert.equal(f.writes.length, 3);
});

test('rapid independent drafts with identical text survive pending writes and keep their original targets', async (t) => {
  const f = await fixture(t);
  const other = await sessions.createSession({ title: 'Other archive' });
  f.submit('Continue', { duplicateEvents: true });
  f.submit('Continue', { duplicateEvents: true });
  f.target(other.id);
  f.submit('Continue', { duplicateEvents: true });
  await f.settle();
  const a = await sessions.readSession(f.parent.id);
  const b = await sessions.readSession(other.id);
  assert.deepEqual(
    a.messages.map(({ text }) => text),
    ['Continue', 'Continue']
  );
  assert.deepEqual(
    b.messages.map(({ text }) => text),
    ['Continue']
  );
  assert.equal(new Set([...a.messages, ...b.messages].map(({ id }) => id)).size, 3);
  assert.equal(f.writes.length, 3);
});

test('equal assistant replies are archived for each independent exchange and session', async (t) => {
  const f = await fixture(t);
  const other = await sessions.createSession({ title: 'Other reply archive' });
  const reply = 'The tests all passed successfully.';
  for (const session of [f.parent, f.parent, other]) {
    f.controller.armAssistantAutoSave('Next request', { sessionId: session.id });
    const container = f.turn('bot', reply);
    const button = document.createElement('button');
    button.textContent = 'Save local';
    const result = await f.controller.saveContainer(container, button, null, { auto: true });
    assert.equal(result?.skipped, undefined);
  }
  const replies = [
    ...(await sessions.readSession(f.parent.id)).messages,
    ...(await sessions.readSession(other.id)).messages
  ];
  assert.deepEqual(
    replies.map(({ text }) => text),
    [reply, reply, reply]
  );
  assert.equal(new Set(replies.map(({ id }) => id)).size, 3);
});

test('a lost response retries one payload and a new identical submission survives intentional deletion', async (t) => {
  const f = await fixture(t);
  f.loseResponse();
  f.submit('Continue', { duplicateEvents: true });
  await f.settle();
  assert.equal(f.writes.length, 2);
  assert.deepEqual(f.writes[1].payload, f.writes[0].payload);
  const [{ id }] = (await sessions.readSession(f.parent.id)).messages;
  assert.equal(f.writes[1].result.message.id, id);
  await sessions.deleteMessage(f.parent.id, id);
  const { payload } = f.writes[0];
  await assert.rejects(sessions.addMessage(f.parent.id, payload, payload.idempotencyKey), { status: 409 });
  f.submit('Continue', { duplicateEvents: true });
  await f.settle();
  const replacement = (await sessions.readSession(f.parent.id)).messages;
  assert.equal(replacement.length, 1);
  assert.equal(replacement[0].text, 'Continue');
  assert.notEqual(replacement[0].id, id);
});

test('DOM fallback waits for a new turn, coalesces rerenders and keeps the original target', async (t) => {
  const f = await fixture(t);
  const other = await sessions.createSession({ title: 'Later selection' });
  const old = f.turn('me', 'Earlier unrelated turn');
  f.formSubmit();
  f.controller.scheduleOutgoingDomSaveIfNeeded();
  await f.settle();
  assert.deepEqual(f.writes, []);
  const incoming = f.turn('me', 'Rendered prompt');
  f.controller.scheduleOutgoingDomSaveIfNeeded();
  const replacement = incoming.cloneNode(true);
  incoming.replaceWith(replacement);
  old.replaceWith(old.cloneNode(true));
  f.target(other.id);
  f.controller.scheduleOutgoingDomSaveIfNeeded();
  await f.settle();
  replacement.replaceWith(replacement.cloneNode(true));
  f.controller.scheduleOutgoingDomSaveIfNeeded();
  await f.settle();
  assert.deepEqual(
    f.writes.map(({ payload }) => [payload.text, payload.sessionId]),
    [['Rendered prompt', f.parent.id]]
  );
});

test('a rerendered assistant reply retries with the same ID while a later reply gets a new ID', async (t) => {
  const f = await fixture(t);
  const reply = 'The tests all passed successfully.';
  f.submit('First question');
  await f.settle();
  f.loseResponse();
  const first = f.turn('bot', reply);
  const save = () => {
    const button = document.createElement('button');
    document.body.append(button);
    return button;
  };
  const replacement = first.cloneNode(true);
  f.controller.scheduleAssistantAutoSave(first, save(), null, { assumeNewest: true, providerCompletionSignal: true });
  first.replaceWith(replacement);
  f.controller.scheduleAssistantAutoSave(replacement, save(), null, {
    assumeNewest: true,
    providerCompletionSignal: true
  });
  await f.settle();

  // Both accepted prompts can be present when the extension next observes their completed replies.
  f.submit('Second question');
  const second = f.turn('bot', reply);
  f.submit('Third question');
  const third = f.turn('bot', reply);
  const exchangeFor = f.controller.findRenderedAssistantExchanges();
  assert.notEqual(exchangeFor(second), exchangeFor(third));
  for (const container of [second, third]) {
    assert.ok(exchangeFor(container));
    f.controller.scheduleAssistantAutoSave(container, save(), null, {
      exchange: exchangeFor(container),
      providerCompletionSignal: true
    });
  }
  await f.settle();
  const attempts = f.writes.filter(({ payload }) => payload.sender === 'bot');
  const saved = (await sessions.readSession(f.parent.id)).messages;
  assert.deepEqual(
    saved.filter(({ sender }) => sender === 'bot').map(({ text }) => text),
    [reply, reply, reply]
  );
  assert.equal(attempts.length, 4);
  assert.deepEqual(attempts[0].payload, attempts[1].payload);
  assert.equal(attempts[0].result.message.id, attempts[1].result.message.id);
  assert.equal(new Set(attempts.map(({ result }) => result.message.id)).size, 3);
});

test('generic pre-existing markup cannot hide the first structured reply', async (t) => {
  const f = await fixture(t);
  f.turn('bot', 'Generic conversation markup').dataset.generic = 'true';
  f.submit('First recognized prompt');
  const answer = f.turn('bot', 'First structured reply');
  const button = document.createElement('button');
  document.body.append(button);
  f.controller.scheduleAssistantAutoSave(answer, button, null, {
    assumeNewest: true,
    providerCompletionSignal: true
  });
  await f.settle();
  assert.deepEqual(
    (await sessions.readSession(f.parent.id)).messages.map(({ text }) => text),
    ['First recognized prompt', 'First structured reply']
  );
});

for (const { name, cancel, switchArchive, reenter } of [
  {
    name: 'cancelled press leaves an unchanged draft for the newly selected archive',
    cancel: true,
    switchArchive: true
  },
  {
    name: 'cancelled press cannot claim a re-entered draft in another archive',
    cancel: true,
    switchArchive: true,
    reenter: true
  },
  { name: 'cancelled press cannot duplicate a re-entered draft in the same archive', cancel: true, reenter: true },
  { name: 'abandoned press cannot claim the next independent send', switchArchive: true }
]) {
  test(name, async (t) => {
    const f = await fixture(t);
    const destination = switchArchive ? await sessions.createSession({ title: 'New autosave target' }) : f.parent;
    f.editDraft('Continue');
    f.pointer('pointerdown');
    if (cancel) f.pointer('pointercancel');
    f.target(destination.id);
    if (reenter) {
      f.editDraft('');
      f.editDraft('Continue');
    }

    f.submit('Continue', { edit: false });
    await f.settle();

    const { messages } = await sessions.readSession(destination.id);
    assert.deepEqual(
      messages.map(({ sender, text, source }) => [sender, text, source]),
      [['me', 'Continue', 'auto-submit']]
    );
    assert.equal(f.writes.length, 1);
    if (switchArchive) assert.deepEqual((await sessions.readSession(f.parent.id)).messages, []);
  });
}

test('a confirmed click retains an early draft when the provider clears the composer before activation', async (t) => {
  const f = await fixture(t);
  const other = await sessions.createSession({ title: 'Selected after send' });
  f.editDraft('Continue');
  f.pointer('pointerdown');
  f.editDraft('');
  f.turn('me', 'Continue');
  f.controller.scheduleOutgoingDomSaveIfNeeded();
  await f.settle();
  assert.deepEqual(f.writes, []);

  f.pointer('pointerup');
  f.pointer('click');
  f.target(other.id);
  f.controller.scheduleOutgoingDomSaveIfNeeded();
  await f.settle();
  assert.deepEqual(
    f.writes.map(({ payload }) => [payload.text, payload.sessionId]),
    [['Continue', f.parent.id]]
  );
  assert.deepEqual((await sessions.readSession(other.id)).messages, []);
});

test('cancelled press cannot claim a rendered prompt or reply without activation', async (t) => {
  const f = await fixture(t);
  f.editDraft('Continue');
  f.pointer('pointerdown');
  f.pointer('pointercancel');
  f.turn('me', 'Continue');
  f.controller.scheduleOutgoingDomSaveIfNeeded();
  const answer = f.turn('bot', 'An unrelated response');
  const button = document.createElement('button');
  document.body.append(button);
  f.controller.scheduleAssistantAutoSave(answer, button, null, {
    assumeNewest: true,
    providerCompletionSignal: true
  });
  await f.settle();
  assert.deepEqual((await sessions.readSession(f.parent.id)).messages, []);
});

test('a form submit and its subsequent click share the captured exchange after a provider render', async (t) => {
  const f = await fixture(t);
  f.editDraft('Continue');
  f.pointer('pointerdown', () => {
    f.editDraft('');
    f.formSubmit(true);
  });
  f.turn('me', 'Continue');
  f.controller.scheduleOutgoingDomSaveIfNeeded();
  await f.settle();
  f.pointer('pointerup');
  f.pointer('click');
  f.controller.scheduleOutgoingDomSaveIfNeeded();
  await f.settle();
  assert.deepEqual(
    f.writes.map(({ payload }) => [payload.text, payload.sessionId]),
    [['Continue', f.parent.id]]
  );
});

test('cancelling a cleared draft leaves genuine DOM fallback free to capture a new prompt', async (t) => {
  const f = await fixture(t);
  const other = await sessions.createSession({ title: 'New fallback target' });
  f.editDraft('Abandoned draft');
  f.pointer('pointerdown');
  f.editDraft('');
  f.pointer('pointercancel');

  f.target(other.id);
  f.formSubmit();
  f.turn('me', 'Prompt only available in the transcript');
  f.controller.scheduleOutgoingDomSaveIfNeeded();
  await f.settle();
  assert.deepEqual((await sessions.readSession(f.parent.id)).messages, []);
  assert.deepEqual(
    f.writes.map(({ payload }) => [payload.text, payload.sessionId, payload.source]),
    [['Prompt only available in the transcript', other.id, 'auto-submit-dom-fallback']]
  );
});

test('a later form submission cannot borrow a cleared draft from an abandoned press', async (t) => {
  const f = await fixture(t);
  const other = await sessions.createSession({ title: 'New form target' });
  f.editDraft('Abandoned draft');
  f.pointer('pointerdown');
  f.editDraft('');

  f.target(other.id);
  f.formSubmit(true);
  f.turn('me', 'New rendered message');
  f.controller.scheduleOutgoingDomSaveIfNeeded();
  await f.settle();
  assert.deepEqual((await sessions.readSession(f.parent.id)).messages, []);
  assert.deepEqual(
    f.writes.map(({ payload }) => [payload.text, payload.sessionId, payload.source]),
    [['New rendered message', other.id, 'auto-submit-dom-fallback']]
  );
});
