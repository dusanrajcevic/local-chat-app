const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const tempDataDir = path.join(os.tmpdir(), `local-chat-context-estimate-${process.pid}-${Date.now()}`);
process.env.LOCAL_CHAT_DATA_DIR = tempDataDir;
process.env.PORT = '0';

const { ensureBaseFiles } = require('../src/server/storage/file-store');
const {
  addMessage,
  createSession,
  getSessionExport,
  planSessionCompaction,
  readSession,
  updateMessage,
  upsertCompactedSession
} = require('../src/server/services/session-service');
const { estimateSessionContext } = require('../src/server/services/context-estimate-service');
const { estimateMessageTokens } = require('../src/server/services/compaction-planner');
const { startServer } = require('../server');

let server;
let baseUrl;
let sequence = 0;

function nextRequestId(label) {
  sequence += 1;
  return `handoff:req:${label}-${process.pid}-${sequence}`;
}

function memoryFixture(objective) {
  return {
    objective,
    constraints: ['Keep the archive local.'],
    decisions: ['Measure the exact serialized continuation.'],
    facts: ['Token counts are estimates.'],
    completed: [],
    openIssues: [],
    nextActions: [],
    corrections: []
  };
}

async function createConversation(title, messageCount, textFor = (index) => `Message ${index} content.`) {
  const session = await createSession({ title, aiName: 'ChatGPT' });
  for (let index = 0; index < messageCount; index += 1) {
    await addMessage(session.id, {
      sender: index % 2 === 0 ? 'me' : 'bot',
      text: textFor(index)
    });
  }
  return readSession(session.id);
}

async function createV2Child(title) {
  const parent = await createConversation(
    title,
    12,
    (index) => `Source ${index + 1}: ${'Context details. '.repeat(220)}`
  );
  const requestId = nextRequestId('estimate-v2');
  const planned = await planSessionCompaction(parent.id, { requestId, providerKey: 'chatgpt' });
  assert.ok(planned.nextBatch, 'expected an eligible batch');
  const saved = await upsertCompactedSession(parent.id, {
    planId: planned.planId,
    requestId,
    providerKey: 'chatgpt',
    memory: memoryFixture(`Continue ${title}.`)
  });
  return {
    parent: await readSession(parent.id),
    child: await readSession(saved.session.id)
  };
}

test.before(async () => {
  await fs.rm(tempDataDir, { recursive: true, force: true });
  await ensureBaseFiles();
  server = await startServer({ port: 0, host: '127.0.0.1' });
  baseUrl = server.localChatUrl;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await fs.rm(tempDataDir, { recursive: true, force: true });
});

test('empty conversations return zero archive tokens and exact serialized continuation metadata', async () => {
  const session = await createSession({ title: 'Empty estimate', aiName: 'ChatGPT' });
  const exported = await getSessionExport(session.id);
  const estimate = await estimateSessionContext(session.id);

  assert.equal(estimate.sessionId, session.id);
  assert.equal(estimate.kind, 'normal');
  assert.equal(estimate.partialHistory, false);
  assert.equal(estimate.messageCount, 0);
  assert.equal(estimate.archived.messageCount, 0);
  assert.equal(estimate.archived.estimatedTokens, 0);
  assert.equal(estimate.workingContext.available, true);
  assert.equal(estimate.workingContext.estimatedTokens, exported.context.estimatedTokens);
  assert.equal(estimate.compaction.status, 'noop');
  assert.equal(estimate.compaction.reason, 'no_eligible_messages');
  assert.equal(estimate.observedTail.appendedMessageCount, 0);
  assert.equal(estimate.observedTail.appendedEstimatedTokens, 0);
  assert.equal(JSON.stringify(estimate).includes('Below is the context'), false);
});

test('normal conversations report exact serialized working context and linear-size archive estimates', async () => {
  const sentinel = 'SECRET_TRANSCRIPT_MARKER_SHOULD_NOT_LEAK';
  const session = await createConversation(
    'Large estimate',
    320,
    (index) => `${sentinel} message ${index}: ${'Wide archive content. '.repeat(25)}`
  );
  const exported = await getSessionExport(session.id);
  const estimate = await estimateSessionContext(session.id);
  const expectedArchive = session.messages.reduce((total, message) => total + estimateMessageTokens(message), 0);

  assert.equal(estimate.archived.estimatedTokens, expectedArchive);
  assert.equal(estimate.workingContext.estimatedTokens, exported.context.estimatedTokens);
  assert.equal(estimate.workingContext.kind, 'full-transcript');
  assert.equal(estimate.compaction.status, 'ready');
  assert.equal(estimate.compaction.beforeTokens, exported.context.estimatedTokens);
  assert.equal(estimate.compaction.afterTokens, estimate.compaction.estimatedContinuationTokens);
  assert.ok(estimate.compaction.afterTokens < estimate.compaction.beforeTokens);
  assert.ok(estimate.compaction.reductionTokens > 0);
  assert.ok(estimate.compaction.retainedMessages > 0);
  assert.equal(JSON.stringify(estimate).includes(sentinel), false);
  assert.equal(JSON.stringify(estimate).includes('Message 1 content'), false);
  assert.doesNotMatch(JSON.stringify(estimate), /"messages"|"text"|"batch"\s*:/);

  const response = await fetch(`${baseUrl}/api/sessions/${session.id}/context-estimate`);
  assert.equal(response.status, 200);
  const routeEstimate = await response.json();
  assert.equal(routeEstimate.sessionId, session.id);
  assert.equal(routeEstimate.workingContext.estimatedTokens, exported.context.estimatedTokens);
  assert.equal(JSON.stringify(routeEstimate).includes(sentinel), false);

  const badAnchor = await fetch(`${baseUrl}/api/sessions/${session.id}/context-estimate?anchorMessageId=not-a-message`);
  assert.equal(badAnchor.status, 400);
});

test('compacted v2 sessions distinguish archived size, working context, and compaction estimates', async () => {
  const { parent, child } = await createV2Child('Compacted estimate');
  const exported = await getSessionExport(child.id);
  const estimate = await estimateSessionContext(child.id);
  const expectedArchive = parent.messages.reduce((total, message) => total + estimateMessageTokens(message), 0);

  assert.equal(estimate.sessionId, child.id);
  assert.equal(estimate.kind, 'compacted');
  assert.equal(estimate.compactionVersion, 2);
  assert.equal(estimate.partialHistory, true);
  assert.equal(estimate.archived.estimatedTokens, expectedArchive);
  assert.equal(estimate.archived.messageCount, parent.messages.length);
  assert.equal(estimate.workingContext.kind, 'compacted');
  assert.equal(estimate.workingContext.estimatedTokens, exported.context.estimatedTokens);
  assert.equal(estimate.workingContext.coveredMessageCount, exported.context.coveredMessageCount);
  assert.equal(estimate.workingContext.retainedMessageCount, exported.context.retainedMessageCount);
  assert.equal(estimate.compaction.rebuildRequired, false);
  assert.equal(estimate.compaction.status, 'noop');
  assert.equal(estimate.compaction.reason, 'no_eligible_messages');
  assert.equal(estimate.compaction.afterTokens, estimate.workingContext.estimatedTokens);
  assert.ok(estimate.compaction.retainedMessages > 0);

  await addMessage(child.id, { sender: 'me', text: 'Fresh appended message after compaction.' });
  const before = estimate.workingContext.estimatedTokens;
  const after = await estimateSessionContext(child.id);
  const updatedExport = await getSessionExport(child.id);
  assert.equal(after.workingContext.estimatedTokens, updatedExport.context.estimatedTokens);
  assert.ok(after.workingContext.estimatedTokens > before);
  assert.equal(after.contextBoundaryMessageId, (await readSession(child.id)).messages.at(-1).id);
});

test('legacy V1 sessions remain estimable and report rebuild-required compaction metadata', async () => {
  const parent = await createConversation('Legacy estimate', 4);
  const compacted = await upsertCompactedSession(parent.id, {
    requestId: nextRequestId('estimate-v1'),
    compactedMessage: 'Legacy continuation summary.',
    providerKey: 'chatgpt'
  });
  await addMessage(compacted.session.id, { sender: 'me', text: 'Legacy continuation tail.' });
  const child = await readSession(compacted.session.id);
  const exported = await getSessionExport(child.id);
  const estimate = await estimateSessionContext(child.id);

  assert.equal(estimate.kind, 'compacted');
  assert.equal(estimate.compactionVersion, 1);
  assert.equal(estimate.partialHistory, true);
  assert.equal(estimate.workingContext.available, true);
  assert.equal(estimate.workingContext.estimatedTokens, exported.context.estimatedTokens);
  assert.equal(estimate.compaction.rebuildRequired, true);
  assert.ok(estimate.archived.estimatedTokens > 0);
});

test('stale compacted coverage reports unavailable working context without leaking content', async () => {
  const { parent, child } = await createV2Child('Stale estimate');
  await updateMessage(parent.id, parent.messages[0].id, { text: 'Changed covered source message.' });
  const estimate = await estimateSessionContext(child.id);

  assert.equal(estimate.workingContext.available, false);
  assert.equal(estimate.workingContext.estimatedTokens, null);
  assert.equal(estimate.workingContext.reason, 'compaction_invalidated');
  assert.ok(estimate.archived.estimatedTokens > 0);
  assert.equal(JSON.stringify(estimate).includes('Changed covered source message.'), false);
});

test('observed tail estimates count only messages after the anchor in the archive', async () => {
  const session = await createConversation('Anchor estimate', 5, (index) => `Anchor message ${index + 1}.`);
  const anchor = session.messages[1].id;
  const anchored = await estimateSessionContext(session.id, { anchorMessageId: anchor });
  const expectedTail = session.messages.slice(2).reduce((total, message) => total + estimateMessageTokens(message), 0);

  assert.equal(anchored.observedTail.anchorFound, true);
  assert.equal(anchored.observedTail.appendedMessageCount, 3);
  assert.equal(anchored.observedTail.appendedEstimatedTokens, expectedTail);
  assert.equal(anchored.contextBoundaryMessageId, session.messages.at(-1).id);

  const all = await estimateSessionContext(session.id);
  assert.equal(all.observedTail.appendedMessageCount, 5);
  assert.equal(all.observedTail.anchorMessageId, null);

  const missing = await estimateSessionContext(session.id, {
    anchorMessageId: 'msg_1700000000000_deadbeef'
  });
  assert.equal(missing.observedTail.anchorFound, false);
  assert.equal(missing.observedTail.appendedMessageCount, 0);
});

test('local preview and meter account for pins and subsequent batches keep the exact run configuration', async () => {
  const { advanceSessionCompaction, mutatePinnedMemory } = require('../src/server/services/session-service');
  const { compactionPlanningOptions } = require('../src/server/services/compaction-plan-service');
  const { estimateTokens } = require('../src/server/services/compaction-planner');
  const { buildCompactionPromptV2 } = require('../browser-extension/compaction-prompt-v2');
  const parent = await createConversation('Frozen settings', 8, () => 'a'.repeat(6200));
  await mutatePinnedMemory(parent.id, { action: 'create', revision: 0, text: 'Pinned context. '.repeat(1000) });
  const preferences = {
    preset: 'custom',
    summaryTargetTokens: 2400,
    retainTokens: 5000,
    focus: 'Record exact URLs.\nΔ'
  };
  const options = {
    preferences,
    providerBudget: 8500,
    providerKey: 'chatgpt',
    requestId: nextRequestId('preferences')
  };
  const preview = await planSessionCompaction(parent.id, { ...options, previewOnly: true });
  assert.equal(preview.planId, undefined);
  assert.equal(preview.nextBatch, undefined);
  const estimate = await estimateSessionContext(parent.id, {
    planning: compactionPlanningOptions({ ...preferences, focus: '' }, options.providerBudget)
  });
  assert.equal(estimate.compaction.afterTokens, preview.preview.afterTokens);
  assert.equal(estimate.compaction.retainedMessages, preview.estimates.retainedMessages);
  assert.equal(estimate.compaction.overflow, preview.preview.overflow);
  assert.ok(preview.preview.pinTokens > 0);
  assert.ok(preview.preview.overflow);
  const plan = await planSessionCompaction(parent.id, options);
  assert.ok(plan.coverageEnd > plan.nextBatch.endNumber);
  const request = {
    providerKey: options.providerKey,
    planId: plan.planId,
    requestId: plan.requestId,
    memory: memoryFixture('Frozen run')
  };
  await assert.rejects(advanceSessionCompaction(parent.id, { ...request, preferences: { preset: 'aggressive' } }), {
    status: 400
  });
  preferences.focus = 'A different run';
  preferences.summaryTargetTokens = 2000;
  const next = await advanceSessionCompaction(parent.id, request);
  assert.deepEqual(next.settings, plan.settings);
  assert.equal(next.summaryTargetTokens, 2400);
  assert.equal(next.providerBudget, plan.providerBudget);
  assert.equal(next.coverageEnd, plan.coverageEnd);
  const prompt = buildCompactionPromptV2({
    messages: next.nextBatch.messages,
    requestId: next.requestId,
    summaryTargetTokens: next.summaryTargetTokens,
    previousMemory: next.previousMemory,
    settings: next.settings
  });
  assert.equal(next.estimates.promptTokens, estimateTokens(prompt));
  assert.doesNotMatch(prompt, /A different run|Pinned context/);
  assert.equal((await planSessionCompaction(parent.id, { providerKey: 'chatgpt' })).settings, undefined);
  await assert.rejects(planSessionCompaction(parent.id, { preferences: { preset: 'custom' } }), { status: 400 });
});

test('preview and execution agree at an exact request budget and one token below', async () => {
  const { createCompactionRequestId, buildCompactionPromptV2 } = require('../browser-extension/content-compaction');
  const { estimateTokens } = require('../src/server/services/compaction-planner');
  const parent = await createConversation('Exact preview boundary', 2, (index) => (index ? 'new' : 'old'));
  // Separate the messages into two exchanges so only the oldest is eligible.
  await updateMessage(parent.id, parent.messages[1].id, { text: 'new', sender: 'me' });
  const preferences = { preset: 'custom', summaryTargetTokens: 2000, retainTokens: 0, focus: 'focus' };
  const requestId = createCompactionRequestId();
  const prompt = buildCompactionPromptV2({
    requestId,
    settings: preferences,
    messages: parent.messages.slice(0, 1),
    summaryTargetTokens: 2000
  });
  const exactBudget = estimateTokens(prompt) + 2000;
  for (const providerBudget of [exactBudget, exactBudget - 1]) {
    const options = { preferences, providerBudget, requestId };
    const preview = await planSessionCompaction(parent.id, {
      ...options,
      previewOnly: true
    });
    const execution = await planSessionCompaction(parent.id, options);
    assert.equal(preview.status, execution.status);
    assert.equal(preview.reason, execution.reason);
    assert.deepEqual(preview.preview, execution.preview);
    assert.equal(preview.estimates.promptTokens, execution.estimates.promptTokens);
    assert.equal(preview.planId, undefined);
    assert.equal(preview.nextBatch, undefined);
    assert.equal(execution.status, providerBudget === exactBudget ? 'ready' : 'noop');
  }
});
