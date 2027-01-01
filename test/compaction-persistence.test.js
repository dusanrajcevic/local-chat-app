const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const tempDataDir = path.join(os.tmpdir(), `local-chat-compaction-persistence-${process.pid}-${Date.now()}`);
process.env.LOCAL_CHAT_DATA_DIR = tempDataDir;
process.env.PORT = '0';
delete process.env.LOCAL_CHAT_AUTH_TOKEN;

const { startServer } = require('../server');
const { writeJson } = require('../src/server/storage/file-store');
const { findSessionFile } = require('../src/server/storage/file-store');
const { readSessionRecord } = require('../src/server/storage/record-validation');
const { clearCompactionPlansForTests } = require('../src/server/services/compaction-plan-store');
const { computeCoveredMessagesDigest } = require('../src/server/services/compaction-contract');
const { upsertCompactedSession } = require('../src/server/services/session-service');

let server;
let baseUrl;

function memoryFor(objective, extra = {}) {
  return {
    objective,
    constraints: extra.constraints || ['Keep loopback access.'],
    decisions: extra.decisions || ['Use v2 compaction.'],
    facts: extra.facts || ['The parent owns the archive.'],
    completed: extra.completed || ['Planned and committed the batch.'],
    openIssues: extra.openIssues || [],
    nextActions: extra.nextActions || ['Continue the conversation.'],
    corrections: extra.corrections || [],
    ...(extra.artifacts ? { artifacts: extra.artifacts } : {})
  };
}

async function json(pathname, options = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options
  });
  const data = await res.json().catch(() => ({}));
  return { res, data };
}

async function createParent(title) {
  const result = await json('/api/sessions', {
    method: 'POST',
    body: JSON.stringify({ title, aiName: 'ChatGPT' })
  });
  assert.equal(result.res.status, 201, JSON.stringify(result.data));
  return result.data;
}

async function addApiMessage(sessionId, text, options = {}) {
  const result = await json(`/api/sessions/${sessionId}/messages`, {
    method: 'POST',
    body: JSON.stringify({ text, sender: options.sender || 'me', ...(options.body || {}) }),
    ...(options.headers ? { headers: options.headers } : {})
  });
  assert.ok([200, 201].includes(result.res.status), JSON.stringify(result.data));
  return result.data;
}

async function createLongParent(title, messageCount = 40, label = 'long') {
  const parent = await createParent(title);
  const messages = [];
  for (let index = 0; index < messageCount; index += 1) {
    const text = `${label}-${index + 1} ` + 'context details '.repeat(230);
    messages.push(
      await addApiMessage(parent.id, text, {
        sender: index % 2 === 0 ? 'me' : 'bot',
        body: { providerKey: 'chatgpt' }
      })
    );
  }
  return { parent, messages };
}

async function plan(parentOrChildId, body = {}) {
  return json(`/api/sessions/${parentOrChildId}/compaction/plan`, {
    method: 'POST',
    body: JSON.stringify(body)
  });
}

async function commit(planResponse, requestId, memory, extra = {}) {
  return json(`/api/sessions/${extra.sessionId}/compaction`, {
    method: 'PUT',
    body: JSON.stringify({
      planId: planResponse.planId,
      requestId,
      providerKey: 'chatgpt',
      memory,
      ...(extra.body || {})
    })
  });
}

async function readActiveSession(id) {
  const found = await findSessionFile(id, true);
  assert.ok(found, `session ${id} should exist`);
  return { found, session: await readSessionRecord(found.filePath, { expectedId: id, trashed: found.trashed }) };
}

async function rewriteSessionFile(id, mutate) {
  const { found, session } = await readActiveSession(id);
  mutate(session);
  await writeJson(found.filePath, session);
}

test.before(async () => {
  await fs.rm(tempDataDir, { recursive: true, force: true });
  server = await startServer({ port: 0, host: '127.0.0.1' });
  baseUrl = server.localChatUrl;
});

test.afterEach(() => {
  delete process.env.LOCAL_CHAT_COMPACTION_PLAN_TTL_MS;
  clearCompactionPlansForTests();
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await fs.rm(tempDataDir, { recursive: true, force: true });
});

test('plan is read-only, works from either session, and hides server snapshot metadata', async () => {
  const { parent, messages } = await createLongParent('Plan response shape');
  assert.equal(messages.length, 40);

  const planned = await plan(parent.id, { requestId: 'handoff:req:plan-shape-0001' });
  assert.equal(planned.res.status, 200, JSON.stringify(planned.data));
  assert.match(planned.data.planId, /^plan:\d+:[a-f0-9]{16}$/);
  assert.ok(!Number.isNaN(Date.parse(planned.data.expiresAt)));
  assert.equal(planned.data.status, 'ready');
  assert.equal(planned.data.parentSessionId, parent.id);
  assert.equal(planned.data.previousMemory, null);
  assert.ok(Array.isArray(planned.data.nextBatch.messages));
  assert.ok(planned.data.nextBatch.count > 0);
  assert.ok(planned.data.nextBatch.count < messages.length);
  assert.equal(planned.data.estimates.estimator, 'utf8-bytes-divided-by-4-v1');
  assert.ok(planned.data.estimates.totalRequestTokens <= planned.data.estimates.inputTokenLimit);

  const serialized = JSON.stringify(planned.data);
  for (const hidden of ['snapshot', 'coveredDigest', 'baseChildRevision', 'plannedCutoff', 'lastCoveredMessageId']) {
    assert.equal(serialized.includes(hidden), false, `plan response must not expose ${hidden}`);
  }

  const storedParent = await readActiveSession(parent.id);
  assert.equal(storedParent.session.compactedSessionId, null);
  const sessions = await json('/api/sessions');
  assert.equal(
    sessions.data.some((session) => session.parentSessionId === parent.id),
    false
  );

  // A second plan can resolve through the parent. Empty and trashed sessions reject with replan.
  const empty = await createParent('Empty plan');
  const emptyPlan = await plan(empty.id);
  assert.equal(emptyPlan.res.status, 409);
  assert.equal(emptyPlan.data.action, 'replan');

  const trashedParent = await createParent('Trashed plan');
  await json(`/api/sessions/${trashedParent.id}`, { method: 'DELETE' });
  const trashedPlan = await plan(trashedParent.id);
  assert.equal(trashedPlan.res.status, 409);
  assert.equal(trashedPlan.data.code, 'session_trashed');
  assert.equal(trashedPlan.data.action, 'replan');
});

test('v2 commit creates one linked child, preserves appended messages, and hides snapshot from model output', async () => {
  const { parent, messages } = await createLongParent('Commit with append');
  const planned = await plan(parent.id, { requestId: 'handoff:req:commit-append-0001', providerKey: 'chatgpt' });
  assert.equal(planned.res.status, 200, JSON.stringify(planned.data));
  const plannedIds = planned.data.nextBatch.messages.map((message) => message.id);
  const coveredCount = plannedIds.length;

  const appended = await addApiMessage(parent.id, 'post-plan append marker survives compaction', {
    sender: 'me',
    body: { providerKey: 'chatgpt' }
  });

  const memory = memoryFor('Keep the appended marker outside coverage.');
  const committed = await commit(planned.data, 'handoff:req:commit-append-0001', memory, {
    sessionId: parent.id
  });
  assert.equal(committed.res.status, 201, JSON.stringify(committed.data));
  assert.equal(committed.data.kind, 'compacted');
  assert.equal(committed.data.parentSessionId, parent.id);

  const { session: storedParent } = await readActiveSession(parent.id);
  const { session: child } = await readActiveSession(committed.data.id);
  assert.equal(storedParent.compactedSessionId, child.id);
  assert.equal(child.compaction.version, 2);
  assert.deepEqual(child.compaction.memory, memory);
  assert.equal(child.compaction.text.includes('## Objective'), true);
  assert.equal(child.compaction.snapshot.parentSessionId, parent.id);
  assert.equal(child.compaction.snapshot.coveredMessageCount, coveredCount);
  assert.equal(child.compaction.snapshot.lastCoveredMessageId, plannedIds.at(-1));
  assert.equal(
    child.compaction.snapshot.coveredDigest,
    computeCoveredMessagesDigest(storedParent.messages.slice(0, coveredCount))
  );
  assert.equal(child.compaction.snapshot.plannedCutoff.messageCount, messages.length);
  assert.equal(child.compaction.snapshot.plannedCutoff.lastMessageId, messages.at(-1).id);
  assert.equal(child.compaction.sourceMessageCount, coveredCount);
  assert.equal(child.compaction.throughMessageId, plannedIds.at(-1));

  assert.deepEqual(
    child.messages.map((message) => message.id),
    storedParent.messages.slice(coveredCount).map((message) => message.id)
  );
  assert.equal(child.messages.at(-1).id, appended.id);
  assert.equal(child.messages.at(-1).text, 'post-plan append marker survives compaction');
  assert.equal(child.messages.at(-1).createdAt, appended.createdAt);
  assert.equal(child.messages.at(-1).providerKey, 'chatgpt');

  // Plan can resolve the child to the same canonical parent and starts from the verified boundary.
  const secondPlan = await plan(child.id, { requestId: 'handoff:req:commit-rolling-0001', providerKey: 'chatgpt' });
  assert.equal(secondPlan.res.status, 200, JSON.stringify(secondPlan.data));
  assert.equal(secondPlan.data.parentSessionId, parent.id);
  assert.deepEqual(secondPlan.data.previousMemory, memory);
});

test('rolling v2 commits accept append-only growth after planning and preserve the newest arrival', async () => {
  const { parent } = await createLongParent('Rolling append acceptance', 40, 'rolling');
  const firstPlan = await plan(parent.id, { requestId: 'handoff:req:rolling-first-0001', providerKey: 'chatgpt' });
  assert.equal(firstPlan.res.status, 200, JSON.stringify(firstPlan.data));
  const firstMemory = memoryFor('First rolling memory.');
  const first = await commit(firstPlan.data, 'handoff:req:rolling-first-0001', firstMemory, {
    sessionId: parent.id
  });
  assert.equal(first.res.status, 201, JSON.stringify(first.data));
  const childId = first.data.id;

  for (let index = 0; index < 40; index += 1) {
    await addApiMessage(childId, `rolling-next-${index + 1} ` + 'more details '.repeat(230), {
      sender: index % 2 === 0 ? 'me' : 'bot',
      body: { providerKey: 'chatgpt' }
    });
  }

  const secondPlan = await plan(childId, { requestId: 'handoff:req:rolling-second-0001', providerKey: 'chatgpt' });
  assert.equal(secondPlan.res.status, 200, JSON.stringify(secondPlan.data));
  assert.equal(secondPlan.data.status, 'ready');
  assert.deepEqual(secondPlan.data.previousMemory, firstMemory);
  const secondCoveredCount = secondPlan.data.nextBatch.endNumber;

  // Append-only growth after planning may land through either view.
  const appended = await addApiMessage(parent.id, 'arrival after rolling plan', {
    sender: 'bot',
    body: { providerKey: 'chatgpt', idempotencyKey: 'rolling-late-arrival-0001' }
  });

  const secondMemory = memoryFor('Updated rolling memory.', { facts: ['The late arrival is retained.'] });
  const second = await commit(secondPlan.data, 'handoff:req:rolling-second-0001', secondMemory, {
    sessionId: childId
  });
  assert.equal(second.res.status, 200, JSON.stringify(second.data));
  assert.equal(second.data.id, childId);

  const { session: storedParent } = await readActiveSession(parent.id);
  const { session: storedChild } = await readActiveSession(childId);
  assert.deepEqual(storedChild.compaction.memory, secondMemory);
  assert.equal(storedChild.compaction.snapshot.coveredMessageCount, secondCoveredCount);
  assert.equal(storedChild.compaction.snapshot.plannedCutoff.messageCount, storedParent.messages.length - 1);
  assert.equal(storedChild.messages.at(-1).id, appended.id);
  assert.equal(storedChild.messages.at(-1).text, 'arrival after rolling plan');
  assert.deepEqual(
    storedChild.messages.map((message) => message.id),
    storedParent.messages.slice(secondCoveredCount).map((message) => message.id)
  );
  assert.equal(storedParent.compactedSessionId, childId);
});

test('identical v2 retries survive missing or expired plans without resetting newer child state', async () => {
  const { parent } = await createLongParent('Idempotent v2 retry');
  const planned = await plan(parent.id, { requestId: 'handoff:req:v2-retry-0001', providerKey: 'chatgpt' });
  const memory = memoryFor('Retry safely.');
  const first = await commit(planned.data, 'handoff:req:v2-retry-0001', memory, { sessionId: parent.id });
  assert.equal(first.res.status, 201, JSON.stringify(first.data));

  await addApiMessage(first.data.id, 'newer child continuation', {
    sender: 'me',
    body: { providerKey: 'chatgpt' }
  });
  clearCompactionPlansForTests();
  const beforeRetry = await readActiveSession(first.data.id);
  assert.ok(beforeRetry.session.messages.length >= 1);
  assert.equal(beforeRetry.session.messages.at(-1).text, 'newer child continuation');

  const retry = await commit(planned.data, 'handoff:req:v2-retry-0001', memory, { sessionId: parent.id });
  assert.equal(retry.res.status, 200, JSON.stringify(retry.data));
  assert.equal(retry.data.id, first.data.id);
  const afterRetry = await readActiveSession(first.data.id);
  assert.equal(afterRetry.session.compaction.createdAt, beforeRetry.session.compaction.createdAt);
  assert.equal(afterRetry.session.messages.length, beforeRetry.session.messages.length);
  assert.equal(afterRetry.session.messages.at(-1).text, 'newer child continuation');

  // Changing the payload is rejected before any plan lookup, even with an expired plan.
  const changed = await commit(planned.data, 'handoff:req:v2-retry-0001', memoryFor('Changed payload.'), {
    sessionId: parent.id
  });
  assert.equal(changed.res.status, 409);
  assert.equal(changed.data.code, 'request_conflict');
  const afterConflict = await readActiveSession(first.data.id);
  assert.deepEqual(afterConflict.session.compaction.memory, memory);
  assert.equal(afterConflict.session.messages.length, beforeRetry.session.messages.length);
});

test('identical v2 retries do not consume or delete another active plan', async () => {
  const { getCompactionPlan } = require('../src/server/services/compaction-plan-store');
  const { parent } = await createLongParent('Retry plan isolation');
  const planA = await plan(parent.id, { requestId: 'handoff:req:retry-plan-a-0001', providerKey: 'chatgpt' });
  const planB = await plan(parent.id, { requestId: 'handoff:req:retry-plan-b-0001', providerKey: 'chatgpt' });
  assert.equal(planA.res.status, 200, JSON.stringify(planA.data));
  assert.equal(planB.res.status, 200, JSON.stringify(planB.data));

  const memory = memoryFor('Retry must keep unrelated plans active.');
  const first = await commit(planA.data, 'handoff:req:retry-plan-a-0001', memory, { sessionId: parent.id });
  assert.equal(first.res.status, 201, JSON.stringify(first.data));
  assert.equal(getCompactionPlan(planA.data.planId).status, 'missing');
  assert.equal(getCompactionPlan(planB.data.planId).status, 'active');

  const retry = await json(`/api/sessions/${parent.id}/compaction`, {
    method: 'PUT',
    body: JSON.stringify({
      planId: planB.data.planId,
      requestId: 'handoff:req:retry-plan-a-0001',
      providerKey: 'chatgpt',
      memory
    })
  });
  assert.equal(retry.res.status, 200, JSON.stringify(retry.data));
  assert.equal(retry.data.id, first.data.id);
  assert.equal(getCompactionPlan(planB.data.planId).status, 'active');
});

test('missing, expired, and not-ready plans reject with 409 replan', async () => {
  const { parent } = await createLongParent('Plan failures');
  const memory = memoryFor('Should not commit.');

  const unknown = await json(`/api/sessions/${parent.id}/compaction`, {
    method: 'PUT',
    body: JSON.stringify({
      planId: 'plan:1700000000000:deadbeefdeadbeef',
      requestId: 'handoff:req:unknown-plan-0001',
      memory
    })
  });
  assert.equal(unknown.res.status, 409);
  assert.equal(unknown.data.code, 'plan_not_found');
  assert.equal(unknown.data.action, 'replan');

  const missing = await json(`/api/sessions/${parent.id}/compaction`, {
    method: 'PUT',
    body: JSON.stringify({ requestId: 'handoff:req:missing-plan-0001', memory })
  });
  assert.equal(missing.res.status, 409);
  assert.equal(missing.data.code, 'plan_missing');
  assert.equal(missing.data.action, 'replan');

  process.env.LOCAL_CHAT_COMPACTION_PLAN_TTL_MS = '10';
  const planned = await plan(parent.id, { requestId: 'handoff:req:expired-plan-0001' });
  assert.equal(planned.res.status, 200, JSON.stringify(planned.data));
  await new Promise((resolve) => setTimeout(resolve, 35));
  const expired = await commit(planned.data, 'handoff:req:expired-plan-0001', memory, { sessionId: parent.id });
  assert.equal(expired.res.status, 409);
  assert.equal(expired.data.code, 'plan_expired');
  assert.equal(expired.data.action, 'replan');
  delete process.env.LOCAL_CHAT_COMPACTION_PLAN_TTL_MS;

  const shortParent = await createParent('No eligible plan');
  for (let index = 0; index < 4; index += 1) {
    await addApiMessage(shortParent.id, `small message ${index + 1}`, {
      sender: index % 2 === 0 ? 'me' : 'bot'
    });
  }
  const noop = await plan(shortParent.id);
  assert.equal(noop.res.status, 200, JSON.stringify(noop.data));
  assert.equal(noop.data.status, 'noop');
  assert.match(noop.data.planId, /^plan:/);
  assert.equal(noop.data.nextBatch, null);
  assert.equal((await readActiveSession(shortParent.id)).session.compactedSessionId, null);
  const noopCommit = await commit(noop.data, 'handoff:req:noop-commit-0001', memory, {
    sessionId: shortParent.id
  });
  assert.equal(noopCommit.res.status, 409);
  assert.equal(noopCommit.data.code, 'plan_not_ready');
  assert.equal(noopCommit.data.action, 'replan');
});

test('prefix edits, deletions, and competing commits between plan and PUT are rejected without stale writes', async () => {
  const { parent } = await createLongParent('Conflict guard');
  const memory = memoryFor('Stale plan must not commit.');

  const editPlan = await plan(parent.id, { requestId: 'handoff:req:stale-edit-0001' });
  const editTarget = editPlan.data.nextBatch.messages[0];
  const edited = await json(`/api/sessions/${parent.id}/messages/${editTarget.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ text: 'Edited prefix after planning' })
  });
  assert.equal(edited.res.status, 200);
  const afterEdit = await commit(editPlan.data, 'handoff:req:stale-edit-0001', memory, { sessionId: parent.id });
  assert.equal(afterEdit.res.status, 409);
  assert.equal(afterEdit.data.code, 'stale_plan_prefix');
  assert.equal(afterEdit.data.action, 'replan');
  assert.equal((await readActiveSession(parent.id)).session.compactedSessionId, null);

  const deletePlan = await plan(parent.id, { requestId: 'handoff:req:stale-delete-0001' });
  const deleteTarget = deletePlan.data.nextBatch.messages[1];
  const removed = await json(`/api/sessions/${parent.id}/messages/${deleteTarget.id}`, { method: 'DELETE' });
  assert.equal(removed.res.status, 200);
  const afterDelete = await commit(deletePlan.data, 'handoff:req:stale-delete-0001', memory, {
    sessionId: parent.id
  });
  assert.equal(afterDelete.res.status, 409);
  assert.equal(afterDelete.data.action, 'replan');
  assert.equal((await readActiveSession(parent.id)).session.compactedSessionId, null);

  // Trashing the parent blocks commit with a replan action too.
  const trashPlan = await plan(parent.id, { requestId: 'handoff:req:stale-trash-0001' });
  await json(`/api/sessions/${parent.id}`, { method: 'DELETE' });
  const afterTrash = await commit(trashPlan.data, 'handoff:req:stale-trash-0001', memory, {
    sessionId: parent.id
  });
  assert.equal(afterTrash.res.status, 409);
  assert.equal(afterTrash.data.action, 'replan');
  await json(`/api/trash/${parent.id}/restore`, { method: 'POST', body: '{}' });

  // Competing commits: only the first wins and the second plan must be replanned.
  const { parent: competeParent } = await createLongParent('Competing commits');
  const planA = await plan(competeParent.id, { requestId: 'handoff:req:compete-a-0001' });
  const planB = await plan(competeParent.id, { requestId: 'handoff:req:compete-b-0001' });
  const first = await commit(planA.data, 'handoff:req:compete-a-0001', memoryFor('First wins.'), {
    sessionId: competeParent.id
  });
  assert.equal(first.res.status, 201, JSON.stringify(first.data));
  const second = await commit(planB.data, 'handoff:req:compete-b-0001', memoryFor('Second loses.'), {
    sessionId: competeParent.id
  });
  assert.equal(second.res.status, 409);
  assert.equal(second.data.code, 'stale_base_revision');
  assert.equal(second.data.action, 'replan');
  const { session: storedCompete } = await readActiveSession(competeParent.id);
  const { session: compactedChild } = await readActiveSession(storedCompete.compactedSessionId);
  assert.equal(compactedChild.compaction.requestId, 'handoff:req:compete-a-0001');
});

test('parent-only appends, suffix edits, deletes, prefix invalidation, and full replan stay consistent', async () => {
  const { parent } = await createLongParent('Paired consistency');
  const firstPlan = await plan(parent.id, { requestId: 'handoff:req:consistency-0001', providerKey: 'chatgpt' });
  const firstMemory = memoryFor('Initial memory.');
  const first = await commit(firstPlan.data, 'handoff:req:consistency-0001', firstMemory, {
    sessionId: parent.id
  });
  assert.equal(first.res.status, 201, JSON.stringify(first.data));
  const childId = first.data.id;
  const boundary = (await readActiveSession(childId)).session.compaction.snapshot.coveredMessageCount;

  // Parent-only append is mirrored to the shared suffix with exact logical IDs, timestamps and retry keys.
  const parentAppend = await addApiMessage(parent.id, 'Parent-side suffix append', {
    sender: 'bot',
    body: { providerKey: 'chatgpt', idempotencyKey: 'parent-append-key-0001', source: 'browser extension' }
  });
  let parentState = (await readActiveSession(parent.id)).session;
  let childState = (await readActiveSession(childId)).session;
  assert.equal(parentState.messages.at(-1).id, parentAppend.id);
  assert.equal(childState.messages.at(-1).id, parentAppend.id);
  assert.equal(childState.messages.at(-1).createdAt, parentAppend.createdAt);
  assert.equal(childState.messages.at(-1).clientIdempotencyKey, 'parent-append-key-0001');
  assert.deepEqual(childState.messages.at(-1), parentState.messages.at(-1));

  // Suffix edit from the child updates the parent copy too.
  const childEdit = await json(`/api/sessions/${childId}/messages/${parentAppend.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ text: 'Edited from child view', sender: 'me' })
  });
  assert.equal(childEdit.res.status, 200, JSON.stringify(childEdit.data));
  parentState = (await readActiveSession(parent.id)).session;
  childState = (await readActiveSession(childId)).session;
  assert.equal(parentState.messages.at(-1).text, 'Edited from child view');
  assert.equal(parentState.messages.at(-1).sender, 'me');
  assert.deepEqual(childState.messages.at(-1), parentState.messages.at(-1));
  assert.equal(childState.compaction.invalidatedAt, undefined);

  // Suffix delete from the parent removes both copies.
  const deleted = await json(`/api/sessions/${parent.id}/messages/${parentAppend.id}`, { method: 'DELETE' });
  assert.equal(deleted.res.status, 200);
  parentState = (await readActiveSession(parent.id)).session;
  childState = (await readActiveSession(childId)).session;
  assert.equal(
    parentState.messages.some((message) => message.id === parentAppend.id),
    false
  );
  assert.equal(
    childState.messages.some((message) => message.id === parentAppend.id),
    false
  );
  assert.equal(childState.compaction.invalidatedAt, undefined);

  // Append enough new long context to make a continuation plan eligible.
  for (let index = 0; index < 12; index += 1) {
    await addApiMessage(parent.id, `rolling-${index + 1} ` + 'pending details '.repeat(230), {
      sender: index % 2 === 0 ? 'me' : 'bot',
      body: { providerKey: 'chatgpt' }
    });
  }
  parentState = (await readActiveSession(parent.id)).session;

  // Prefix edit invalidates v2 memory and blocks continuation with stale plans.
  const stalePlan = await plan(parent.id, { requestId: 'handoff:req:before-invalidate-0001' });
  assert.equal(stalePlan.res.status, 200, JSON.stringify(stalePlan.data));
  assert.ok(stalePlan.data.planId);
  const prefixMessage = parentState.messages[0];
  const prefixEdit = await json(`/api/sessions/${parent.id}/messages/${prefixMessage.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ text: 'Edited covered prefix' })
  });
  assert.equal(prefixEdit.res.status, 200);
  childState = (await readActiveSession(childId)).session;
  assert.ok(childState.compaction.invalidatedAt);
  assert.equal(childState.compaction.invalidatedReason, 'prefix-edited');
  assert.equal(childState.compaction.snapshot.coveredMessageCount, boundary);

  const staleCommit = await commit(stalePlan.data, 'handoff:req:before-invalidate-0001', memoryFor('Stale.'), {
    sessionId: parent.id
  });
  assert.equal(staleCommit.res.status, 409);
  assert.equal(staleCommit.data.action, 'replan');

  const rebuildPlan = await plan(parent.id, { requestId: 'handoff:req:rebuild-after-edit-0001' });
  assert.equal(rebuildPlan.res.status, 200, JSON.stringify(rebuildPlan.data));
  assert.equal(rebuildPlan.data.rebuildRequired, true);
  assert.equal(rebuildPlan.data.previousMemory, null);
  assert.equal(rebuildPlan.data.nextBatch.messages[0].id, parentState.messages[0].id);

  const rebuilt = await commit(rebuildPlan.data, 'handoff:req:rebuild-after-edit-0001', memoryFor('Rebuilt memory.'), {
    sessionId: parent.id
  });
  assert.equal(rebuilt.res.status, 200, JSON.stringify(rebuilt.data));
  assert.equal(rebuilt.data.id, childId);
  childState = (await readActiveSession(childId)).session;
  assert.equal(childState.compaction.invalidatedAt, undefined);
  assert.equal(childState.compaction.invalidatedReason, undefined);
  assert.equal(childState.compaction.memory.objective, 'Rebuilt memory.');
  assert.equal(childState.compaction.snapshot.coveredMessageCount, rebuildPlan.data.nextBatch.endNumber);
});

test('prefix deletion invalidates memory and a subsequent rebuild starts from the new parent beginning', async () => {
  const { parent } = await createLongParent('Prefix deletion');
  const firstPlan = await plan(parent.id, { requestId: 'handoff:req:delete-first-0001' });
  const first = await commit(firstPlan.data, 'handoff:req:delete-first-0001', memoryFor('Before delete.'), {
    sessionId: parent.id
  });
  assert.equal(first.res.status, 201, JSON.stringify(first.data));
  const childId = first.data.id;
  const { session: parentBefore } = await readActiveSession(parent.id);
  const prefixMessage = parentBefore.messages[0];
  const deleted = await json(`/api/sessions/${parent.id}/messages/${prefixMessage.id}`, { method: 'DELETE' });
  assert.equal(deleted.res.status, 200);
  const childAfterDelete = (await readActiveSession(childId)).session;
  assert.equal(childAfterDelete.compaction.invalidatedReason, 'prefix-deleted');

  const rebuild = await plan(parent.id, { requestId: 'handoff:req:delete-rebuild-0001' });
  assert.equal(rebuild.res.status, 200, JSON.stringify(rebuild.data));
  assert.equal(rebuild.data.rebuildRequired, true);
  assert.equal(rebuild.data.previousMemory, null);
  const { session: parentAfterDelete } = await readActiveSession(parent.id);
  assert.equal(rebuild.data.nextBatch.messages[0].id, parentAfterDelete.messages[0].id);
  assert.notEqual(rebuild.data.nextBatch.messages[0].id, prefixMessage.id);
});

test('legacy v1 exports stay readable, first upgrade rebuilds from parent, and stale v1 overwrites are rejected', async () => {
  const { parent } = await createLongParent('Legacy upgrade', 40, 'legacy');

  const legacy = await json(`/api/sessions/${parent.id}/compaction`, {
    method: 'PUT',
    body: JSON.stringify({
      requestId: 'compact:req:legacy-upgrade-0001',
      compactedMessage: 'Legacy plain-text context.',
      providerKey: 'chatgpt'
    })
  });
  assert.equal(legacy.res.status, 201, JSON.stringify(legacy.data));
  const childId = legacy.data.id;

  const exported = await json(`/api/sessions/${childId}/export`);
  assert.equal(exported.res.status, 200);
  assert.equal(exported.data.text.includes('Legacy plain-text context.'), true);

  const upgradePlan = await plan(parent.id, { requestId: 'handoff:req:legacy-upgrade-0001' });
  assert.equal(upgradePlan.res.status, 200, JSON.stringify(upgradePlan.data));
  assert.equal(upgradePlan.data.rebuildRequired, true);
  assert.equal(upgradePlan.data.previousMemory, null);
  const { session: parentState } = await readActiveSession(parent.id);
  assert.equal(upgradePlan.data.nextBatch.messages[0].id, parentState.messages[0].id);
  assert.ok(upgradePlan.data.nextBatch.endNumber < parentState.messages.length);

  const upgraded = await commit(upgradePlan.data, 'handoff:req:legacy-upgrade-0001', memoryFor('Upgraded v2 memory.'), {
    sessionId: parent.id
  });
  assert.equal(upgraded.res.status, 200, JSON.stringify(upgraded.data));
  assert.equal(upgraded.data.id, childId);
  const { session: upgradedChild } = await readActiveSession(childId);
  assert.equal(upgradedChild.compaction.version, 2);
  assert.equal(upgradedChild.compaction.snapshot.coveredMessageCount, upgradePlan.data.nextBatch.endNumber);
  assert.deepEqual(upgradedChild.messages, parentState.messages.slice(upgradePlan.data.nextBatch.endNumber));

  // A stale legacy client cannot overwrite v2 state.
  const staleV1 = await json(`/api/sessions/${parent.id}/compaction`, {
    method: 'PUT',
    body: JSON.stringify({
      requestId: 'compact:req:legacy-upgrade-0002',
      compactedMessage: 'Stale legacy overwrite.'
    })
  });
  assert.equal(staleV1.res.status, 409);
  assert.equal(staleV1.data.code, 'v2_compaction_requires_plan');
  assert.equal(staleV1.data.action, 'replan');
  const afterStale = (await readActiveSession(childId)).session;
  assert.equal(afterStale.compaction.version, 2);
  assert.equal(afterStale.compaction.memory.objective, 'Upgraded v2 memory.');
});

test('conflicting legacy copies require an explicit rebuild-from-parent resolution before overwrite', async () => {
  const { parent } = await createLongParent('Legacy conflict', 40, 'conflict');

  const legacy = await json(`/api/sessions/${parent.id}/compaction`, {
    method: 'PUT',
    body: JSON.stringify({
      requestId: 'compact:req:legacy-conflict-0001',
      compactedMessage: 'Legacy conflict context.'
    })
  });
  assert.equal(legacy.res.status, 201, JSON.stringify(legacy.data));
  const childId = legacy.data.id;

  // Simulate a legacy child copy that diverged from the parent.
  await rewriteSessionFile(childId, (session) => {
    session.messages = [
      {
        id: 'msg_1700000000001_deadbeef',
        sender: 'me',
        text: 'Child-only legacy message',
        createdAt: new Date().toISOString()
      }
    ];
  });

  const blocked = await plan(parent.id, { requestId: 'handoff:req:legacy-conflict-0001' });
  assert.equal(blocked.res.status, 409);
  assert.equal(blocked.data.code, 'legacy_conflict');
  assert.equal(blocked.data.action, 'resolve_legacy_conflict');
  assert.ok(blocked.data.details.conflicts.some((conflict) => conflict.type === 'child-only'));
  assert.equal(blocked.data.details.resolution.retry.rebuildFromParent, true);

  const resolvedPlan = await plan(parent.id, {
    requestId: 'handoff:req:legacy-conflict-0001',
    rebuildFromParent: true
  });
  assert.equal(resolvedPlan.res.status, 200, JSON.stringify(resolvedPlan.data));
  const resolved = await commit(
    resolvedPlan.data,
    'handoff:req:legacy-conflict-0001',
    memoryFor('Resolved from parent.'),
    { sessionId: parent.id }
  );
  assert.equal(resolved.res.status, 200, JSON.stringify(resolved.data));
  const backups = path.join(tempDataDir, '.compaction-conflicts');
  const backup = (await fs.readdir(backups)).find((name) => name.startsWith(childId));
  const preserved = await readSessionRecord(path.join(backups, backup), { expectedId: childId });
  assert.equal(preserved.messages[0].text, 'Child-only legacy message');
  const { session: repairedChild } = await readActiveSession(childId);
  assert.equal(repairedChild.compaction.version, 2);
  const { session: parentAfter } = await readActiveSession(parent.id);
  assert.equal(parentAfter.messages.length, 40);
  assert.ok(parentAfter.messages[0].text.startsWith('conflict-1 '));
  const coveredAfter = repairedChild.compaction.snapshot.coveredMessageCount;
  assert.deepEqual(
    repairedChild.messages.map((message) => message.id),
    parentAfter.messages.slice(coveredAfter).map((message) => message.id)
  );

  await service.updateMessage(parent.id, parentAfter.messages[0].id, { text: 'Redacted archive prefix' });
  const backupPath = path.join(backups, backup);
  const scrubbed = await readSessionRecord(backupPath, { expectedId: childId });
  assert.ok(scrubbed.compaction.invalidatedAt);
  assert.notEqual(scrubbed.compaction.text, preserved.compaction.text);
  assert.equal(scrubbed.messages[0].text, 'Child-only legacy message');
  await service.moveSessionToTrash(parent.id);
  await service.permanentlyDeleteTrashedSession(parent.id);
  await assert.rejects(fs.access(backupPath), { code: 'ENOENT' });
});

test('interrupted v2 compaction recovers exact boundaries, links, metadata, search index, and lifecycle', async () => {
  const {
    setMutationFailureInjectorForTests,
    recoverPendingMutation
  } = require('../src/server/storage/mutation-coordinator');
  const { parent: session } = await createLongParent('Recoverable v2');
  const planned = await plan(session.id, { requestId: 'handoff:req:recover-v2-0001', providerKey: 'chatgpt' });
  assert.equal(planned.res.status, 200, JSON.stringify(planned.data));
  const memory = memoryFor('Recovered boundary memory.');
  const beforeParent = (await readActiveSession(session.id)).session;

  setMutationFailureInjectorForTests((checkpoint) => {
    if (checkpoint === 'upsert-compaction:after-child-write') {
      throw new Error('Injected v2 child failure');
    }
  });
  await assert.rejects(
    () =>
      upsertCompactedSession(session.id, {
        planId: planned.data.planId,
        requestId: 'handoff:req:recover-v2-0001',
        providerKey: 'chatgpt',
        memory
      }),
    /Injected v2 child failure/
  );
  setMutationFailureInjectorForTests(null);
  const { collectSessionSummaries } = require('../test-support/interrupted-storage');
  const orphan = (await collectSessionSummaries()).find(
    (item) => item.parentSessionId === session.id && item.kind === 'compacted'
  );
  assert.ok(orphan);
  assert.equal((await readActiveSession(session.id)).session.compactedSessionId, null);

  await recoverPendingMutation();

  const afterParent = (await readActiveSession(session.id)).session;
  const childId = afterParent.compactedSessionId;
  assert.equal(childId, orphan.id);
  const child = (await readActiveSession(childId)).session;
  const covered = child.compaction.snapshot.coveredMessageCount;
  assert.equal(child.compaction.version, 2);
  assert.deepEqual(child.compaction.memory, memory);
  assert.equal(child.compaction.snapshot.parentSessionId, session.id);
  assert.equal(child.compaction.snapshot.plannedCutoff.messageCount, beforeParent.messages.length);
  assert.deepEqual(
    child.messages.map((message) => message.id),
    beforeParent.messages.slice(covered).map((message) => message.id)
  );
  assert.deepEqual(child.messages, afterParent.messages.slice(covered));

  // Derived search sees the recovered child and its memory markdown.
  const search = await json('/api/search-chats?q=Recovered%20boundary%20memory');
  assert.equal(search.res.status, 200);
  assert.ok(search.data.results.some((result) => result.id === childId));

  // Trash, restore, and permanent deletion keep the recovered v2 pair together.
  await json(`/api/sessions/${session.id}`, { method: 'DELETE' });
  assert.equal((await findSessionFile(session.id, true)).trashed, true);
  await json(`/api/trash/${session.id}/restore`, { method: 'POST', body: '{}' });
  assert.equal((await findSessionFile(session.id, true)).trashed, false);
  assert.equal((await readActiveSession(session.id)).session.compactedSessionId, childId);

  await json(`/api/sessions/${session.id}`, { method: 'DELETE' });
  const permanent = await json(`/api/trash/${session.id}`, { method: 'DELETE' });
  assert.equal(permanent.res.status, 200);
  assert.equal(await findSessionFile(session.id, true), null);
  assert.equal(await findSessionFile(childId, true), null);
});

const service = require('../src/server/services/session-service');

async function createPair(label, objective = 'Initial memory') {
  const { parent, messages } = await createLongParent(label);
  const requestId = 'handoff:req:' + parent.id;
  const first = await plan(parent.id, { requestId });
  const saved = await commit(first.data, requestId, memoryFor(objective), { sessionId: parent.id });
  assert.equal(saved.res.status, 201);
  return { parent, messages, child: (await readActiveSession(saved.data.id)).session, requestId };
}

test('covered deletion blocks stale server, web and desktop continuation including a cached copy', async (t) => {
  const marker = 'synthetic-erased-874ae';
  const { parent, child, messages } = await createPair('Delete marker', marker);
  await service.updateMessage(parent.id, messages[0].id, { text: marker });
  const requestId = 'handoff:req:marker-rebuild';
  const ready = await plan(parent.id, { requestId });
  assert.equal((await commit(ready.data, requestId, memoryFor(marker), { sessionId: parent.id })).res.status, 200);
  const cached = await service.readSession(child.id);
  assert.ok((await service.getSessionExport(child.id)).text.includes(marker));
  await service.deleteMessage(parent.id, messages[0].id);
  const invalid = await service.readSession(child.id);
  assert.ok(invalid.compaction.invalidatedAt);
  assert.ok(!(await service.getSessionExport(parent.id)).text.includes(marker));
  await t.test('HTTP', async () => {
    const response = await json('/api/sessions/' + child.id + '/export');
    assert.equal(response.res.status, 409);
    assert.equal(response.data.action, 'rebuild_from_parent');
    assert.equal(response.data.details.parentSessionId, parent.id);
    assert.ok(!JSON.stringify(response.data).includes(marker));
  });
  for (const exporter of [require('../src/server/services/export-service'), await import('../public/app/export.mjs')]) {
    await t.test('formatter', () => {
      assert.throws(() => exporter.buildChatExportText(invalid), /rebuild/i);
      assert.throws(() => exporter.buildCompactedChatExportText(invalid, () => 'AI'), /rebuild/i);
    });
  }
  await t.test('shared web and Electron clipboard', async () => {
    const { createClipboardController } = await import('../public/app/clipboard.mjs');
    const { createApiClient } = await import('../public/app/api.mjs');
    const writes = [];
    const clipboard = createClipboardController({
      state: { currentSession: cached },
      el: {},
      doc: {},
      win: {},
      api: createApiClient({ baseUrl }),
      exportService: await import('../public/app/export.mjs'),
      navigatorRef: { clipboard: { writeText: (text) => writes.push(text) } }
    });
    await assert.rejects(clipboard.copyEntireChat(), /rebuild/i);
    assert.deepEqual(writes, []);
  });
});

test('forced rebuild discards valid previous memory and coverage', async () => {
  const { child, messages } = await createPair('Forced rebuild');
  const next = await plan(child.id, { rebuildFromParent: true });
  assert.equal(next.data.previousMemory, null);
  assert.equal(next.data.rebuildRequired, true);
  assert.equal(next.data.nextBatch.messages[0].id, messages[0].id);
});

test('short or empty invalidated archive offers parent continuation without a provider batch', async () => {
  const { child, parent, messages } = await createPair('Short archive');
  for (const message of messages) {
    await service.deleteMessage(parent.id, message.id);
    if (message !== messages.at(-2) && message !== messages.at(-1)) continue;
    const next = await plan(child.id, { rebuildFromParent: true });
    assert.equal(next.data.status, 'noop');
    assert.equal(next.data.previousMemory, null);
    assert.equal(next.data.nextBatch, null);
    assert.equal(next.data.continuationSessionId, parent.id);
    const { text } = await service.getSessionExport(next.data.continuationSessionId);
    assert.ok(!text.includes('Initial memory'));
    assert.equal(text.includes(messages.at(-1).text), message === messages.at(-2));
  }
});

const coordinator = require('../src/server/storage/mutation-coordinator');
async function interrupt(checkpoint, operation) {
  coordinator.setMutationFailureInjectorForTests((name) => {
    if (name === checkpoint) throw new Error('synthetic interruption');
  });
  try {
    await assert.rejects(operation, /synthetic interruption/);
  } finally {
    coordinator.setMutationFailureInjectorForTests(null);
  }
}

test('detached deletion cannot be resurrected by retrying the original key', async () => {
  const { parent, child } = await createPair('Deleted retry');
  const body = { text: 'detached-deleted-marker', idempotencyKey: 'detached-delete-0001' };
  const { message } = await service.addMessage(child.id, body);
  await service.moveSessionToTrash(child.id);
  await service.deleteMessage(parent.id, message.id);
  await service.restoreSessionFromTrash(child.id);
  const retry = await service.addMessage(child.id, body).catch((error) => error);
  for (const id of [parent.id, child.id]) {
    assert.ok(!(await service.readSession(id)).messages.some((item) => item.text === body.text));
  }
  assert.equal(retry.status, 409);
  assert.equal(retry.code, 'message_deleted');
  await assert.rejects(service.addMessage(parent.id, body), { code: 'message_deleted' });
});

test('detached restoration reconciles the parent after interrupted restore', async () => {
  const { parent, child, messages } = await createPair('Detached edits');
  await service.moveSessionToTrash(child.id);
  await service.updateMessage(parent.id, messages[0].id, { text: 'changed prefix' });
  await service.deleteMessage(parent.id, messages.at(-1).id);
  const { message } = await service.addMessage(parent.id, { text: 'new arrival', idempotencyKey: 'new-detached-key' });
  await interrupt('compacted-lifecycle:after-child-restore', () => service.restoreSessionFromTrash(child.id));
  await coordinator.recoverPendingMutation();
  const restored = await service.readSession(child.id);
  const archive = await service.readSession(parent.id);
  assert.equal(archive.compactedSessionId, child.id);
  assert.equal(restored.messages.at(-1).id, message.id);
  assert.deepEqual(restored.messages, archive.messages.slice(child.compaction.sourceMessageCount));
  assert.ok(restored.compaction.invalidatedAt);
  await assert.rejects(service.getSessionExport(child.id), { status: 409 });
});

test('detached child with an independent change stays intact in trash until reconciled', async () => {
  const { parent, child } = await createPair('Independent edit');
  await service.moveSessionToTrash(child.id);
  await rewriteSessionFile(child.id, (record) => {
    record.messages[0].text = 'unique copy';
  });
  await assert.rejects(service.restoreSessionFromTrash(child.id), { status: 409, action: 'resolve_legacy_conflict' });
  assert.equal((await service.readSession(parent.id)).compactedSessionId, null);
  const kept = await service.readSession(child.id);
  assert.equal(kept.trashed, true);
  assert.equal(kept.messages[0].text, 'unique copy');
});

for (const operation of ['edit', 'delete', 'V1 replacement']) {
  test('divergent legacy copies survive attempted ' + operation, async () => {
    const parent = await createParent('Diverged');
    await addApiMessage(parent.id, 'Initial message');
    const { session: child } = await upsertCompactedSession(parent.id, {
      requestId: 'compact:req:legacy-before',
      compactedMessage: 'legacy'
    });
    const { message } = await service.addMessage(child.id, { text: 'parent version' });
    await rewriteSessionFile(child.id, (record) => {
      record.messages[0].text = 'child version';
    });
    const before = await Promise.all([parent.id, child.id].map(service.readSession));
    const attempt = {
      edit: () => service.updateMessage(parent.id, message.id, { text: 'replacement' }),
      delete: () => service.deleteMessage(child.id, message.id),
      'V1 replacement': () =>
        upsertCompactedSession(parent.id, { requestId: 'compact:req:legacy-after', compactedMessage: 'another' })
    }[operation];
    await assert.rejects(attempt, { status: 409, action: 'resolve_legacy_conflict' });
    assert.deepEqual(await Promise.all([parent.id, child.id].map(service.readSession)), before);
    await assert.rejects(fs.access(path.join(tempDataDir, '.mutation-journal.json')), { code: 'ENOENT' });
  });
}

for (const checkpoint of ['after-journal-write', 'after-child-write']) {
  test('replacement replay preserves independent child changes ' + checkpoint, async () => {
    const { parent, child } = await createPair('Replay guard');
    const requestId = 'handoff:req:replay-' + checkpoint;
    const next = await plan(child.id, { requestId, rebuildFromParent: true });
    await interrupt('upsert-compaction:' + checkpoint, () =>
      upsertCompactedSession(parent.id, {
        planId: next.data.planId,
        requestId,
        memory: memoryFor('Replacement')
      })
    );
    const before = await readActiveSession(child.id);
    await rewriteSessionFile(child.id, (record) => {
      record.messages.at(-1).text = 'independent edit';
    });
    try {
      await assert.rejects(coordinator.recoverPendingMutation(), { status: 409, code: 'recovery_conflict' });
      assert.equal((await readActiveSession(child.id)).session.messages.at(-1).text, 'independent edit');
      await fs.access(path.join(tempDataDir, '.mutation-journal.json'));
      await assert.rejects(service.getSessionExport(child.id), { code: 'recovery_conflict' });
    } finally {
      await writeJson(before.found.filePath, before.session);
      await coordinator.recoverPendingMutation();
    }
    assert.equal((await service.readSession(child.id)).compaction.requestId, requestId);
  });
}

test('ordinary reads and continuation exports recover interrupted paired edits first', { timeout: 15000 }, async () => {
  const { parent, child, messages } = await createPair('Consistent reads');
  const tail = messages.at(-1);
  await interrupt('update-session-message:after-parent-write', () =>
    service.updateMessage(child.id, tail.id, { text: 'new suffix' })
  );
  assert.equal((await service.readSession(child.id)).messages.at(-1).text, 'new suffix');
  await interrupt('update-session-message:after-parent-write', () =>
    service.updateMessage(parent.id, messages[0].id, { text: 'changed prefix' })
  );
  await assert.rejects(service.getSessionExport(child.id), { code: 'compaction_invalidated' });
  assert.ok((await service.getSessionExport(parent.id)).text.includes('changed prefix'));
});

test('a fresh plan cannot reuse a superseded request identity', async () => {
  const { child, parent, requestId } = await createPair('Superseded request');
  const secondId = 'handoff:req:second-for-supersession';
  const second = await plan(parent.id, { requestId: secondId, rebuildFromParent: true });
  const memory = memoryFor('Current memory');
  assert.equal((await commit(second.data, secondId, memory, { sessionId: child.id })).res.status, 200);
  clearCompactionPlansForTests();
  const fresh = await plan(child.id, { requestId, rebuildFromParent: true });
  assert.equal(fresh.data.status, 'ready');
  const stale = await commit(fresh.data, requestId, memoryFor('Changed memory'), { sessionId: parent.id });
  assert.equal(stale.res.status, 409);
  assert.equal(stale.data.code, 'request_superseded');
  assert.equal((await commit(second.data, secondId, memory, { sessionId: child.id })).res.status, 200);
  assert.deepEqual((await service.readSession(child.id)).compaction.memory, memory);
});

test('restore replay keeps independently changed trash until resolved', async () => {
  const { child } = await createPair('Restore replay guard');
  await service.moveSessionToTrash(child.id);
  await interrupt('restore-session:after-active-write', () => service.restoreSessionFromTrash(child.id));
  const trashFile = path.join(tempDataDir, 'trash', child.id + '.json');
  const trash = await readSessionRecord(trashFile, { trashed: true });
  const edited = structuredClone(trash);
  edited.messages[0].text = 'unique change after interruption';
  await writeJson(trashFile, edited);
  try {
    await assert.rejects(coordinator.recoverPendingMutation(), { code: 'recovery_conflict' });
    assert.deepEqual(await readSessionRecord(trashFile, { trashed: true }), edited);
  } finally {
    await writeJson(trashFile, trash);
    await coordinator.recoverPendingMutation();
  }
});

test('planning without an ID binds the exact generated ID used by the shared serializer', async () => {
  const { buildCompactionPromptV2 } = require('../browser-extension/compaction-prompt-v2');
  const { estimateTokens } = require('../src/server/services/compaction-planner');
  const { parent } = await createLongParent('Generated prompt ID');
  const { data } = await plan(parent.id);
  const memory = memoryFor('Generated ID');
  const mismatch = await commit(data, 'handoff:req:' + 'x'.repeat(145), memory, { sessionId: parent.id });
  assert.equal(mismatch.res.status, 409);
  assert.equal(mismatch.data.code, 'plan_request_mismatch');
  assert.match(data.requestId, /^handoff:req:/);
  const prompt = buildCompactionPromptV2({
    requestId: data.requestId,
    previousMemory: data.previousMemory,
    messages: data.nextBatch.messages,
    summaryTargetTokens: data.estimates.outputTargetTokens
  });
  assert.equal(data.estimates.promptTokens, estimateTokens(prompt));
  assert.equal((await commit(data, data.requestId, memory, { sessionId: parent.id })).res.status, 201);
  assert.equal(
    (await plan(parent.id, { requestId: 'handoff:req:provided-id' })).data.requestId,
    'handoff:req:provided-id'
  );
});

for (const method of ['POST', 'PATCH']) {
  for (const kind of ['normal', 'paired parent', 'compacted']) {
    test('oversized message rejected before ' + method + ' on ' + kind, async () => {
      const parent = await createParent('Storage limit');
      await addApiMessage(parent.id, 'existing');
      const ids = [parent.id];
      if (kind !== 'normal') {
        const { session } = await upsertCompactedSession(parent.id, {
          requestId: 'compact:req:size-test',
          compactedMessage: 'Summary'
        });
        ids.push(session.id);
      }
      const target = kind === 'compacted' ? ids[1] : ids[0];
      const tail = await addApiMessage(target, 'unchanged');
      const files = await Promise.all(ids.map(async (id) => (await findSessionFile(id)).filePath));
      const bytes = () => Promise.all(files.map((file) => fs.readFile(file, 'utf8')));
      const original = await bytes();
      const result = await json('/api/sessions/' + target + '/messages' + (method === 'POST' ? '' : '/' + tail.id), {
        method,
        body: JSON.stringify({ text: 'x'.repeat(2_000_001) })
      });
      const readStatuses = await Promise.all(ids.map(async (id) => (await json('/api/sessions/' + id)).res.status));
      assert.deepEqual({ write: result.res.status, readStatuses }, { write: 400, readStatuses: ids.map(() => 200) });
      assert.match(result.data.error, /too long|2000000/i);
      assert.deepEqual(await bytes(), original);
      await assert.rejects(fs.access(path.join(tempDataDir, '.mutation-journal.json')), { code: 'ENOENT' });
    });
  }
}

test('stored message limit accepts exactly two million characters', async () => {
  const parent = await createParent('Exact limit');
  const message = await addApiMessage(parent.id, 'x'.repeat(2_000_000));
  assert.equal(message.text.length, 2_000_000);
  await service.updateMessage(parent.id, message.id, { text: 'z'.repeat(2_000_000) });
  assert.equal((await service.readSession(parent.id)).messages[0].text.length, 2_000_000);
});

test('oversized direct storage and journal writes preserve the original files', async () => {
  const { parent, child } = await createPair('Journal size limit');
  const message = child.messages[0];
  const text = 'z'.repeat(2_000_001);
  const journalFile = path.join(tempDataDir, '.mutation-journal.json');
  const paths = await Promise.all([parent.id, child.id].map(async (id) => (await findSessionFile(id)).filePath));
  const bytes = () => Promise.all(paths.map((file) => fs.readFile(file, 'utf8')));
  const original = await bytes();
  await assert.rejects(coordinator.addCompactedSessionMessageRecoverably(child.id, { text }), { status: 400 });
  await assert.rejects(coordinator.updateSessionMessageRecoverably(parent.id, message.id, { text }), { status: 400 });
  await assert.rejects(fs.access(journalFile), { code: 'ENOENT' });
  await interrupt('update-session-message:after-journal-write', () =>
    service.updateMessage(child.id, message.id, { text: 'valid update' })
  );
  const journal = JSON.parse(await fs.readFile(journalFile, 'utf8'));
  try {
    await writeJson(journalFile, { ...journal, payload: { ...journal.payload, text } });
    await assert.rejects(coordinator.recoverPendingMutation(), /2000000/);
    assert.deepEqual(await bytes(), original);
  } finally {
    await writeJson(journalFile, journal);
    await coordinator.recoverPendingMutation();
  }
  assert.equal((await service.readSession(child.id)).messages[0].text, 'valid update');
});

test('multi-batch compaction stages only validated memory and commits the original cutoff once', async () => {
  const { parent } = await createLongParent('Batch staging', 12);
  const initial = await plan(parent.id);
  const saved = await commit(initial.data, initial.data.requestId, memoryFor('Old memory'), { sessionId: parent.id });
  const childId = saved.data.id;
  for (const label of ['first', 'second', 'tail']) {
    await addApiMessage(childId, label + 'x'.repeat(260000));
  }
  const before = (await readActiveSession(childId)).session;
  const first = (await plan(childId, { providerKey: 'chatgpt' })).data;
  assert.equal(first.protocolVersion, 2);
  assert.ok(first.nextBatch.endNumber < first.coverageEnd);
  assert.equal(first.previousMemory.objective, 'Old memory');
  const stage = (batch, memory) =>
    json(`/api/sessions/${childId}/compaction/next`, {
      method: 'POST',
      body: JSON.stringify({ planId: batch.planId, requestId: batch.requestId, memory, providerKey: 'chatgpt' })
    });
  const save = (batch, memory) => commit(batch, batch.requestId, memory, { sessionId: childId });
  assert.equal((await save(first, memoryFor('Premature'))).data.code, 'plan_incomplete');
  assert.equal((await stage(first, {})).res.status, 400);
  const oversized = memoryFor('Too big', { facts: Array(8).fill('x'.repeat(1900)) });
  assert.equal((await stage(first, oversized)).res.status, 400);
  assert.deepEqual((await readActiveSession(childId)).session, before);
  const appended = await addApiMessage(childId, 'Late arrival');
  const intermediate = memoryFor('First stage');
  const next = await stage(first, intermediate);
  assert.equal(next.res.status, 200);
  const second = next.data;
  assert.equal(second.planId, first.planId);
  assert.equal(second.expiresAt, first.expiresAt);
  assert.notEqual(second.requestId, first.requestId);
  assert.equal(second.nextBatch.startIndex, first.nextBatch.endNumber);
  assert.equal(second.nextBatch.endNumber, first.coverageEnd);
  assert.deepEqual(second.previousMemory, intermediate);
  assert.equal((await stage(first, intermediate)).data.code, 'plan_request_mismatch');
  assert.equal((await stage(second, intermediate)).res.status, 409);
  assert.equal((await save(second, oversized)).res.status, 400);
  const unchanged = (await readActiveSession(childId)).session;
  assert.deepEqual(unchanged.compaction, before.compaction);
  assert.deepEqual(unchanged.messages, [...before.messages, appended]);
  assert.equal((await save(second, memoryFor('Final stage'))).res.status, 200);
  const child = (await readActiveSession(childId)).session;
  assert.equal(child.compaction.sourceMessageCount, first.coverageEnd);
  assert.equal(child.compaction.memory.objective, 'Final stage');
  assert.deepEqual(child.messages, unchanged.messages.slice(-2));
});

test('conditional activation cannot overwrite another tab’s selection', async () => {
  const first = await createParent('First tab');
  const second = await createParent('Second tab');
  const put = (body) => json('/api/active-session', { method: 'PUT', body: JSON.stringify(body) });
  await put({ sessionId: second.id });
  assert.equal((await put({ sessionId: first.id, expectedSessionId: first.id })).res.status, 409);
  assert.equal((await json('/api/active-session')).data.sessionId, second.id);
});

test('another tab changing the active session blocks a pending extension batch', async () => {
  const { parent } = await createLongParent('Active batch', 12);
  const other = await createParent('Other tab');
  const select = (sessionId) => json('/api/active-session', { method: 'PUT', body: JSON.stringify({ sessionId }) });
  await select(parent.id);
  const first = (await plan(parent.id, { requireActive: true })).data;
  assert.equal(first.status, 'ready');
  await select(other.id);
  const pending = await commit(first, first.requestId, memoryFor('Changed selection'), { sessionId: parent.id });
  assert.equal(pending.data.code, 'active_session_changed');
  assert.equal((await plan(parent.id, { requireActive: true })).data.code, 'active_session_changed');
  assert.equal((await readActiveSession(parent.id)).session.compactedSessionId, null);
});

test('conditional activation distinguishes an empty selection from an unconditional request', async () => {
  const first = await createParent('Initial selection');
  const second = await createParent('Concurrent selection');
  const select = (sessionId) =>
    json('/api/active-session', { method: 'PUT', body: JSON.stringify({ sessionId, expectedSessionId: null }) });
  await json('/api/active-session', { method: 'DELETE' });
  assert.equal((await select(first.id)).res.status, 200);
  assert.equal((await select(second.id)).res.status, 409);
  assert.equal((await json('/api/active-session')).data.sessionId, first.id);
});

test('checkpoint restoration preserves the complete current suffix and excludes history from normal reads', async () => {
  const { parent } = await createLongParent('Checkpoint archive', 16);
  let childId;
  for (let index = 0; index < 3; index += 1) {
    const requestId = 'handoff:req:checkpoint-' + index;
    const { data: planned } = await plan(parent.id, { requestId, rebuildFromParent: true });
    assert.equal(planned.nextBatch.endNumber, planned.coverageEnd);
    const result = await commit(planned, requestId, memoryFor('Checkpoint objective ' + index), {
      sessionId: parent.id
    });
    assert.ok(result.res.ok, JSON.stringify(result.data));
    childId ??= result.data.id;
    assert.equal(result.data.id, childId);
    const retry = await commit(planned, requestId, memoryFor('Checkpoint objective ' + index), {
      sessionId: parent.id
    });
    assert.equal(retry.res.status, 200);
    if (index < 2) {
      await addApiMessage(childId, 'Additional question ' + 'context details '.repeat(230));
      await addApiMessage(childId, 'Additional answer ' + 'context details '.repeat(230), { sender: 'bot' });
    }
  }

  const endpoint = '/api/sessions/' + childId + '/compaction/history';
  const history = await json(endpoint);
  assert.equal(history.res.status, 200);
  assert.equal(history.data.revisions.length, 2);
  const first = history.data.revisions.at(-1);
  assert.ok(first.coveredMessageCount < history.data.revisions[0].coveredMessageCount);
  const preview = await json(endpoint + '/' + first.id);
  assert.equal(preview.res.status, 200);
  assert.match(preview.data.text, /Checkpoint objective 0/);
  await addApiMessage(childId, 'Newer question');
  await addApiMessage(parent.id, 'Newer answer', { sender: 'bot' });

  const restore = await json(endpoint + '/' + first.id, {
    method: 'POST',
    body: JSON.stringify({
      requestId: 'handoff:req:checkpoint-restore',
      expectedRevision: preview.data.currentRevision
    })
  });
  assert.equal(restore.res.status, 200, JSON.stringify(restore.data));
  const { session: restored } = await readActiveSession(childId);
  const { session: archive } = await readActiveSession(parent.id);
  assert.deepEqual(restored.messages, archive.messages.slice(first.coveredMessageCount));
  assert.equal(restored.compaction.memory.objective, 'Checkpoint objective 0');
  const normalRead = await json('/api/sessions/' + childId);
  assert.equal(normalRead.data.checkpoints, undefined);
  const exported = await json('/api/sessions/' + childId + '/export');
  assert.doesNotMatch(exported.data.text, /Checkpoint objective [12]/);
  const search = await json('/api/search-chats?q=' + encodeURIComponent('Checkpoint objective 1'));
  assert.deepEqual(search.data.items ?? search.data.results, []);
  assert.equal((await service.listSessions()).filter((session) => session.parentSessionId === parent.id).length, 1);
});

test('detached history is purged recoverably before redacted content can be restored', async () => {
  const { parent, child, messages } = await createPair('Detached checkpoint redaction');
  const requestId = 'handoff:req:detached-checkpoint';
  const { data: planned } = await plan(parent.id, { requestId, rebuildFromParent: true });
  const result = await commit(planned, requestId, memoryFor('Sensitive derived marker'), { sessionId: parent.id });
  assert.ok(result.res.ok);
  await service.moveSessionToTrash(child.id);
  assert.equal((await readActiveSession(child.id)).session.checkpoints.length, 1);
  await interrupt('archive-message-change:after-derived-purge', () =>
    service.updateMessage(parent.id, messages[0].id, { text: 'Redacted' })
  );
  await coordinator.recoverPendingMutation();
  const detached = (await readActiveSession(child.id)).session;
  assert.deepEqual(detached.checkpoints, []);
  assert.doesNotMatch(JSON.stringify(detached), /Sensitive derived marker/);
  assert.equal((await service.readSession(parent.id)).messages[0].text, 'Redacted');
  await service.restoreSessionFromTrash(child.id);
  assert.deepEqual((await readActiveSession(child.id)).session.checkpoints, []);
});

async function saveLegacyCheckpoint(parent, index) {
  return service.upsertCompactedSession(parent.id, {
    requestId: 'handoff:req:checkpoint-legacy-' + index,
    compactedMessage: 'Legacy memory ' + index
  });
}

function historyEndpoint(childId) {
  return '/api/sessions/' + childId + '/compaction/history';
}

function restoreBody(requestId, expectedRevision) {
  return { method: 'POST', body: JSON.stringify({ requestId, expectedRevision }) };
}

for (const failure of ['after-journal-write', 'after-child-write', 'after-parent-write']) {
  test('restoration and checkpoint insertion replay once at ' + failure, async () => {
    const parent = await createParent('Restore recovery');
    await addApiMessage(parent.id, 'Initial archive');
    const { session: child } = await saveLegacyCheckpoint(parent, 0);
    await addApiMessage(parent.id, 'Later archive');
    await saveLegacyCheckpoint(parent, 1);

    const history = historyEndpoint(child.id);
    const revisionId = (await json(history)).data.revisions[0].id;
    const url = history + '/' + revisionId;
    const { data: preview } = await json(url);
    const requestId = 'handoff:req:restore-' + failure;
    const args = { requestId, expectedRevision: preview.currentRevision };
    await interrupt('upsert-compaction:' + failure, () => service.restoreCheckpoint(child.id, revisionId, args));
    const [retry] = await Promise.all([
      json(url, restoreBody(requestId, preview.currentRevision)),
      addApiMessage(child.id, 'Concurrent append')
    ]);
    assert.equal(retry.res.status, 200);
    const stored = (await readActiveSession(child.id)).session;
    const archive = await service.readSession(parent.id);
    assert.equal(stored.compaction.requestId, requestId);
    assert.deepEqual(stored.messages, archive.messages.slice(1));
    assert.deepEqual(
      stored.checkpoints.map((item) => item.text),
      ['Legacy memory 1', 'Legacy memory 0']
    );
  });
}

test('retention, trash and permanent deletion share the child lifecycle', async () => {
  const parent = await createParent('Retention lifecycle');
  await addApiMessage(parent.id, 'Source');
  const { session: child } = await saveLegacyCheckpoint(parent, 0);
  for (let index = 1; index <= 5; index++) await saveLegacyCheckpoint(parent, index);
  const history = historyEndpoint(child.id);
  const full = (await json(history)).data;
  assert.equal(full.limit, 5);
  assert.match(full.retentionNotice, /oldest/);
  assert.equal(full.revisions.length, 5);
  const oldest = full.revisions.at(-1);
  await saveLegacyCheckpoint(parent, 6);
  assert.equal((await json(history + '/' + oldest.id)).data.action, 'rebuild_from_parent');
  const retained = (await json(history)).data.revisions;
  assert.equal(retained.length, 5);
  assert.equal(retained.at(-1).id, full.revisions.at(-2).id);
  await service.moveSessionToTrash(parent.id);
  assert.equal((await json(history)).res.status, 409);
  await service.restoreSessionFromTrash(parent.id);
  assert.deepEqual((await json(history)).data.revisions, retained);
  await service.moveSessionToTrash(child.id);
  await service.moveSessionToTrash(parent.id);
  await service.permanentlyDeleteTrashedSession(parent.id);
  assert.equal(await findSessionFile(child.id, true), null);
  assert.equal(await findSessionFile(parent.id, true), null);
});

test('redaction purges a newer cumulative checkpoint while preserving shorter verified history', async () => {
  const parent = await createParent('Cumulative dependencies');
  await addApiMessage(parent.id, 'Public source');
  const { session: child } = await saveLegacyCheckpoint(parent, 0);
  const sensitive = await addApiMessage(parent.id, 'Sensitive source');
  await saveLegacyCheckpoint(parent, 1);
  const history = historyEndpoint(child.id);
  const first = (await json(history)).data.revisions[0];
  const firstUrl = history + '/' + first.id;
  const { data: preview } = await json(firstUrl);
  assert.ok((await json(firstUrl, restoreBody('handoff:req:shorter', preview.currentRevision))).res.ok);
  const [longer] = (await json(history)).data.revisions;
  await service.updateMessage(parent.id, sensitive.id, { text: 'Redacted' });
  const { session } = await readActiveSession(child.id);
  assert.deepEqual(
    session.checkpoints.map((revision) => revision.id),
    [first.id]
  );
  assert.equal((await json(history + '/' + longer.id)).res.status, 409);
  await service.deleteMessage(parent.id, (await service.readSession(parent.id)).messages[0].id);
  const { session: invalidated } = await readActiveSession(child.id);
  assert.deepEqual(invalidated.checkpoints, []);
  assert.doesNotMatch(JSON.stringify(invalidated), /Legacy memory|Sensitive source/);
});

test('rebuild stages bounded batches from message one and discards stale uncommitted work', async () => {
  const { parent } = await createLongParent('Bounded rebuild conflict', 12);
  const initial = (await plan(parent.id)).data;
  const saved = await commit(initial, initial.requestId, memoryFor('Last good memory'), { sessionId: parent.id });
  assert.equal(saved.res.status, 201);
  const childId = saved.data.id;
  for (const name of ['first', 'second', 'third']) {
    await addApiMessage(childId, name + 'x'.repeat(260000));
  }

  const begin = async () => {
    const first = (await plan(childId, { rebuildFromParent: true, providerKey: 'chatgpt' })).data;
    assert.equal(first.nextBatch.startIndex, 0);
    assert.equal(first.previousMemory, null);
    assert.ok(first.nextBatch.endNumber < first.coverageEnd);
    const next = await json('/api/sessions/' + childId + '/compaction/next', {
      method: 'POST',
      body: JSON.stringify({
        planId: first.planId,
        requestId: first.requestId,
        providerKey: 'chatgpt',
        memory: memoryFor('Uncommitted intermediate')
      })
    });
    assert.equal(next.res.status, 200);
    assert.equal(next.data.nextBatch.startIndex, first.nextBatch.endNumber);
    assert.ok(first.estimates.totalRequestTokens <= 128000);
    assert.ok(next.data.estimates.totalRequestTokens <= 128000);
    return next.data;
  };
  const final = await begin();
  const previousRecord = (await readActiveSession(childId)).session;
  assert.equal(previousRecord.compaction.memory.objective, 'Last good memory');
  assert.equal((await commit(final, final.requestId, {}, { sessionId: childId })).res.status, 400);
  assert.deepEqual((await readActiveSession(childId)).session, previousRecord);

  await service.updateMessage(childId, previousRecord.messages[0].id, { text: 'Changed planned message' });
  const conflict = await commit(final, final.requestId, memoryFor('Stale rebuild'), { sessionId: childId });
  assert.equal(conflict.res.status, 409);
  assert.equal(conflict.data.action, 'replan');
  assert.equal((await service.readSession(childId)).compaction.memory.objective, 'Last good memory');
  const replanned = await begin();
  assert.equal(replanned.nextBatch.endNumber, replanned.coverageEnd);
  const [result] = await Promise.all([
    commit(replanned, replanned.requestId, memoryFor('Completed rebuild'), { sessionId: childId }),
    addApiMessage(childId, 'Concurrent arrival'),
    addApiMessage(parent.id, 'Another concurrent arrival', { sender: 'bot' })
  ]);
  assert.equal(result.res.status, 200);
  const child = (await readActiveSession(childId)).session;
  const archive = await service.readSession(parent.id);
  assert.deepEqual(child.messages, archive.messages.slice(replanned.coverageEnd));
  assert.equal(child.checkpoints.length, 1);
  assert.equal(child.checkpoints[0].memory.objective, 'Last good memory');
});

test('restore rechecks the export budget if messages arrive after preview', async () => {
  const parent = await createParent('Restore budget');
  await addApiMessage(parent.id, 'Source');
  const { session: child } = await saveLegacyCheckpoint(parent, 0);
  await saveLegacyCheckpoint(parent, 1);
  const history = historyEndpoint(child.id);
  const original = (await json(history)).data.revisions[0];
  const url = history + '/' + original.id;
  const { data: preview } = await json(url);
  assert.equal(preview.overBudget, false);
  await addApiMessage(parent.id, 'x'.repeat(520000));
  const requestId = 'handoff:req:restore-budget';
  assert.equal((await json(url, restoreBody(requestId, preview.currentRevision))).res.status, 409);
  assert.equal((await service.readSession(child.id)).compaction.requestId, preview.currentRevision);
  const refreshed = (await json(url)).data;
  assert.equal(refreshed.overBudget, true);
  const accepted = await json(url, {
    method: 'POST',
    body: JSON.stringify({ requestId, expectedRevision: refreshed.currentRevision, acceptOverBudget: true })
  });
  assert.equal(accepted.res.status, 200);
  assert.equal((await service.readSession(child.id)).messages[0].text.length, 520000);
});

test('paired deletion recovery cannot resurrect historical memory after the archive write', async () => {
  const parent = await createParent('Paired redaction recovery');
  const source = await addApiMessage(parent.id, 'Synthetic deletion marker');
  const { session: child } = await saveLegacyCheckpoint(parent, 0);
  await saveLegacyCheckpoint(parent, 1);
  const history = historyEndpoint(child.id);
  const historical = (await json(history)).data.revisions[0];
  await interrupt('delete-session-message:after-parent-write', () => service.deleteMessage(parent.id, source.id));
  const blocked = await json(history + '/' + historical.id);
  assert.equal(blocked.res.status, 409);
  assert.equal(blocked.data.action, 'rebuild_from_parent');
  const { session } = await readActiveSession(child.id);
  assert.deepEqual(session.checkpoints, []);
  assert.doesNotMatch(JSON.stringify(session), /Legacy memory|Synthetic deletion marker/);
  assert.deepEqual((await service.readSession(parent.id)).messages, []);
});

test('trash restoration purges checkpoints whose archive prefix changed in storage', async () => {
  const parent = await createParent('Stale trash coverage');
  await addApiMessage(parent.id, 'Original archived text');
  const { session: child } = await saveLegacyCheckpoint(parent, 0);
  await saveLegacyCheckpoint(parent, 1);
  await service.moveSessionToTrash(parent.id);
  await rewriteSessionFile(parent.id, (record) => {
    record.messages[0].text = 'Redacted archive';
  });
  await service.restoreSessionFromTrash(parent.id);
  const { session } = await readActiveSession(child.id);
  assert.deepEqual(session.checkpoints, []);
  assert.ok(session.compaction.invalidatedAt);
  assert.doesNotMatch(JSON.stringify(session), /Legacy memory/);
});

async function corruptUnrelatedTrash() {
  const unrelated = await createParent('Unrelated damaged trash');
  await service.moveSessionToTrash(unrelated.id);
  const { filePath } = await findSessionFile(unrelated.id, true);
  await writeJson(filePath, {});
  return filePath;
}

test('unrelated damaged trash cannot block an archive edit or leave a journal', async () => {
  const parent = await createParent('Healthy archive');
  const { id } = await addApiMessage(parent.id, 'Original');
  const corrupt = await corruptUnrelatedTrash();
  try {
    assert.equal((await service.readSession(parent.id)).messages[0].text, 'Original');
    await service.updateMessage(parent.id, id, { text: 'Edited' });
    assert.equal((await service.readSession(parent.id)).messages[0].text, 'Edited');
    await service.createSession({ title: 'Still writable' });
    assert.equal(await coordinator.recoverPendingMutation(), null);
    assert.deepEqual(JSON.parse(await fs.readFile(corrupt, 'utf8')), {});
  } finally {
    await fs.unlink(corrupt);
    await coordinator.recoverPendingMutation();
  }
});

test('unrelated damaged trash cannot poison recovery after permanent child deletion', async () => {
  const parent = await createParent('Delete a healthy pair');
  await addApiMessage(parent.id, 'Source');
  const { session: child } = await saveLegacyCheckpoint(parent, 0);
  await saveLegacyCheckpoint(parent, 1);
  await service.moveSessionToTrash(parent.id);
  const corrupt = await corruptUnrelatedTrash();
  try {
    await interrupt('compacted-lifecycle:after-child-delete', () => service.permanentlyDeleteTrashedSession(parent.id));
    assert.equal(await findSessionFile(child.id, true), null);
    assert.ok(await findSessionFile(parent.id, true));
    await coordinator.recoverPendingMutation();
    assert.equal(await coordinator.recoverPendingMutation(), null);
    assert.equal(await findSessionFile(parent.id, true), null);
    assert.deepEqual(JSON.parse(await fs.readFile(corrupt, 'utf8')), {});
  } finally {
    await fs.unlink(corrupt);
    await coordinator.recoverPendingMutation();
  }
});

test('backup validation checks ownership before rejecting damage and before journaling related edits', async () => {
  const parent = await createParent('Backup owner');
  const message = await addApiMessage(parent.id, 'Original backup source');
  const { session: child } = await saveLegacyCheckpoint(parent, 0);
  const unrelated = await createParent('Unrelated backup owner');
  await addApiMessage(unrelated.id, 'Synthetic backup source');
  const { id: otherChild } = (await saveLegacyCheckpoint(unrelated, 0)).session;
  const directory = path.join(tempDataDir, '.compaction-conflicts');
  const unrelatedFile = path.join(directory, otherChild + '-' + 'b'.repeat(64) + '.json');
  const relatedFile = path.join(directory, child.id + '-' + 'c'.repeat(64) + '.json');
  await writeJson(unrelatedFile, {});
  await fs.writeFile(unrelatedFile, '{');
  try {
    await service.updateMessage(parent.id, message.id, { text: 'Healthy edit' });
    await writeJson(relatedFile, {});
    await assert.rejects(service.updateMessage(parent.id, message.id, { text: 'Should not commit' }));
    await assert.rejects(fs.access(path.join(tempDataDir, '.mutation-journal.json')), { code: 'ENOENT' });
    assert.equal((await service.readSession(parent.id)).messages[0].text, 'Healthy edit');
    await service.moveSessionToTrash(parent.id);
    await assert.rejects(service.permanentlyDeleteTrashedSession(parent.id));
    await assert.rejects(fs.access(path.join(tempDataDir, '.mutation-journal.json')), { code: 'ENOENT' });
    assert.ok(await findSessionFile(parent.id, true));
    assert.ok(await findSessionFile(child.id, true));
  } finally {
    await fs.rm(unrelatedFile, { force: true });
    await fs.rm(relatedFile, { force: true });
    await coordinator.recoverPendingMutation();
  }
});

test('damaged detached child blocks redaction and permanent deletion before any journal or write', async () => {
  const parent = await createParent('Known detached owner');
  const message = await addApiMessage(parent.id, 'Source');
  const { session: detached } = await saveLegacyCheckpoint(parent, 0);
  await service.moveSessionToTrash(detached.id);
  const { found, session } = await readActiveSession(detached.id);
  await writeJson(found.filePath, {});
  try {
    await assert.rejects(service.deleteMessage(parent.id, message.id));
    await assert.rejects(fs.access(path.join(tempDataDir, '.mutation-journal.json')), { code: 'ENOENT' });
    assert.equal((await service.readSession(parent.id)).messages[0].id, message.id);
    const { session: current } = await saveLegacyCheckpoint(parent, 1);
    await service.moveSessionToTrash(parent.id);
    await assert.rejects(service.permanentlyDeleteTrashedSession(parent.id));
    await assert.rejects(fs.access(path.join(tempDataDir, '.mutation-journal.json')), { code: 'ENOENT' });
    assert.ok(await findSessionFile(current.id, true));
    assert.ok(await findSessionFile(parent.id, true));
  } finally {
    await writeJson(found.filePath, session);
    await coordinator.recoverPendingMutation();
  }
});

test('a pending legacy deletion journal completes with unrelated damaged trash and backups', async () => {
  const parent = await createParent('Legacy partial deletion');
  await addApiMessage(parent.id, 'Source');
  const { session: child } = await saveLegacyCheckpoint(parent, 0);
  await service.moveSessionToTrash(parent.id);
  const corrupt = await corruptUnrelatedTrash();
  const unrelatedId = path.basename(corrupt, '.json');
  const backup = path.join(tempDataDir, '.compaction-conflicts', unrelatedId + '-' + 'c'.repeat(64) + '.json');
  await writeJson(backup, {});
  const journal = path.join(tempDataDir, '.mutation-journal.json');
  try {
    await interrupt('compacted-lifecycle:after-child-delete', () => service.permanentlyDeleteTrashedSession(parent.id));
    assert.equal(await findSessionFile(child.id, true), null);
    const pending = JSON.parse(await fs.readFile(journal, 'utf8'));
    delete pending.payload.derivedCopies;
    await writeJson(journal, pending);
    await coordinator.recoverPendingMutation();
    assert.equal(await coordinator.recoverPendingMutation(), null);
    assert.equal(await findSessionFile(parent.id, true), null);
    assert.deepEqual(JSON.parse(await fs.readFile(backup, 'utf8')), {});
  } finally {
    await fs.unlink(corrupt);
    await fs.unlink(backup);
    await coordinator.recoverPendingMutation();
  }
});

test('redaction replay checks planned related copies and resumes after a damaged target is repaired', async () => {
  const parent = await createParent('Replay guarded derived copy');
  const message = await addApiMessage(parent.id, 'Original source');
  const { session: detached } = await saveLegacyCheckpoint(parent, 0);
  await saveLegacyCheckpoint(parent, 1);
  await service.moveSessionToTrash(detached.id);
  const { found, session } = await readActiveSession(detached.id);
  const unrelated = await corruptUnrelatedTrash();
  const journal = path.join(tempDataDir, '.mutation-journal.json');
  try {
    await interrupt('archive-message-change:after-journal-write', () => service.deleteMessage(parent.id, message.id));
    const pending = await fs.readFile(journal, 'utf8');
    await fs.writeFile(found.filePath, '{');
    await assert.rejects(coordinator.recoverPendingMutation());
    assert.equal(await fs.readFile(journal, 'utf8'), pending);
    assert.equal((await readActiveSession(parent.id)).session.messages[0].id, message.id);
    await writeJson(found.filePath, session);

    await interrupt('archive-message-change:after-derived-write', () => coordinator.recoverPendingMutation());
    assert.deepEqual((await readActiveSession(detached.id)).session.checkpoints, []);
    await coordinator.recoverPendingMutation();
    assert.equal(await coordinator.recoverPendingMutation(), null);
    await service.restoreSessionFromTrash(detached.id);
    const restored = await service.readSession(detached.id);
    assert.deepEqual(restored.messages, []);
    assert.ok(restored.compaction.invalidatedAt);
    assert.doesNotMatch(restored.compaction.text, /Legacy memory/);
  } finally {
    try {
      await readActiveSession(detached.id);
    } catch {
      await writeJson(found.filePath, session);
    }
    await fs.unlink(unrelated);
    await coordinator.recoverPendingMutation();
  }
});

test('permanent deletion resumes after removing a detached checkpoint copy', async () => {
  const parent = await createParent('Partial derived deletion');
  await addApiMessage(parent.id, 'Source');
  const { session: detached } = await saveLegacyCheckpoint(parent, 0);
  await saveLegacyCheckpoint(parent, 1);
  await service.moveSessionToTrash(detached.id);
  const { session: current } = await saveLegacyCheckpoint(parent, 2);
  await service.moveSessionToTrash(parent.id);
  const corrupt = await corruptUnrelatedTrash();
  try {
    await interrupt('compacted-session-lifecycle:after-derived-write', () =>
      service.permanentlyDeleteTrashedSession(parent.id)
    );
    assert.equal(await findSessionFile(detached.id, true), null);
    assert.ok(await findSessionFile(current.id, true));
    assert.ok(await findSessionFile(parent.id, true));
    await coordinator.recoverPendingMutation();
    assert.equal(await coordinator.recoverPendingMutation(), null);
    assert.equal(await findSessionFile(current.id, true), null);
    assert.equal(await findSessionFile(parent.id, true), null);
    assert.deepEqual(JSON.parse(await fs.readFile(corrupt, 'utf8')), {});
  } finally {
    await fs.unlink(corrupt);
    await coordinator.recoverPendingMutation();
  }
});

async function damageUntrackedDetachedCheckpoint() {
  const parent = await createParent('Legacy detached archive');
  const prefix = await addApiMessage(parent.id, 'Synthetic covered source');
  const { session: child } = await saveLegacyCheckpoint(parent, 0);
  await saveLegacyCheckpoint(parent, 1);
  const edited = await addApiMessage(child.id, 'Old continuation text');
  const deleted = await addApiMessage(child.id, 'Deleted continuation text');
  await service.moveSessionToTrash(child.id);
  await rewriteSessionFile(parent.id, (record) => {
    delete record.detachedCompactedSessionIds;
  });
  const { found, session } = await readActiveSession(child.id);
  assert.equal(session.checkpoints.length, 1);
  await fs.writeFile(found.filePath, '{');
  return { parent, child, prefix, edited, deleted, file: found.filePath, session };
}

test('repairing an untracked trash file cannot expose a permanently deleted archive', async () => {
  const { parent, child, file, session } = await damageUntrackedDetachedCheckpoint();
  await service.moveSessionToTrash(parent.id);
  await interrupt('permanent-delete-trash:after-trash-delete', () =>
    service.permanentlyDeleteTrashedSession(parent.id)
  );
  assert.equal(await findSessionFile(parent.id, true), null);
  assert.equal(await fs.readFile(file, 'utf8'), '{');
  await writeJson(file, session);
  await coordinator.recoverPendingMutation();
  assert.equal(await coordinator.recoverPendingMutation(), null);
  const legitimate = await createParent('Legitimate trash');
  await service.moveSessionToTrash(legitimate.id);
  const trash = await service.listTrash();
  assert.ok(trash.some(({ id }) => id === legitimate.id));
  assert.ok(!trash.some(({ id }) => id === child.id));
  assert.equal((await json('/api/sessions/' + child.id)).res.status, 409);
  await assert.rejects(service.readSession(child.id), { status: 409 });
  await assert.rejects(service.getSessionExport(child.id), { status: 409 });
  await assert.rejects(service.getSessionExport(child.id, { scope: 'archive' }), { status: 409 });
  await assert.rejects(service.restoreSessionFromTrash(child.id), { status: 409 });
  assert.equal(await coordinator.recoverPendingMutation(), null);
  assert.ok(await findSessionFile(child.id, true));
});

test('repairing an untracked trash file exposes only canonical continuation after redaction', async () => {
  const { parent, child, prefix, edited, deleted, file, session } = await damageUntrackedDetachedCheckpoint();
  await service.updateMessage(parent.id, prefix.id, { text: 'Redacted covered source' });
  await service.updateMessage(parent.id, edited.id, { text: 'Redacted continuation' });
  await service.deleteMessage(parent.id, deleted.id);
  await writeJson(file, session);
  const { data, res } = await json('/api/sessions/' + child.id);
  assert.equal(res.status, 200);
  assert.equal(data.trashed, true);
  assert.ok(data.compaction.invalidatedAt);
  assert.deepEqual(
    data.messages.map(({ id, text }) => ({ id, text })),
    [{ id: edited.id, text: 'Redacted continuation' }]
  );
  assert.doesNotMatch(JSON.stringify(data), /Legacy memory|Old continuation text|Deleted continuation text/);
  await assert.rejects(service.getSessionExport(child.id), { status: 409 });
  const archive = await service.getSessionExport(child.id, { scope: 'archive' });
  assert.match(archive.text, /Redacted covered source/);
  assert.doesNotMatch(archive.text, /Old continuation text|Deleted continuation text/);
  assert.deepEqual((await readActiveSession(child.id)).session, session);
  await service.restoreSessionFromTrash(child.id);
  const restored = await service.readSession(child.id);
  assert.deepEqual(restored.messages, data.messages);
  assert.ok(restored.compaction.invalidatedAt);
  assert.deepEqual((await readActiveSession(child.id)).session.checkpoints, []);
});

test('valid V2 Trash memory does not authenticate repaired continuation copies', async () => {
  const { parent, child } = await createPair('Legacy detached V2', 'Verified memory');
  const { message: removed } = await service.addMessage(child.id, { text: 'Removed V2 continuation' });
  const { message: changed } = await service.addMessage(child.id, { text: 'Original V2 continuation' });
  await service.moveSessionToTrash(child.id);
  await rewriteSessionFile(parent.id, (record) => {
    delete record.detachedCompactedSessionIds;
  });
  const { found, session } = await readActiveSession(child.id);
  await fs.writeFile(found.filePath, '{');
  await service.deleteMessage(parent.id, removed.id);
  await service.updateMessage(parent.id, changed.id, { text: 'Current V2 continuation' });
  await writeJson(found.filePath, session);

  const view = await service.readSession(child.id);
  assert.equal(view.compaction.memory.objective, 'Verified memory');
  assert.ok(!view.messages.some((message) => message.id === removed.id));
  assert.equal(view.messages.find((message) => message.id === changed.id).text, 'Current V2 continuation');
  assert.doesNotMatch(JSON.stringify(view), /Removed V2 continuation|Original V2 continuation/);
  await service.restoreSessionFromTrash(child.id);
  assert.deepEqual((await service.readSession(child.id)).messages, view.messages);
});

test('a legacy Trash summary without digest or detachment evidence cannot be read or restored as memory', async () => {
  const parent = await createParent('Unverified legacy Trash');
  await addApiMessage(parent.id, 'Covered source');
  const { session: child } = await saveLegacyCheckpoint(parent, 0);
  await service.moveSessionToTrash(child.id);
  await rewriteSessionFile(child.id, (record) => {
    delete record.compaction.coveredDigest;
    delete record.detached;
  });
  assert.ok((await service.readSession(child.id)).compaction.invalidatedAt);
  await assert.rejects(service.getSessionExport(child.id), { code: 'compaction_invalidated' });
  await service.restoreSessionFromTrash(child.id);
  assert.ok((await service.readSession(child.id)).compaction.invalidatedAt);
  assert.doesNotMatch((await service.readSession(child.id)).compaction.text, /Legacy memory/);
});

test('verified legacy detachment evidence survives a completed reattachment replay', async () => {
  const parent = await createParent('Legacy coverage replay');
  await addApiMessage(parent.id, 'Covered source');
  const { session: child } = await saveLegacyCheckpoint(parent, 0);
  await rewriteSessionFile(child.id, (record) => {
    delete record.compaction.coveredDigest;
  });
  await service.moveSessionToTrash(child.id);
  assert.equal((await service.readSession(child.id)).compaction.text, 'Legacy memory 0');

  await interrupt('compacted-lifecycle:after-parent-reattach', () => service.restoreSessionFromTrash(child.id));
  await coordinator.recoverPendingMutation();
  assert.equal(await coordinator.recoverPendingMutation(), null);
  const restored = await service.readSession(child.id);
  assert.equal(restored.compaction.invalidatedAt, undefined);
  assert.equal(restored.compaction.text, 'Legacy memory 0');
  assert.equal((await service.readSession(parent.id)).compactedSessionId, child.id);
});

test('paired restore through the parent cannot expose unverified historical V1 memory', async () => {
  const parent = await createParent('Legacy paired coverage');
  await addApiMessage(parent.id, 'Original covered source');
  const { session: child } = await saveLegacyCheckpoint(parent, 0);
  await rewriteSessionFile(child.id, (record) => {
    delete record.compaction.coveredDigest;
  });
  await service.moveSessionToTrash(parent.id);
  await rewriteSessionFile(parent.id, (record) => {
    record.messages[0].text = 'REDACTED';
  });
  assert.ok((await service.readSession(child.id)).compaction.invalidatedAt);
  assert.equal((await service.restoreSessionFromTrash(parent.id)).id, parent.id);
  assert.ok((await service.readSession(child.id)).compaction.invalidatedAt);
  assert.doesNotMatch((await service.readSession(child.id)).compaction.text, /Legacy memory/);
  await assert.rejects(service.getSessionExport(child.id), { code: 'compaction_invalidated' });
});

test('paired restore through the child replaces a proven stale shared tail after interruption', async () => {
  const { parent, child } = await createPair('Paired tail redaction');
  const { message } = await service.addMessage(child.id, { text: 'PRIVATE OLD TAIL' });
  await service.moveSessionToTrash(parent.id);
  await rewriteSessionFile(parent.id, (record) => {
    record.messages.find(({ id }) => id === message.id).text = 'REDACTED';
  });
  assert.equal((await service.readSession(child.id)).messages.at(-1).text, 'REDACTED');
  await interrupt('compacted-lifecycle:after-child-restore', () => service.restoreSessionFromTrash(child.id));
  await interrupt('compacted-lifecycle:after-pair-sync', () => coordinator.recoverPendingMutation());
  await coordinator.recoverPendingMutation();
  assert.equal(await coordinator.recoverPendingMutation(), null);
  const restored = await service.readSession(child.id);
  assert.equal(restored.trashed, false);
  assert.equal(restored.messages.at(-1).text, 'REDACTED');
  const { text } = await service.getSessionExport(child.id);
  assert.match(text, /REDACTED/);
  assert.doesNotMatch(text, /PRIVATE OLD TAIL/);
});

for (const restoreFrom of ['parent', 'child']) {
  test('paired restore through the ' + restoreFrom + ' rejects independent changes before journaling', async () => {
    const { parent, child } = await createPair('Conflicting paired restore');
    await service.addMessage(child.id, { text: 'Shared starting copy' });
    await service.moveSessionToTrash(parent.id);
    await rewriteSessionFile(parent.id, (record) => {
      record.messages.at(-1).text = 'Updated archive copy';
    });
    await rewriteSessionFile(child.id, (record) => {
      record.messages.at(-1).text = 'Independent child copy';
    });
    await assert.rejects(service.restoreSessionFromTrash({ parent, child }[restoreFrom].id), {
      code: 'legacy_conflict',
      action: 'resolve_legacy_conflict'
    });
    assert.equal(await coordinator.recoverPendingMutation(), null);
    assert.equal(await findSessionFile(parent.id), null);
    assert.equal(await findSessionFile(child.id), null);
    assert.equal((await readActiveSession(parent.id)).session.messages.at(-1).text, 'Updated archive copy');
    assert.equal((await readActiveSession(child.id)).session.messages.at(-1).text, 'Independent child copy');
  });
}

test('paired restore preserves verified historical V1 coverage across completed replay', async () => {
  const parent = await createParent('Verified paired V1');
  await addApiMessage(parent.id, 'Source');
  const { session: child } = await saveLegacyCheckpoint(parent, 0);
  await rewriteSessionFile(child.id, (record) => {
    delete record.compaction.coveredDigest;
  });
  await service.moveSessionToTrash(parent.id);
  assert.equal((await service.readSession(child.id)).compaction.text, 'Legacy memory 0');
  await interrupt('compacted-lifecycle:after-pair-sync', () => service.restoreSessionFromTrash(parent.id));
  await coordinator.recoverPendingMutation();
  assert.equal(await coordinator.recoverPendingMutation(), null);
  assert.match((await service.getSessionExport(child.id)).text, /Legacy memory 0/);
});

test('automatic preflight requires the active session and exact newest saved exchange', async () => {
  const { parent, messages } = await createLongParent('Automatic preflight fixture', 12);
  await json('/api/active-session', { method: 'PUT', body: JSON.stringify({ sessionId: parent.id }) });
  const requestId = 'compact:req:auto-preflight';
  const { data: ready } = await plan(parent.id, {
    requestId,
    providerKey: 'chatgpt',
    requireActive: true,
    preferences: { preset: 'balanced' },
    providerBudget: 50000,
    automaticObservedTokens: 12000
  });
  assert.equal(ready.status, 'ready');
  const body = {
    planId: ready.planId,
    requestId,
    providerKey: 'chatgpt',
    promptMessageId: messages.at(-2).id,
    exchangeMessageId: messages.at(-1).id
  };
  const check = (fields = {}) =>
    json(`/api/sessions/${parent.id}/compaction/check`, {
      method: 'POST',
      body: JSON.stringify({ ...body, ...fields })
    });
  assert.deepEqual((await check()).data, { ok: true });
  assert.equal((await check({ promptMessageId: messages[0].id })).res.status, 409);
  const other = await createParent('Unrelated active session');
  await json('/api/active-session', { method: 'PUT', body: JSON.stringify({ sessionId: other.id }) });
  assert.equal((await check()).res.status, 409);
  await json('/api/active-session', { method: 'PUT', body: JSON.stringify({ sessionId: parent.id }) });
  await addApiMessage(parent.id, 'Append after preflight');
  assert.equal((await check()).res.status, 409);
  assert.equal((await json(`/api/sessions/${parent.id}`)).data.compactedSessionId, null);
});

test('a pre-budgeted two-batch automatic plan validates and commits through the existing V2 API', async () => {
  const parent = await createParent('Automatic two-batch fixture');
  for (let i = 0; i < 32; i++) {
    await addApiMessage(parent.id, i + ' ' + 'Synthetic context. '.repeat(900), { sender: i % 2 ? 'bot' : 'me' });
  }
  await json('/api/active-session', { method: 'PUT', body: JSON.stringify({ sessionId: parent.id }) });
  const requestId = 'compact:req:automatic-two-batch';
  const { data: first } = await plan(parent.id, {
    requestId,
    providerKey: 'chatgpt',
    requireActive: true,
    preferences: { preset: 'balanced' },
    providerBudget: 170000,
    automaticObservedTokens: 10000
  });
  assert.equal(first.status, 'ready');
  assert.equal(first.automaticCapacity.requestCount, 2);
  assert.ok(first.automaticCapacity.totalTokens <= 160000);
  const { data: next, res } = await json(`/api/sessions/${parent.id}/compaction/next`, {
    method: 'POST',
    body: JSON.stringify({
      requestId,
      planId: first.planId,
      providerKey: 'chatgpt',
      memory: memoryFor('First validated automatic batch')
    })
  });
  assert.equal(res.status, 200);
  assert.equal(next.nextBatch.endNumber, first.coverageEnd);
  assert.deepEqual(next.automaticCapacity, first.automaticCapacity);
  assert.equal((await json(`/api/sessions/${parent.id}`)).data.compactedSessionId, null);
  const committed = await commit(next, next.requestId, memoryFor('Both automatic batches committed'), {
    sessionId: parent.id
  });
  assert.equal(committed.res.status, 201);
  const child = await json(`/api/sessions/${committed.data.id}`);
  assert.equal(child.data.compaction.sourceMessageCount, first.coverageEnd);
  assert.equal(child.data.messages.length, 32 - first.coverageEnd);
});

test('a recovered archive redaction invalidates reviewed evidence and purges derived copies through trash and rebuild', async () => {
  const { randomUUID } = require('node:crypto');
  const marker = 'Spec13-redacted-42c9';
  const pinText = 'Spec13-linked-pin-537d';
  const note = 'Independent synthetic note';
  const parent = await createParent('Spec 13 recovered archive');
  const removedSource = await addApiMessage(parent.id, marker);
  const removedPin = await addApiMessage(parent.id, pinText, { sender: 'bot' });
  const remaining = [];
  for (let index = 0; index < 14; index++) {
    remaining.push(
      await addApiMessage(parent.id, `Spec13-retained-${index} ` + 'Synthetic detail. '.repeat(400), {
        sender: index % 2 ? 'bot' : 'me'
      })
    );
  }
  const { session: legacy } = await service.upsertCompactedSession(parent.id, {
    requestId: 'compact:req:spec13-redaction-legacy',
    compactedMessage: `Legacy memory records ${marker} and ${pinText}.`
  });
  const childId = legacy.id;
  const parentUrl = '/api/sessions/' + parent.id;
  const childUrl = '/api/sessions/' + childId;
  await rewriteSessionFile(childId, (child) => {
    child.messages = [{ ...remaining.at(-1), text: 'Divergent legacy reply' }];
  });
  const pins = await service.mutatePinnedMemory(parent.id, { action: 'link', messageId: removedPin.id });
  await service.mutatePinnedMemory(childId, { action: 'create', text: note, revision: pins.revision });
  const regenerate = async (objective) => {
    const planned = (await plan(childId, { rebuildFromParent: true })).data;
    assert.equal(planned.previousMemory, null);
    assert.equal(planned.nextBatch.startIndex, 0);
    assert.equal(planned.nextBatch.endNumber, planned.coverageEnd);
    const saved = await commit(planned, planned.requestId, memoryFor(objective), { sessionId: childId });
    assert.equal(saved.res.status, 200, JSON.stringify(saved.data));
    assert.equal(saved.data.id, childId);
    return planned.coverageEnd;
  };
  const assertPair = async (expected, covered) => {
    const archive = (await readActiveSession(parent.id)).session;
    const child = (await readActiveSession(childId)).session;
    assert.equal(archive.compactedSessionId, childId);
    assert.equal(child.parentSessionId, parent.id);
    assert.deepEqual(archive.messages, expected);
    if (covered === null) {
      assert.ok(child.compaction.invalidatedAt);
    } else {
      assert.equal(child.compaction.sourceMessageCount, covered);
      assert.equal(child.compaction.throughMessageId, expected[covered - 1].id);
      assert.deepEqual(child.messages, expected.slice(covered));
    }
    return child;
  };
  const search = async (query) => {
    const result = await json('/api/search-chats?q=' + encodeURIComponent(query));
    assert.equal(result.res.status, 200);
    return result.data.results;
  };
  const initial = [removedSource, removedPin, ...remaining];
  const firstCoverage = await regenerate(`First memory about ${marker}`);
  await assertPair(initial, firstCoverage);
  const secondCoverage = await regenerate(`Second memory about ${marker} and ${pinText}`);
  await assertPair(initial, secondCoverage);
  const history = historyEndpoint(childId);
  const { revisions } = (await json(history)).data;
  assert.ok(revisions.length >= 1);
  const checkpointUrl = history + '/' + revisions[0].id;
  const preview = (await json(checkpointUrl)).data;
  assert.match(preview.text, new RegExp(marker));
  const restored = await json(checkpointUrl, restoreBody('handoff:req:spec13-restored', preview.currentRevision));
  assert.equal(restored.res.status, 200, JSON.stringify(restored.data));
  await assertPair(initial, firstCoverage);

  const retrieve = (action, fields = {}) =>
    json(childUrl + '/history-retrieval', {
      method: 'POST',
      body: JSON.stringify({ action, scopeId, transfer: 'local-copy', ...fields })
    });
  const scopeId = randomUUID();
  const selection = await retrieve('search', { query: `"${marker}"` });
  assert.equal(selection.res.status, 200);
  assert.deepEqual(
    selection.data.results.map(({ id }) => id),
    [removedSource.id]
  );
  const selections = selection.data.results.map(({ token }) => token);
  const evidence = await retrieve('preview', { selections });
  assert.equal(evidence.res.status, 200, JSON.stringify(evidence.data));
  assert.match(evidence.data.text, new RegExp(marker));
  assert.match(evidence.data.text, new RegExp(pinText));
  assert.ok((await search(marker)).some(({ id }) => id === parent.id));

  const backupDir = path.join(tempDataDir, '.compaction-conflicts');
  const backup = (await fs.readdir(backupDir)).find((entry) => entry.startsWith(childId));
  assert.ok(backup);
  const backupPath = path.join(backupDir, backup);
  assert.match(await fs.readFile(backupPath, 'utf8'), new RegExp(marker));

  await interrupt('delete-session-message:after-parent-write', () =>
    service.deleteMessage(parent.id, removedSource.id)
  );
  await coordinator.recoverPendingMutation();
  const recovered = await assertPair(initial.slice(1), null);
  await coordinator.recoverPendingMutation();
  assert.deepEqual(await assertPair(initial.slice(1), null), recovered);
  assert.deepEqual(await search(marker), []);
  assert.equal((await json(childUrl + '/export')).res.status, 409);
  assert.equal((await retrieve('validate', { selections, handoff: evidence.data.revision })).res.status, 409);
  assert.equal((await json(checkpointUrl)).res.status, 409);
  assert.doesNotMatch(await fs.readFile(backupPath, 'utf8'), new RegExp(marker));

  const deleted = await json(parentUrl + '/messages/' + removedPin.id, { method: 'DELETE' });
  assert.equal(deleted.res.status, 200);
  assert.deepEqual(
    (await service.getPinnedMemory(childId)).pins.map(({ text }) => text),
    [note]
  );
  assert.deepEqual(await search(pinText), []);
  assert.doesNotMatch(await fs.readFile(backupPath, 'utf8'), new RegExp(pinText));
  await assertPair(remaining, null);

  const covered = await regenerate('Rebuilt from the surviving original messages');
  await assertPair(remaining, covered);
  const continuation = (await json(childUrl + '/export')).data.text;
  assert.match(continuation, new RegExp(note));
  assert.doesNotMatch(continuation, new RegExp(`${marker}|${pinText}`));
  assert.deepEqual((await retrieve('search', { query: `"${marker}"` })).data.results, []);

  assert.equal((await json(parentUrl, { method: 'DELETE' })).res.status, 200);
  const trashed = (await json('/api/trash')).data.filter(({ id }) => id === parent.id || id === childId);
  assert.equal(trashed.length, 2);
  assert.deepEqual(await search('Spec13-retained-13'), []);
  assert.doesNotMatch(JSON.stringify(await assertPair(remaining, covered)), new RegExp(`${marker}|${pinText}`));
  const restore = () => json('/api/trash/' + parent.id + '/restore', { method: 'POST', body: '{}' });
  assert.equal((await restore()).res.status, 200);
  await assertPair(remaining, covered);
  assert.ok((await search('Spec13-retained-13')).some(({ id }) => id === parent.id));
  assert.equal((await json(parentUrl, { method: 'DELETE' })).res.status, 200);
  assert.equal((await json('/api/trash/' + parent.id, { method: 'DELETE' })).res.status, 200);
  assert.equal(await findSessionFile(parent.id, true), null);
  assert.equal(await findSessionFile(childId, true), null);
  await assert.rejects(fs.access(backupPath), { code: 'ENOENT' });
  assert.deepEqual(await search('Spec13-retained-13'), []);
});
