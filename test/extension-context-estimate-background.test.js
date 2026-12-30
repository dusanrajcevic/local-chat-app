const test = require('node:test');
const assert = require('node:assert/strict');

const background = require('../browser-extension/background');

function createStorageArea(initial = {}) {
  const data = { ...initial };
  return {
    data,
    area: {
      async get(keys) {
        if (keys === undefined || keys === null) return { ...data };
        if (typeof keys === 'string') return data[keys] === undefined ? {} : { [keys]: data[keys] };
        const result = { ...keys };
        for (const key of Object.keys(keys)) {
          if (data[key] !== undefined) result[key] = data[key];
        }
        return result;
      },
      async set(values) {
        Object.assign(data, values);
      },
      async remove(keys) {
        for (const key of Array.isArray(keys) ? keys : [keys]) delete data[key];
      },
      async setAccessLevel() {}
    }
  };
}

function installChromeStorage() {
  const local = createStorageArea({
    localChatToken: 'test-token',
    localChatPairedOrigin: 'http://localhost:3000'
  });
  const sync = createStorageArea({ localAppUrl: 'http://localhost:3000' });
  global.chrome = {
    runtime: { id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' },
    storage: { local: local.area, sync: sync.area }
  };
  return { local, sync };
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

test.afterEach(() => {
  background.resetStorageSecurityForTests();
  delete global.chrome;
  delete global.fetch;
});

test('context estimate bridge calls only the local metadata endpoint and never a provider origin', async () => {
  installChromeStorage();
  const sessionId = 'chat_1700000000000_77777777';
  const anchorMessageId = 'msg_1700000000000_11111111';
  const calls = [];
  const estimate = {
    sessionId,
    archived: { estimatedTokens: 500, messageCount: 4 },
    workingContext: { available: true, estimatedTokens: 550 }
  };

  global.fetch = async (url, options = {}) => {
    const parsed = new URL(String(url));
    calls.push({ url: parsed, options });
    if (parsed.pathname === '/api/health') return jsonResponse({ ok: true });
    if (parsed.pathname === `/api/sessions/${sessionId}/context-estimate`) {
      assert.equal(parsed.searchParams.get('anchorMessageId'), anchorMessageId);
      assert.equal(options.headers['X-Local-Chat-Token'], 'test-token');
      return jsonResponse(estimate);
    }
    return jsonResponse({ error: `Unexpected URL ${url}` }, 500);
  };

  const result = await background.getLocalChatContextEstimate({ sessionId, anchorMessageId });
  assert.equal(result.ok, true);
  assert.deepEqual(result.estimate, estimate);
  assert.deepEqual(
    calls.map((call) => call.url.pathname),
    ['/api/health', `/api/sessions/${sessionId}/context-estimate`]
  );
  for (const call of calls) {
    assert.equal(call.url.origin, 'http://localhost:3000');
    assert.equal(call.options.method || 'GET', 'GET');
  }
  await assert.rejects(() => background.getLocalChatContextEstimate({}), /session id/i);
});

test('runtime routing exposes the metadata estimate bridge without touching provider requests', async () => {
  installChromeStorage();
  const sessionId = 'chat_1700000000000_88888888';
  const calls = [];
  global.fetch = async (url, options = {}) => {
    const parsed = new URL(String(url));
    calls.push({ pathname: parsed.pathname, options });
    if (parsed.pathname === '/api/health') return jsonResponse({ ok: true });
    if (parsed.pathname === `/api/sessions/${sessionId}/context-estimate`) {
      assert.equal(parsed.searchParams.get('anchorMessageId'), null);
      return jsonResponse({ sessionId, archived: { estimatedTokens: 0, messageCount: 0 } });
    }
    return jsonResponse({ error: `Unexpected URL ${url}` }, 500);
  };

  const response = await new Promise((resolve) => {
    const isAsync = background.handleRuntimeMessage(
      { type: 'GET_LOCAL_CHAT_CONTEXT_ESTIMATE', payload: { sessionId } },
      {},
      resolve
    );
    assert.equal(isAsync, true);
  });
  assert.equal(response.ok, true);
  assert.equal(response.estimate.sessionId, sessionId);
  assert.deepEqual(
    calls.map((call) => call.pathname),
    ['/api/health', `/api/sessions/${sessionId}/context-estimate`]
  );
  assert.equal(
    calls.some((call) => (call.options.method || 'GET') === 'POST'),
    false
  );
});
