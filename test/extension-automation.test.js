'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createCoordinator, LEASE_MS } = require('../browser-extension/background-automation');

function fixture() {
  let now = 1000;
  let stored;
  let next = 0;
  let failWrite = false;
  const scope = { key: 'chatgpt:thread:parent', conversation: 'chatgpt:thread', parent: 'parent', sessionId: 'parent' };
  const tab = { tabId: 1, documentId: 'doc1' };
  const other = { tabId: 2, documentId: 'doc2' };
  const create = () =>
    createCoordinator({
      read: async () => structuredClone(stored),
      write: async (data) => {
        if (failWrite) throw new Error('Synthetic storage failure');
        stored = structuredClone(data);
      },
      now: () => now,
      newId: () => String(++next)
    });
  const sample = (count, tokens, prefix = String(count - 2)) => ({
    count,
    tokens,
    startedAt: ++now,
    exchangeId: `message-${count}`,
    protocolTokens: 0,
    prefix,
    digest: String(count),
    fresh: count === 2,
    config: 'window:threshold',
    limit: 100
  });
  return {
    create,
    scope,
    tab,
    other,
    sample,
    advance: (ms) => {
      now += ms;
    },
    setWriteFailure: (value) => {
      failWrite = value;
    },
    corrupt: (value) => {
      stored = value;
    }
  };
}

test('fresh and malformed storage fail closed and enabling above threshold does not start a run', async () => {
  const { create, scope, tab, sample, corrupt } = fixture();
  corrupt({ consent: true });
  const worker = create();
  assert.equal((await worker.handle('observe', scope, tab, { sample: sample(2, 110) })).runId, undefined);
  await worker.handle('enable', scope, tab, { config: 'window:threshold', baselineDigest: '2' });
  assert.equal((await worker.handle('observe', scope, tab, { sample: sample(4, 120) })).runId, undefined);
});

test('two tabs share one crossing and a durable, single-use dispatch permit', async () => {
  const { create, scope, tab, other, sample } = fixture();
  const worker = create();
  await worker.handle('observe', scope, tab, { sample: sample(2, 90) });
  await worker.handle('enable', scope, tab, { config: 'window:threshold', baselineDigest: '2' });
  const [first, second] = await Promise.all([
    worker.handle('observe', scope, tab, { sample: sample(4, 100) }),
    worker.handle('observe', scope, other, { sample: sample(4, 100) })
  ]);
  assert.ok(first.runId);
  assert.equal(second.runId, undefined);
  const input = { runId: first.runId, batch: 1, automatic: true };
  assert.equal((await worker.handle('manual', scope, other)).ok, false);
  assert.equal((await worker.handle('dispatch', scope, other, input)).ok, false);
  assert.equal((await worker.handle('dispatch', scope, tab, input)).ok, true);
  assert.equal((await create().handle('dispatch', scope, tab, input)).ok, false);
});

test('lease expiry after dispatch pauses even after worker restart and disable revokes pending batches', async () => {
  const { create, scope, tab, other, sample, advance } = fixture();
  const worker = create();
  await worker.handle('observe', scope, tab, { sample: sample(2, 90) });
  await worker.handle('enable', scope, tab, { config: 'window:threshold', baselineDigest: '2' });
  const { runId } = await worker.handle('observe', scope, tab, { sample: sample(4, 100) });
  assert.equal((await worker.handle('dispatch', scope, tab, { runId, batch: 1, automatic: true })).ok, true);
  await worker.handle('disable', scope, other);
  assert.equal((await worker.handle('dispatch', scope, tab, { runId, batch: 2, automatic: true })).ok, false);
  advance(LEASE_MS + 1);
  assert.equal((await create().handle('status', scope, other)).status, 'paused');
  assert.equal((await create().handle('dispatch', scope, tab, { runId, batch: 2, automatic: true })).ok, false);
});

test('a missing prefix, partial usage, replayed exchange and another provider cannot trigger', async () => {
  const { create, scope, tab, sample } = fixture();
  const worker = create();
  await worker.handle('observe', scope, tab, { sample: sample(2, 70) });
  await worker.handle('enable', scope, tab, { config: 'window:threshold', baselineDigest: '2' });
  const unrelated = { ...scope, key: 'claude:thread:parent', conversation: 'claude:thread' };
  assert.equal((await worker.handle('status', unrelated, tab)).enabled, false);
  const child = { ...scope, sessionId: 'child' };
  assert.equal((await worker.handle('status', child, tab)).enabled, true);
  for (const measurement of [
    sample(6, 120),
    { ...sample(4, 120), tokens: null },
    { ...sample(4, 120), prefix: 'unverified' },
    { ...sample(4, 120), exchangeId: 'message-2' },
    { ...sample(4, 120), config: '', limit: Number.MAX_SAFE_INTEGER }
  ]) {
    assert.equal((await worker.handle('observe', scope, tab, { sample: measurement })).runId, undefined);
  }
});

test('a new threshold needs consent and a newly verified crossing, with no retrigger above it', async () => {
  const { create, scope, tab, sample } = fixture();
  const worker = create();
  await worker.handle('observe', scope, tab, { sample: sample(2, 80) });
  await worker.handle('enable', scope, tab, { config: 'window:threshold', baselineDigest: '2' });
  const first = await worker.handle('observe', scope, tab, { sample: sample(4, 105) });
  assert.ok(first.runId);
  await worker.handle('finish', scope, tab, { runId: first.runId, outcome: 'complete' });
  assert.equal((await worker.handle('observe', scope, tab, { sample: sample(6, 110) })).runId, undefined);
  const next = (count, tokens) => ({ ...sample(count, tokens), config: 'higher threshold', limit: 200 });
  await worker.handle('enable', scope, tab, { config: 'higher threshold', baselineDigest: '6' });
  assert.equal((await worker.handle('observe', scope, tab, { sample: next(8, 180) })).runId, undefined);
  assert.ok((await worker.handle('observe', scope, tab, { sample: next(10, 200) })).runId);
});

test('closing a tab abandons the run and a reload cannot claim a queued or dispatched batch', async () => {
  const { create, scope, tab, other, sample } = fixture();
  const worker = create();
  await worker.handle('observe', scope, tab, { sample: sample(2, 90) });
  await worker.handle('enable', scope, tab, { config: 'window:threshold', baselineDigest: '2' });
  const { runId } = await worker.handle('observe', scope, tab, { sample: sample(4, 100) });
  const send = { runId, batch: 1, automatic: true };
  const reload = { ...tab, documentId: 'new-document' };
  assert.equal((await worker.handle('dispatch', scope, reload, send)).ok, false);
  await worker.handle('close', null, tab);
  assert.equal((await create().handle('status', scope, other)).status, 'paused');
  assert.equal((await create().handle('dispatch', scope, tab, send)).ok, false);
  assert.equal((await worker.handle('observe', scope, other, { sample: sample(4, 100) })).runId, undefined);
  assert.equal((await worker.handle('recover', scope, other)).status, 'waiting');
  assert.equal((await worker.handle('observe', scope, other, { sample: sample(6, 110) })).runId, undefined);
});

test('a manual lease consumes a racing crossing without postponing an automatic retry', async () => {
  const { create, scope, tab, other, sample } = fixture();
  const worker = create();
  await worker.handle('observe', scope, tab, { sample: sample(2, 90) });
  await worker.handle('enable', scope, tab, { config: 'window:threshold', baselineDigest: '2' });
  const manual = await worker.handle('manual', scope, other);
  assert.ok(manual.runId);
  assert.equal((await worker.handle('observe', scope, tab, { sample: sample(4, 100) })).runId, undefined);
  await worker.handle('finish', scope, other, { runId: manual.runId, outcome: 'complete' });
  assert.equal((await worker.handle('observe', scope, tab, { sample: sample(6, 110) })).runId, undefined);
});

test('A to B to A settings invalidate affected consent across restarts without disturbing other scopes', async () => {
  const { create, scope, tab, other, sample } = fixture();
  const independent = { ...scope, key: 'claude:thread:parent', conversation: 'claude:thread' };
  const consent = { config: 'window:threshold', baselineDigest: '2' };
  let worker = create();
  for (const target of [scope, independent]) {
    await worker.handle('observe', target, tab, { sample: sample(2, 80) });
    await worker.handle('enable', target, tab, consent);
  }
  await worker.changeSettings(
    async () => (key) => (key === scope.key ? 'changed' : consent.config),
    async () => {}
  );
  worker = create();
  await worker.changeSettings(
    async () => () => consent.config,
    async () => {}
  );
  assert.equal((await worker.handle('status', independent, other)).enabled, true);
  assert.equal((await worker.handle('status', scope, other)).enabled, false);
  await worker.handle('observe', scope, other, { sample: sample(4, 90) });
  assert.equal((await worker.handle('observe', scope, tab, { sample: sample(6, 110) })).runId, undefined);
  await worker.handle('enable', scope, tab, { ...consent, baselineDigest: '6' });
  assert.equal((await worker.handle('observe', scope, tab, { sample: sample(8, 120) })).runId, undefined);
});

test('a failed Disable write still blocks permits in the running worker until the user saves Disable again', async () => {
  const { create, scope, tab, other, sample, setWriteFailure } = fixture();
  const worker = create();
  await worker.handle('observe', scope, tab, { sample: sample(2, 90) });
  await worker.handle('enable', scope, tab, { config: 'window:threshold', baselineDigest: '2' });
  const { runId } = await worker.handle('observe', scope, tab, { sample: sample(4, 105) });
  setWriteFailure(true);
  await assert.rejects(worker.handle('disable', scope, other), /storage failure/);
  assert.equal((await worker.handle('dispatch', scope, tab, { runId, batch: 1, automatic: true })).ok, false);
  assert.equal((await worker.handle('status', scope, tab)).status, 'disable-failed');
  setWriteFailure(false);
  await worker.handle('disable', scope, other);
  assert.equal((await create().handle('status', scope, tab)).enabled, false);
});
