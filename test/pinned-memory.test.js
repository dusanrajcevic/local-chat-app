const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');

process.env.LOCAL_CHAT_DATA_DIR = path.join(os.tmpdir(), `local-chat-pins-${process.pid}-${Date.now()}`);
const sessions = require('../src/server/services/session-service');
const { findSessionFile, readJson } = require('../src/server/storage/file-store');

test.after(() => fs.rm(process.env.LOCAL_CHAT_DATA_DIR, { recursive: true, force: true }));

test('canonical pins are shared, deduplicate by ID, and follow edits and deletes', async () => {
  const parent = await sessions.createSession({ title: 'Archive' });
  const { message: first } = await sessions.addMessage(parent.id, { text: 'Repeated text', sender: 'me' });
  const { session: child } = await sessions.upsertCompactedSession(parent.id, {
    requestId: 'compact:req:pins-first',
    compactedMessage: 'Generated memory'
  });
  const { message: second } = await sessions.addMessage(child.id, { text: first.text, sender: 'bot' });
  const pin = (view, messageId) => sessions.mutatePinnedMemory(view.id, { action: 'link', messageId });
  await Promise.all([pin(parent, first.id), pin(child, first.id)]);
  await pin(child, second.id);
  const shared = await sessions.getPinnedMemory(child.id);
  assert.deepEqual(shared, await sessions.getPinnedMemory(parent.id));
  assert.deepEqual(
    shared.pins.map((item) => item.messageId),
    [first.id, second.id]
  );
  assert.deepEqual(
    shared.pins.map((item) => item.sender),
    ['me', 'bot']
  );
  const stored = await readJson((await findSessionFile(parent.id)).filePath);
  assert.equal('text' in stored.pinnedMemory.pins[0], false);

  const exported = await sessions.getSessionExport(child.id);
  assert.equal(exported.text.split(first.text).length - 1, 2);
  assert.match(exported.text, /See message \[2\]/);
  assert.ok(exported.text.indexOf('Pinned context:') < exported.text.indexOf('Generated memory'));
  assert.equal(exported.context.byteCount, Buffer.byteLength(exported.text));
  const { revision } = await sessions.getSessionExport(child.id, { handoff: 'prepare' });
  await sessions.updateMessage(child.id, second.id, { text: 'Edited text', sender: 'me' });
  await assert.rejects(sessions.getSessionExport(child.id, { handoff: revision }), { status: 409 });
  assert.equal((await sessions.getPinnedMemory(parent.id)).pins[1].text, 'Edited text');
  await sessions.deleteMessage(child.id, second.id);
  assert.deepEqual(
    (await sessions.getPinnedMemory(parent.id)).pins.map((item) => item.messageId),
    [first.id]
  );
});

test('notes preserve exact text, support ordered updates, and stay out of archive exports', async () => {
  const parent = await sessions.createSession({ title: 'Notes' });
  const other = await sessions.createSession({ title: 'Other' });
  const { message } = await sessions.addMessage(other.id, { text: 'Other conversation' });
  const mutate = (body) => sessions.mutatePinnedMemory(parent.id, body);
  await assert.rejects(mutate({ action: 'link', messageId: message.id }), { status: 404 });
  await assert.rejects(mutate({ action: 'create', text: '😀'.repeat(20000) }), { status: 400 });
  await assert.rejects(mutate({ action: 'create', text: [] }), { status: 400 });
  const text = '  <script>alert(1)</script> **🧪**\n\n';
  const a = await mutate({ action: 'create', text, revision: 0 });
  const b = await mutate({ action: 'create', text: 'Another note', revision: a.revision });
  const [first, second] = b.pins;
  await assert.rejects(mutate({ action: 'remove', id: first.id, revision: a.revision }), { status: 409 });
  const reordered = await mutate({ action: 'move', id: second.id, offset: -1, revision: b.revision });
  assert.deepEqual(
    reordered.pins.map((item) => item.id),
    [second.id, first.id]
  );
  assert.ok((await sessions.getSessionExport(parent.id)).text.includes(text));
  assert.ok(!(await sessions.getSessionExport(parent.id, { scope: 'archive' })).text.includes(text));
  const edited = await mutate({ action: 'edit', id: second.id, text: 'Updated note', revision: reordered.revision });
  assert.equal(edited.pins[0].text, 'Updated note');
  const removed = await mutate({ action: 'remove', id: first.id, revision: edited.revision });
  assert.deepEqual(removed.pins, (await sessions.getPinnedMemory(parent.id)).pins);
});

test('checkpoint restore, paired trash and repeated recovery keep the current pin set', async () => {
  const {
    recoverPendingMutation,
    setMutationFailureInjectorForTests
  } = require('../src/server/storage/mutation-coordinator');
  const parent = await sessions.createSession({ title: 'Recover pins' });
  await sessions.addMessage(parent.id, { text: 'Initial archive' });
  const compact = (requestId) => sessions.upsertCompactedSession(parent.id, { requestId, compactedMessage: 'Memory' });
  const first = 'compact:req:pin-history-first';
  const second = 'compact:req:pin-history-second';
  const { session: child } = await compact(first);
  const note = await sessions.mutatePinnedMemory(child.id, { action: 'create', text: 'Persistent note', revision: 0 });
  const { message } = await sessions.addMessage(child.id, { text: 'Retained before restore' });
  await compact(second);
  const changed = await sessions.mutatePinnedMemory(parent.id, {
    action: 'edit',
    id: note.pins[0].id,
    text: 'Current note',
    revision: note.revision
  });
  await sessions.restoreCheckpoint(child.id, first, {
    requestId: 'compact:req:pin-history-restore',
    expectedRevision: second
  });
  assert.deepEqual(await sessions.getPinnedMemory(child.id), changed);
  const pinned = await sessions.mutatePinnedMemory(child.id, { action: 'link', messageId: message.id });
  setMutationFailureInjectorForTests((step) => {
    if (step === 'delete-session-message:after-parent-write') throw new Error('synthetic interruption');
  });
  try {
    await assert.rejects(sessions.deleteMessage(child.id, message.id), /synthetic interruption/);
  } finally {
    setMutationFailureInjectorForTests(null);
  }
  await recoverPendingMutation();
  await recoverPendingMutation();
  const current = await sessions.getPinnedMemory(child.id);
  assert.equal(current.revision, pinned.revision + 1);
  assert.deepEqual(current.pins, changed.pins);
  await sessions.moveSessionToTrash(parent.id);
  await assert.rejects(sessions.getPinnedMemory(child.id), { status: 409 });
  await sessions.restoreSessionFromTrash(parent.id);
  assert.deepEqual(await sessions.getPinnedMemory(child.id), current);
  await sessions.moveSessionToTrash(parent.id);
  await sessions.permanentlyDeleteTrashedSession(parent.id);
  await assert.rejects(sessions.getPinnedMemory(child.id), { status: 404 });
  await assert.rejects(sessions.getPinnedMemory(parent.id), { status: 404 });
});

test('an archive rebuild preserves pins and excludes notes from generated-memory inputs', async () => {
  const parent = await sessions.createSession({ title: 'Rebuild pins' });
  for (let index = 0; index < 8; index++) {
    await sessions.addMessage(parent.id, {
      sender: index % 2 ? 'bot' : 'me',
      text: `Synthetic ${index} ${'archive context '.repeat(400)}`
    });
  }
  const memory = {
    objective: 'Fixture',
    constraints: [],
    decisions: [],
    facts: [],
    completed: [],
    openIssues: [],
    nextActions: [],
    corrections: []
  };
  const run = async (sessionId, rebuildFromParent) => {
    const plan = await sessions.planSessionCompaction(sessionId, { rebuildFromParent });
    assert.ok(plan.nextBatch);
    assert.ok(!JSON.stringify(plan).includes('Private standalone note'));
    return sessions.upsertCompactedSession(sessionId, { memory, planId: plan.planId, requestId: plan.requestId });
  };
  const { session: child } = await run(parent.id, false);
  const pins = await sessions.mutatePinnedMemory(parent.id, {
    action: 'create',
    text: 'Private standalone note',
    revision: 0
  });
  await run(child.id, true);
  assert.deepEqual(await sessions.getPinnedMemory(child.id), pins);
  const result = await sessions.getSessionExport(child.id);
  assert.ok(result.text.includes('Private standalone note'));
  const stored = await sessions.readSession(child.id);
  assert.ok(!stored.compaction.text.includes('Private standalone note'));
});

test('serialized pin bytes and the continuation budget include exact wrappers', async () => {
  const { buildChatExport } = require('../src/server/services/export-service');
  const parent = await sessions.createSession({ title: 'Budget' });
  await sessions.mutatePinnedMemory(parent.id, { action: 'create', text: '🧪\n'.repeat(500), revision: 0 });
  const stored = await readJson((await findSessionFile(parent.id)).filePath);
  const original = buildChatExport(stored);
  const { context } = buildChatExport(stored, { includePins: true });
  assert.equal(context.pinnedContextByteCount, context.byteCount - original.context.byteCount);
  assert.equal(context.pinnedContextEstimatedTokens, Math.ceil(context.pinnedContextByteCount / 4));
  assert.equal(
    buildChatExport(stored, { includePins: true, budgetTokens: context.estimatedTokens }).context.fitsBudget,
    true
  );
  assert.equal(
    buildChatExport(stored, { includePins: true, budgetTokens: context.estimatedTokens - 1 }).context.overByTokens,
    1
  );
});

test('a detached child cannot expose pins or resurrect a deleted linked message', async () => {
  const parent = await sessions.createSession({ title: 'Detached pins' });
  await sessions.addMessage(parent.id, { text: 'Original archive' });
  const { session: child } = await sessions.upsertCompactedSession(parent.id, {
    requestId: 'compact:req:detached-pins',
    compactedMessage: 'Memory'
  });
  const { message } = await sessions.addMessage(child.id, { text: 'Removed from all copies' });
  await sessions.mutatePinnedMemory(child.id, { action: 'link', messageId: message.id });
  await sessions.moveSessionToTrash(child.id);
  await assert.rejects(sessions.getPinnedMemory(child.id), { status: 409 });
  await sessions.deleteMessage(parent.id, message.id);
  await sessions.restoreSessionFromTrash(child.id);
  assert.deepEqual((await sessions.getPinnedMemory(child.id)).pins, []);
  assert.ok(!(await sessions.readSession(child.id)).messages.some((item) => item.id === message.id));
});

test('session listings project the canonical pin revision onto both active views', async () => {
  const parent = await sessions.createSession({ title: 'Pin revision listing' });
  const { message } = await sessions.addMessage(parent.id, { text: 'Linked archive text' });
  const { session: child } = await sessions.upsertCompactedSession(parent.id, {
    requestId: 'compact:req:pin-revision-listing',
    compactedMessage: 'Generated memory'
  });
  async function check(revision) {
    const listing = await sessions.listSessions();
    assert.equal(listing.find(({ id }) => id === parent.id).pinRevision ?? 0, revision);
    assert.equal(listing.find(({ id }) => id === child.id).pinRevision ?? 0, revision);
  }
  await check(0);
  const note = await sessions.mutatePinnedMemory(child.id, { action: 'create', revision: 0, text: 'x'.repeat(8000) });
  await check(1);
  await sessions.mutatePinnedMemory(parent.id, { action: 'link', messageId: message.id });
  await check(2);
  const id = note.pins[0].id;
  await sessions.mutatePinnedMemory(parent.id, { action: 'edit', id, revision: 2, text: 'Edited note' });
  await check(3);
  await sessions.mutatePinnedMemory(child.id, { action: 'move', id, revision: 3, offset: 1 });
  await check(4);
  await sessions.updateMessage(parent.id, message.id, { text: 'Edited linked message' });
  await check(5);
  await sessions.mutatePinnedMemory(parent.id, { action: 'remove', id, revision: 5 });
  await check(6);
});
