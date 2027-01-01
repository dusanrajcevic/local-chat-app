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
        if (Array.isArray(keys))
          return Object.fromEntries(keys.filter((key) => key in data).map((key) => [key, data[key]]));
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

test('context settings use protected local storage, validate input, and broadcast to subscribed tabs', async () => {
  const local = createStorageArea({
    localChatToken: 'test-token',
    localChatPairedOrigin: 'http://localhost:3000'
  });
  const sync = createStorageArea({
    localAppUrl: 'http://localhost:3000',
    localChatContextSettings: { version: 1, providers: { chatgpt: { window: 999000 } } }
  });
  const session = createStorageArea({});
  const sent = [];
  global.chrome = {
    runtime: { id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' },
    storage: { local: local.area, sync: sync.area, session: session.area },
    tabs: {
      async sendMessage(tabId, message) {
        sent.push({ tabId, message });
      }
    }
  };
  const settings = {
    version: 1,
    thresholds: { suggestPercent: 70, warnPercent: 85, reservePercent: 15 },
    providers: { chatgpt: { window: 1000, models: {}, activeModel: '' } }
  };

  assert.deepEqual(await background.getLocalChatContextSettings({}, { tab: { id: 7 } }), {
    ok: true,
    settings: null
  });
  await background.setLocalChatContextSettings({ settings }, { tab: { id: 7 } });
  await background.getLocalChatContextSettings({}, { tab: { id: 9 } });
  assert.deepEqual(local.data.localChatContextSettings, settings);
  assert.equal(sync.data.localChatContextSettings.providers.chatgpt.window, 999000, 'sync storage remains untouched');

  const updated = {
    ...settings,
    providers: { chatgpt: { window: 2000, models: { 'gpt-5': 4000 }, activeModel: 'gpt-5' } }
  };
  await background.setLocalChatContextSettings({ settings: updated }, { tab: { id: 7 } });
  assert.deepEqual(local.data.localChatContextSettings, updated);
  assert.ok(sent.some((entry) => entry.tabId === 7 && entry.message.type === 'LOCAL_CHAT_CONTEXT_SETTINGS_CHANGED'));
  assert.ok(sent.some((entry) => entry.tabId === 9 && entry.message.type === 'LOCAL_CHAT_CONTEXT_SETTINGS_CHANGED'));

  await assert.rejects(
    () =>
      background.setLocalChatContextSettings(
        { settings: { ...settings, title: 'Private chat title' } },
        { tab: { id: 7 } }
      ),
    /unknown|invalid|field/i
  );
  assert.deepEqual(local.data.localChatContextSettings, updated);
  await assert.rejects(
    () =>
      background.setLocalChatContextSettings(
        { settings: { ...settings, thresholds: { suggestPercent: 90, warnPercent: 80, reservePercent: 15 } } },
        { tab: { id: 7 } }
      ),
    /greater than suggest/i
  );
});

test('observed metadata uses extension session storage keyed by tab and conversation identity', async () => {
  const local = createStorageArea({
    localChatToken: 'test-token',
    localChatPairedOrigin: 'http://localhost:3000'
  });
  const sync = createStorageArea({ localAppUrl: 'http://localhost:3000' });
  const session = createStorageArea({});
  global.chrome = {
    runtime: { id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' },
    storage: { local: local.area, sync: sync.area, session: session.area },
    tabs: { async sendMessage() {} }
  };
  const payload = {
    providerKey: 'chatgpt',
    conversationFacet: 'c_0123456789abcdef',
    sessionId: 'chat_alpha'
  };
  const record = {
    baselineTokens: 200,
    anchorMessageId: 'msg_1700000000000_anchor00',
    awaitingAnchor: false
  };

  await background.setLocalChatContextObservedState({ ...payload, record }, { tab: { id: 7 } });
  assert.deepEqual(await background.getLocalChatContextObservedState(payload, { tab: { id: 7 } }), {
    ok: true,
    record
  });
  assert.deepEqual(await background.getLocalChatContextObservedState(payload, { tab: { id: 8 } }), {
    ok: true,
    record: null
  });
  const stored = JSON.stringify(session.data);
  assert.equal(stored.includes('chatgpt.com'), false);
  assert.equal(stored.includes('/c/'), false);
  assert.equal(stored.includes('Private'), false);

  await assert.rejects(
    () =>
      background.setLocalChatContextObservedState(
        { ...payload, record: { ...record, text: 'Private conversation text' } },
        { tab: { id: 7 } }
      ),
    /invalid|unsupported|field/i
  );
  assert.equal(JSON.stringify(session.data).includes('Private conversation text'), false);

  const migrated = await background.migrateLocalChatContextObservedState(
    {
      providerKey: 'chatgpt',
      fromConversationFacet: payload.conversationFacet,
      toConversationFacet: 'c_fedcba9876543210',
      fromSessionId: 'chat_alpha',
      toSessionId: 'chat_alpha'
    },
    { tab: { id: 7 } }
  );
  assert.deepEqual(migrated, { ok: true, migrated: true });
  assert.equal((await background.getLocalChatContextObservedState(payload, { tab: { id: 7 } })).record, null);
  assert.deepEqual(
    (
      await background.getLocalChatContextObservedState(
        { ...payload, conversationFacet: 'c_fedcba9876543210' },
        { tab: { id: 7 } }
      )
    ).record,
    record
  );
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

test('compaction defaults are explicit and private to extension-local storage', async () => {
  const { local, sync } = installChromeStorage();
  const key = 'localChatCompactionPreferences';
  global.fetch = () => assert.fail('Editing settings must not fetch provider or local app endpoints');
  assert.deepEqual((await background.getCompactionPreferences({ tab: { id: 1 } })).preferences, { preset: 'balanced' });
  assert.equal(local.data[key], undefined);
  await background.setCompactionPreferences(
    {
      preferences: { preset: 'custom', summaryTargetTokens: 2500, retainTokens: 1234, focus: 'do not store' }
    },
    { tab: { id: 1 } }
  );
  assert.deepEqual(local.data[key], { version: 1, preset: 'custom', summaryTargetTokens: 2500, retainTokens: 1234 });
  assert.deepEqual((await background.getCompactionPreferences({ tab: { id: 2 } })).preferences, {
    preset: 'custom',
    summaryTargetTokens: 2500,
    retainTokens: 1234
  });
  assert.equal(sync.data[key], undefined);
  await assert.rejects(
    background.setCompactionPreferences({ preferences: { preset: 'custom' } }, {}),
    /Summary target/
  );
  await background.setCompactionPreferences({ preferences: { preset: 'balanced' } }, {});
  assert.deepEqual(local.data[key], { version: 1, preset: 'balanced' });
});

test('protected settings writes revoke only changed automatic scopes, even when values return to A', async () => {
  const { local } = installChromeStorage();
  const revoked = [];
  chrome.tabs = {
    query: async () => [{ id: 1 }, { id: 2 }],
    async sendMessage(tabId, message) {
      if (message.type === 'LOCAL_CHAT_AUTOMATION_REVOKED') revoked.push([tabId, message.payload.keys]);
    }
  };
  const sessionId = 'chat_1700000000000_77777777';
  global.fetch = async (url) => {
    assert.equal(new URL(url).pathname, '/api/active-session');
    return jsonResponse({ sessionId, session: { id: sessionId, kind: 'normal' } });
  };
  const settings = {
    automationPercent: 35,
    thresholds: { suggestPercent: 70, warnPercent: 85, reservePercent: 15 },
    providers: { chatgpt: { window: 32000, models: { m: 60000 }, activeModel: '' }, claude: { window: 128000 } }
  };
  const send = async (provider, command, fields = {}) => {
    const chatgpt = provider === 'chatgpt';
    const page = chatgpt ? 'https://chatgpt.com/c/chat' : 'https://claude.ai/chat/chat';
    const sender = { tab: { id: chatgpt ? 1 : 2 }, documentId: provider, frameId: 0, url: page };
    return new Promise((resolve) =>
      background.handleRuntimeMessage(
        {
          type: 'LOCAL_CHAT_AUTOMATION',
          command,
          payload: { page, sessionId, identity: `${provider}:conversation:chat`, ...fields }
        },
        sender,
        resolve
      )
    );
  };
  await background.setLocalChatContextSettings({ settings });
  async function enable(provider, fields) {
    const { currentConfig } = await send(provider, 'status', fields);
    assert.equal((await send(provider, 'enable', { ...fields, config: currentConfig })).enabled, true);
  }
  await enable('chatgpt');
  await enable('claude');
  await background.setLocalChatContextSettings({
    settings: { ...settings, thresholds: { ...settings.thresholds, suggestPercent: 65 } }
  });
  assert.equal((await send('chatgpt', 'status')).enabled, true);
  assert.equal(revoked.length, 0);
  for (const mutation of [
    { ...settings, providers: { ...settings.providers, chatgpt: { window: 64000, models: { m: 60000 } } } },
    {
      ...settings,
      providers: { ...settings.providers, chatgpt: { window: 32000, models: { m: 60000 }, activeModel: 'm' } }
    }
  ]) {
    await background.setLocalChatContextSettings({ settings: mutation }, { tab: { id: 2 } });
    await background.setLocalChatContextSettings({ settings });
    assert.equal((await send('chatgpt', 'status')).enabled, false);
    assert.equal((await send('claude', 'status')).enabled, true);
    await enable('chatgpt');
  }
  await enable('chatgpt', { model: 'm' });
  await background.setLocalChatContextSettings({
    settings: { ...settings, providers: { ...settings.providers, chatgpt: { window: 32000, models: { m: 64000 } } } }
  });
  await background.setLocalChatContextSettings({ settings });
  assert.equal((await send('chatgpt', 'status', { model: 'm' })).enabled, false);
  assert.equal((await send('claude', 'status')).enabled, true);
  for (const mutation of [
    { ...settings, automationPercent: 30 },
    { ...settings, thresholds: { ...settings.thresholds, reservePercent: 10 } }
  ]) {
    await enable('chatgpt');
    await enable('claude');
    await background.setLocalChatContextSettings({ settings: mutation });
    await background.setLocalChatContextSettings({ settings });
    assert.equal((await send('chatgpt', 'status')).enabled, false);
    assert.equal((await send('claude', 'status')).enabled, false);
  }
  await enable('chatgpt');
  await background.setCompactionPreferences({ preferences: { preset: 'research' } });
  await background.setCompactionPreferences({ preferences: { preset: 'balanced' } });
  assert.equal((await send('chatgpt', 'status')).enabled, false);
  assert.ok(revoked.some(([tabId, keys]) => tabId === 2 && keys.some((key) => key.includes('chatgpt'))));
  assert.ok(Object.values(local.data.localChatCompactionAutomation.records).every((record) => !record.consent));
});
