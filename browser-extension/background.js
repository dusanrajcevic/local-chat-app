let localApiConfig;
let contextMeter;
let compactionPreferences;
let automationModule;
let automationProviders;
if (typeof module !== 'undefined' && module.exports) {
  localApiConfig = require('./local-api');
  contextMeter = require('./content-context-meter');
  compactionPreferences = require('./compaction-preferences');
  automationModule = require('./background-automation');
  automationProviders = require('./content-providers');
} else {
  globalThis.importScripts(
    'local-api.js',
    'content-context-meter.js',
    'compaction-preferences.js',
    'providers/chatgpt.js',
    'providers/claude.js',
    'providers/deepseek.js',
    'providers/gemini.js',
    'content-providers.js',
    'fresh-chat-handoff.js',
    'background-fresh-chat.js',
    'background-automation.js'
  );
  localApiConfig = globalThis.LocalChatApiConfig;
  contextMeter = globalThis.LocalChatContextMeter;
  compactionPreferences = globalThis.LocalChatCompactionPreferences;
  automationModule = globalThis.LocalChatBackgroundAutomation;
  automationProviders = globalThis.LocalChatContentProviders;
}

const { DEFAULT_LOCAL_APP_URL, DEFAULT_FETCH_TIMEOUT_MS, normalizeBaseUrl, normalizeApiUrl } = localApiConfig;
const PREFERENCE_KEYS = ['localAppUrl', 'localChatAutoSendEnabled', 'localChatSidebarSelectedFolderId'];
const COMPACTION_PREFERENCES_KEY = 'localChatCompactionPreferences';
const CONTEXT_SETTINGS_STORAGE_KEY = 'localChatContextSettings';
const CONTEXT_OBSERVED_STORAGE_PREFIX = 'localChatContextObserved';
const contextSettingsSubscriberTabs = new Set();
const contextObservedMemory = new Map();
let storageSecurityPromise = null;
const responseCache = new Map();

function preferenceStorage() {
  return chrome.storage.sync || chrome.storage.local;
}

function resetStorageSecurityForTests() {
  storageSecurityPromise = null;
  responseCache.clear();
}

async function initializeStorageSecurity() {
  if (storageSecurityPromise) return storageSecurityPromise;

  storageSecurityPromise = (async () => {
    const local = chrome.storage.local;
    const preferences = preferenceStorage();

    if (preferences !== local && local?.get && preferences?.get && preferences?.set) {
      const legacy = await local.get(PREFERENCE_KEYS);
      const current = await preferences.get(PREFERENCE_KEYS);
      const migration = {};
      for (const key of PREFERENCE_KEYS) {
        if (current?.[key] === undefined && legacy?.[key] !== undefined) migration[key] = legacy[key];
      }
      if (Object.keys(migration).length > 0) await preferences.set(migration);
      if (local.remove) await local.remove(PREFERENCE_KEYS);
    }

    if (local?.get && local?.set) {
      const secrets = await local.get({ localChatToken: '', localChatPairedOrigin: '' });
      if (secrets.localChatToken && !secrets.localChatPairedOrigin) {
        const currentPreferences = await preferences.get({ localAppUrl: DEFAULT_LOCAL_APP_URL });
        await local.set({ localChatPairedOrigin: normalizeBaseUrl(currentPreferences.localAppUrl) });
      }
    }

    if (local?.setAccessLevel) {
      await local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
    }
    if (chrome.storage.session?.setAccessLevel) {
      await chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
    }
  })().catch((error) => {
    storageSecurityPromise = null;
    throw error;
  });

  return storageSecurityPromise;
}

async function getSettings() {
  await initializeStorageSecurity();
  const [preferenceData, secretData] = await Promise.all([
    preferenceStorage().get({ localAppUrl: DEFAULT_LOCAL_APP_URL }),
    chrome.storage.local.get({ localChatToken: '', localChatPairedOrigin: '' })
  ]);

  return {
    localAppUrl: normalizeBaseUrl(preferenceData.localAppUrl),
    localChatToken: String(secretData.localChatToken || '').trim(),
    localChatPairedOrigin: String(secretData.localChatPairedOrigin || '').trim(),
    extensionId: String(chrome.runtime?.id || '').trim()
  };
}

function requestHeaders(settings, options = {}, { authenticate = true } = {}) {
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  if (settings?.extensionId) headers['X-Local-Chat-Extension-Id'] = settings.extensionId;
  if (authenticate && settings?.localChatToken) headers['X-Local-Chat-Token'] = settings.localChatToken;
  return headers;
}

function responseMetadata(res) {
  const read = (name) => res.headers?.get?.(name) || null;
  return {
    etag: read('etag'),
    totalCount: read('x-total-count'),
    pageOffset: read('x-page-offset'),
    pageLimit: read('x-page-limit'),
    hasMore: read('x-has-more'),
    link: read('link')
  };
}

function cloneJson(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

async function fetchJsonResult(url, options = {}, fetchOptions = {}) {
  const settings = fetchOptions.settings || (await getSettings());
  const authenticate = fetchOptions.authenticate !== false;
  if (authenticate && !settings.localChatToken) {
    throw new Error('Browser extension is not paired with Local Chat App.');
  }
  if (authenticate && !settings.localChatPairedOrigin) {
    throw new Error('Browser extension is not paired with Local Chat App.');
  }
  if (authenticate && normalizeBaseUrl(settings.localChatPairedOrigin) !== settings.localAppUrl) {
    throw new Error('Local app URL changed. Pair the browser extension again before sending data.');
  }

  const safeUrl = normalizeApiUrl(url, settings.localAppUrl);
  const method = String(options.method || 'GET').toUpperCase();
  const cached = method === 'GET' ? responseCache.get(safeUrl) : null;
  const requestOptions = {
    ...options,
    headers: requestHeaders(settings, options, { authenticate })
  };
  if (cached?.metadata?.etag && !requestOptions.headers['If-None-Match']) {
    requestOptions.headers['If-None-Match'] = cached.metadata.etag;
  }

  const controller = new AbortController();
  const timeoutMs = Number(fetchOptions.timeoutMs || DEFAULT_FETCH_TIMEOUT_MS);
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(safeUrl, { ...requestOptions, signal: controller.signal });
    if (res.status === 304) {
      if (!cached) throw new Error('Received a cache response without a cached value.');
      return { data: cloneJson(cached.data), metadata: { ...cached.metadata }, status: 304 };
    }

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw Object.assign(new Error(data.error || `${res.status} ${res.statusText}`), {
        status: res.status,
        action: data.action
      });
    }

    const metadata = responseMetadata(res);
    if (method === 'GET') {
      if (metadata.etag && !res.headers?.get?.('cache-control')?.includes('no-store'))
        responseCache.set(safeUrl, { data: cloneJson(data), metadata: { ...metadata } });
      else responseCache.delete(safeUrl);
    } else {
      responseCache.clear();
    }
    return { data, metadata, status: res.status };
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw new Error('Local Chat App request timed out.', { cause: error });
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchJson(url, options = {}, fetchOptions = {}) {
  return (await fetchJsonResult(url, options, fetchOptions)).data;
}

async function pairLocalChatApp(payload = {}) {
  await initializeStorageSecurity();
  const code = String(payload.code || '')
    .trim()
    .toUpperCase();
  if (!/^[A-F0-9]{12}$/.test(code)) throw new Error('Enter the 12-character pairing code from Local Chat App.');

  const currentPreferences = await preferenceStorage().get({ localAppUrl: DEFAULT_LOCAL_APP_URL });
  const localAppUrl = normalizeBaseUrl(payload.localAppUrl || currentPreferences.localAppUrl);
  const settings = {
    localAppUrl,
    localChatToken: '',
    extensionId: String(chrome.runtime?.id || '').trim()
  };
  if (!settings.extensionId) throw new Error('Could not determine the browser extension ID.');

  const result = await fetchJson(
    `${localAppUrl}/api/extension/pair`,
    {
      method: 'POST',
      body: JSON.stringify({ code })
    },
    { authenticate: false, settings }
  );

  if (!result?.token) throw new Error('Local Chat App did not return a pairing token.');
  await Promise.all([
    preferenceStorage().set({ localAppUrl }),
    chrome.storage.local.set({ localChatToken: result.token, localChatPairedOrigin: localAppUrl })
  ]);

  return { ok: true, localAppUrl, extensionId: result.extensionId || settings.extensionId };
}

async function checkLocalChatApp() {
  const { localAppUrl } = await getSettings();
  const [health, active] = await Promise.all([
    fetchJson(`${localAppUrl}/api/health`),
    fetchJson(`${localAppUrl}/api/active-session`)
  ]);

  return {
    ok: true,
    localAppUrl,
    health,
    active
  };
}

async function getActiveSession(baseUrl) {
  const active = await fetchJson(`${baseUrl}/api/active-session`);
  if (!active?.sessionId) {
    throw new Error('No active local chat session. Open a session in your local app first.');
  }
  return active;
}

async function saveMessage(payload) {
  const text = String(payload.text || '').trim();
  if (!text) throw new Error('No message text was found to save.');

  const sender = payload.sender === 'me' ? 'me' : 'bot';

  const { localAppUrl } = await getSettings();
  await fetchJson(`${localAppUrl}/api/health`);

  const explicitSessionId = String(payload.sessionId || '').trim();
  const active = explicitSessionId ? null : await getActiveSession(localAppUrl);
  const sessionId = explicitSessionId || active.sessionId;
  const idempotencyKey = String(payload.idempotencyKey || '').trim();

  const message = await fetchJson(`${localAppUrl}/api/sessions/${encodeURIComponent(sessionId)}/messages`, {
    method: 'POST',
    headers: idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {},
    body: JSON.stringify({
      sender,
      text,
      source: payload.source || '',
      providerKey: payload.providerKey || '',
      idempotencyKey
    })
  });

  const sessionTitle =
    active?.session?.title || payload.sessionTitle || (explicitSessionId ? 'selected session' : 'active session');

  return {
    ok: true,
    sessionId,
    sessionTitle,
    message
  };
}

async function createLocalChatSession(payload) {
  const title = String(payload.title || '').trim();
  if (!title) throw new Error('Session name is required.');

  const provider = String(payload.provider || 'AI Bot').trim() || 'AI Bot';
  const pinnedFolderId = String(payload.pinnedFolderId || '').trim() || null;
  const { localAppUrl } = await getSettings();
  await fetchJson(`${localAppUrl}/api/health`);

  const session = await fetchJson(`${localAppUrl}/api/sessions`, {
    method: 'POST',
    body: JSON.stringify({ title, aiName: provider, pinnedFolderId })
  });

  const active = await fetchJson(`${localAppUrl}/api/active-session`, {
    method: 'PUT',
    body: JSON.stringify({ sessionId: session.id })
  });

  return {
    ok: true,
    sessionId: session.id,
    sessionTitle: session.title,
    active
  };
}

async function createLocalChatFolder(payload = {}) {
  const name = String(payload.name || '').trim();
  if (!name) throw new Error('Folder name is required.');

  const { localAppUrl } = await getSettings();
  await fetchJson(`${localAppUrl}/api/health`);

  const folder = await fetchJson(`${localAppUrl}/api/folders`, {
    method: 'POST',
    body: JSON.stringify({ name })
  });

  return { ok: true, folder };
}

async function updateLocalChatSessionFolder(payload = {}) {
  const sessionId = String(payload.sessionId || '').trim();
  if (!sessionId) throw new Error('Session ID is required.');

  const pinnedFolderId = String(payload.pinnedFolderId || '').trim() || null;
  const { localAppUrl } = await getSettings();
  await fetchJson(`${localAppUrl}/api/health`);

  const session = await fetchJson(`${localAppUrl}/api/sessions/${encodeURIComponent(sessionId)}/pin`, {
    method: 'PATCH',
    body: JSON.stringify({ pinnedFolderId })
  });

  return { ok: true, sessionId: session.id || sessionId, session };
}

async function updateLocalChatSessionTitle(payload = {}) {
  const sessionId = String(payload.sessionId || '').trim();
  if (!sessionId) throw new Error('Session ID is required.');

  const title = String(payload.title || '').trim();
  if (!title) throw new Error('Chat title is required.');

  const { localAppUrl } = await getSettings();
  await fetchJson(`${localAppUrl}/api/health`);

  const session = await fetchJson(`${localAppUrl}/api/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ title })
  });

  return { ok: true, sessionId: session.id || sessionId, session };
}

async function deleteLocalChatSession(payload = {}) {
  const sessionId = String(payload.sessionId || '').trim();
  if (!sessionId) throw new Error('Session ID is required.');

  const { localAppUrl } = await getSettings();
  await fetchJson(`${localAppUrl}/api/health`);

  await fetchJson(`${localAppUrl}/api/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'DELETE'
  });

  return { ok: true, sessionId };
}

async function updateLocalChatFolderName(payload = {}) {
  const folderId = String(payload.folderId || '').trim();
  if (!folderId) throw new Error('Folder ID is required.');

  const name = String(payload.name || '').trim();
  if (!name) throw new Error('Folder name is required.');

  const { localAppUrl } = await getSettings();
  await fetchJson(`${localAppUrl}/api/health`);

  const folder = await fetchJson(`${localAppUrl}/api/folders/${encodeURIComponent(folderId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ name })
  });

  return { ok: true, folderId: folder.id || folderId, folder };
}

async function deleteLocalChatFolder(payload = {}) {
  const folderId = String(payload.folderId || '').trim();
  if (!folderId) throw new Error('Folder ID is required.');

  const { localAppUrl } = await getSettings();
  await fetchJson(`${localAppUrl}/api/health`);

  await fetchJson(`${localAppUrl}/api/folders/${encodeURIComponent(folderId)}`, {
    method: 'DELETE'
  });

  return { ok: true, folderId };
}

async function listRecentLocalChats(payload = {}) {
  const rawLimit = Number(payload.limit || 100);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 500) : 100;
  const rawOffset = Number(payload.offset || 0);
  const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.floor(rawOffset) : 0;

  const { localAppUrl } = await getSettings();
  await fetchJson(`${localAppUrl}/api/health`);
  const response = await fetchJsonResult(
    `${localAppUrl}/api/recent-chats?limit=${encodeURIComponent(limit)}&offset=${encodeURIComponent(offset)}`
  );
  const chats = Array.isArray(response.data) ? response.data : [];
  const hasMore = response.metadata.hasMore === 'true';

  return {
    ok: true,
    chats,
    offset,
    limit,
    hasMore,
    nextOffset: hasMore ? offset + chats.length : null,
    total: response.metadata.totalCount === null ? null : Number(response.metadata.totalCount)
  };
}

async function searchLocalChats(payload = {}) {
  const query = String(payload.query || payload.q || '').trim();
  const rawLimit = Number(payload.limit || 100);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 500) : 100;
  const rawOffset = Number(payload.offset || 0);
  const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.floor(rawOffset) : 0;

  const { localAppUrl } = await getSettings();
  await fetchJson(`${localAppUrl}/api/health`);

  const params = new URLSearchParams();
  params.set('q', query);
  params.set('limit', String(limit));
  params.set('offset', String(offset));
  const data = await fetchJson(`${localAppUrl}/api/search-chats?${params.toString()}`);

  return {
    ok: true,
    chats: Array.isArray(data.results) ? data.results : [],
    query: data.query || query,
    count: data.count || 0,
    offset: data.offset ?? offset,
    limit: data.limit ?? limit,
    hasMore: Boolean(data.hasMore),
    nextOffset: data.nextOffset ?? null,
    total: data.total ?? null
  };
}

async function listLocalSidebarData(payload = {}) {
  const rawLimit = Number(payload.limit || 500);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 1000) : 500;

  const { localAppUrl } = await getSettings();
  await fetchJson(`${localAppUrl}/api/health`);

  const [folders, sessions, active] = await Promise.all([
    fetchJson(`${localAppUrl}/api/folders`),
    fetchJson(`${localAppUrl}/api/sessions?limit=${encodeURIComponent(limit)}&offset=0`),
    fetchJson(`${localAppUrl}/api/active-session`)
  ]);

  return {
    ok: true,
    folders: Array.isArray(folders) ? folders : [],
    sessions: Array.isArray(sessions) ? sessions.slice(0, limit) : [],
    active,
    activeSessionId: active?.sessionId || null
  };
}

async function setActiveLocalChatSession(payload = {}) {
  const sessionId = String(payload.sessionId || '').trim();
  if (!sessionId) throw new Error('Session ID is required.');

  const { localAppUrl } = await getSettings();
  await fetchJson(`${localAppUrl}/api/health`);

  const active = await fetchJson(`${localAppUrl}/api/active-session`, {
    method: 'PUT',
    body: JSON.stringify({ sessionId, expectedSessionId: payload.expectedSessionId })
  });

  return {
    ok: true,
    sessionId: active.sessionId,
    sessionTitle: active.session?.title || 'active session',
    active
  };
}

async function planLocalChatCompaction(payload = {}, advance = false) {
  const {
    sessionId,
    providerKey,
    requestId,
    planId,
    memory,
    rebuildFromParent,
    preferences,
    providerBudget,
    automaticObservedTokens,
    previewOnly
  } = payload;
  if (!sessionId || !providerKey || !requestId) throw new Error('Missing compaction plan inputs.');
  if (advance && (!planId || !memory)) throw new Error('A plan ID and structured memory are required.');
  const { localAppUrl } = await getSettings();
  const path = advance ? 'next' : 'plan';
  try {
    const plan = await fetchJson(`${localAppUrl}/api/sessions/${encodeURIComponent(sessionId)}/compaction/${path}`, {
      method: 'POST',
      body: JSON.stringify({
        requestId,
        providerKey,
        ...(advance
          ? { planId, memory }
          : {
              requireActive: true,
              preferences,
              providerBudget,
              automaticObservedTokens,
              previewOnly,
              ...(rebuildFromParent === true ? { rebuildFromParent } : {})
            })
      })
    });
    return { ok: true, plan };
  } catch (error) {
    if ([404, 405].includes(error.status))
      throw new Error('Update Local Chat App and reload the extension to use rolling compaction.', { cause: error });
    throw error;
  }
}

async function upsertLocalChatCompaction(payload = {}) {
  const sessionId = String(payload.sessionId || '').trim();
  if (!sessionId) throw new Error('Session ID is required.');

  const requestId = String(payload.requestId || '').trim();
  if (!requestId) throw new Error('Compaction request ID is required.');

  const compactedMessage = String(payload.compactedMessage || '').trim();
  const structured = payload.memory !== undefined || payload.planId !== undefined;
  if (structured && (!payload.memory || !payload.planId || compactedMessage))
    throw new Error('A plan ID and structured memory are required.');
  if (!structured && !compactedMessage) throw new Error('Compacted message is required.');

  const providerKey = String(payload.providerKey || '').trim();
  const { localAppUrl } = await getSettings();
  await fetchJson(`${localAppUrl}/api/health`);

  const session = await fetchJson(`${localAppUrl}/api/sessions/${encodeURIComponent(sessionId)}/compaction`, {
    method: 'PUT',
    body: JSON.stringify({
      requestId,
      providerKey,
      ...(structured ? { memory: payload.memory, planId: payload.planId } : { compactedMessage })
    })
  });

  return {
    ok: true,
    sessionId: session.id,
    sessionTitle: session.title || 'compacted session',
    session
  };
}

function assertKnownSettingsKeys(value, allowedKeys, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`Context ${label} must be an object.`);
  }
  for (const key of Object.keys(value)) {
    if (!allowedKeys.includes(key)) throw new Error(`Unknown context ${label} field: ${key}`);
  }
}

function validateContextSettingsForStorage(raw) {
  assertKnownSettingsKeys(raw, ['version', 'thresholds', 'providers', 'automationPercent'], 'settings');
  if (raw.thresholds !== undefined) {
    assertKnownSettingsKeys(raw.thresholds, ['suggestPercent', 'warnPercent', 'reservePercent'], 'threshold');
  }
  if (raw.providers !== undefined) {
    if (!raw.providers || typeof raw.providers !== 'object' || Array.isArray(raw.providers)) {
      throw new TypeError('Context providers must be an object.');
    }
    for (const provider of Object.values(raw.providers)) {
      assertKnownSettingsKeys(provider, ['window', 'models', 'activeModel'], 'provider settings');
    }
  }
  return contextMeter.normalizeContextSettings(raw);
}

function tabIdFromSender(sender) {
  const tabId = sender?.tab?.id;
  return Number.isInteger(tabId) && tabId >= 0 ? tabId : null;
}

function registerContextSettingsTab(sender) {
  const tabId = tabIdFromSender(sender);
  if (tabId !== null) contextSettingsSubscriberTabs.add(tabId);
  return tabId;
}

async function broadcastContextSettings(settings, senderTabId, type = 'LOCAL_CHAT_CONTEXT_SETTINGS_CHANGED') {
  const targetTabs = new Set(contextSettingsSubscriberTabs);
  if (senderTabId !== null) targetTabs.add(senderTabId);
  if (!chrome?.tabs?.sendMessage || !targetTabs.size) return;
  await Promise.all(
    [...targetTabs].map(async (tabId) => {
      try {
        await chrome.tabs.sendMessage(tabId, {
          type,
          payload: { settings }
        });
      } catch {
        // Closed or non-receiving tabs are ignored.
      }
    })
  );
}

async function getLocalChatContextSettings(_payload = {}, sender = {}) {
  await initializeStorageSecurity();
  registerContextSettingsTab(sender);
  const data = await chrome.storage.local.get({ [CONTEXT_SETTINGS_STORAGE_KEY]: null });
  return { ok: true, settings: data?.[CONTEXT_SETTINGS_STORAGE_KEY] ?? null };
}

async function setLocalChatContextSettings(payload = {}, sender = {}) {
  await initializeStorageSecurity();
  const senderTabId = registerContextSettingsTab(sender);
  const settings = validateContextSettingsForStorage(payload.settings);
  await saveAutomationSettings({ [CONTEXT_SETTINGS_STORAGE_KEY]: settings });
  await broadcastContextSettings(settings, senderTabId);
  return { ok: true, settings };
}

async function getCompactionPreferences(sender = {}) {
  await initializeStorageSecurity();
  registerContextSettingsTab(sender);
  const data = await chrome.storage.local.get({ [COMPACTION_PREFERENCES_KEY]: null });
  return { ok: true, preferences: compactionPreferences.parseStoredPreferences(data[COMPACTION_PREFERENCES_KEY]) };
}

async function setCompactionPreferences(payload, sender) {
  await initializeStorageSecurity();
  const preferences = compactionPreferences.normalizePreferences(payload.preferences);
  await saveAutomationSettings({ [COMPACTION_PREFERENCES_KEY]: { version: 1, ...preferences } });
  await broadcastContextSettings(
    preferences,
    registerContextSettingsTab(sender),
    'LOCAL_CHAT_COMPACTION_PREFERENCES_CHANGED'
  );
  return { ok: true, preferences };
}

const AUTOMATION_STORAGE_KEY = 'localChatCompactionAutomation';
const automation = automationModule.createCoordinator({
  read: async () => {
    if (!chrome.storage.local.setAccessLevel) throw new Error('Protected automation storage is unavailable.');
    await initializeStorageSecurity();
    return (await chrome.storage.local.get(AUTOMATION_STORAGE_KEY))[AUTOMATION_STORAGE_KEY];
  },
  write: (data) => chrome.storage.local.set({ [AUTOMATION_STORAGE_KEY]: data })
});

function automationConfigFor(basis, rawSettings, preferences) {
  const settings = contextMeter.parseStoredContextSettings(rawSettings);
  const { window, model } = contextMeter.resolveContextWindow(settings, basis?.providerKey, basis?.model);
  const threshold = contextMeter.getAutomationPercent(settings);
  const { reservePercent } = settings.thresholds;
  return {
    window,
    threshold,
    budget: window ? Math.floor((window * (100 - reservePercent)) / 100) : null,
    config: window ? JSON.stringify([window, model, threshold, reservePercent, preferences]) : ''
  };
}

async function broadcastAutomationRevocation(keys) {
  if (!keys.length || !chrome.tabs?.query || !chrome.tabs?.sendMessage) return;
  const tabs = await chrome.tabs.query({}).catch(() => []);
  await Promise.allSettled(
    tabs.map((tab) =>
      chrome.tabs.sendMessage(tab.id, {
        type: 'LOCAL_CHAT_AUTOMATION_REVOKED',
        payload: { keys }
      })
    )
  );
}

async function saveAutomationSettings(changes) {
  if (!chrome.storage.local.setAccessLevel) return chrome.storage.local.set(changes);
  const revoked = await automation.changeSettings(
    async () => {
      const values = {
        ...(await chrome.storage.local.get([CONTEXT_SETTINGS_STORAGE_KEY, COMPACTION_PREFERENCES_KEY])),
        ...changes
      };
      const preferences = compactionPreferences.parseStoredPreferences(values[COMPACTION_PREFERENCES_KEY]);
      return (_key, basis) => automationConfigFor(basis, values[CONTEXT_SETTINGS_STORAGE_KEY], preferences).config;
    },
    () => chrome.storage.local.set(changes)
  );
  await broadcastAutomationRevocation(revoked);
}

const AUTOMATION_TAB_COMMANDS = new Set([
  'status',
  'enable',
  'disable',
  'recover',
  'manual',
  'observe',
  'renew',
  'dispatch',
  'commit',
  'finish'
]);

async function automationMessage(command, payload, sender) {
  if (!AUTOMATION_TAB_COMMANDS.has(command)) throw new Error('Unknown automation command.');
  const tabId = tabIdFromSender(sender);
  const documentId = sender.documentId;
  if (tabId === null || sender.frameId !== 0 || !documentId || !sender.url)
    throw new Error('Automation requires a provider tab.');
  const senderUrl = new URL(sender.url);
  // The sender URL can describe the document before an SPA route change.
  const url = new URL(payload.page || sender.url);
  if (url.origin !== senderUrl.origin || !automationProviders.freshChatDestination(url))
    throw new Error('Unknown automation provider.');
  const identity = automationProviders.providerConversationIdentity(url);
  const conversation = identity?.key || url.origin;
  const concrete = ['conversation', 'temporary'].includes(identity?.kind);
  const { localAppUrl } = await getSettings();
  const sessionId = validateObservedStatePart(payload.sessionId, 'session', /^[A-Za-z0-9_-]{1,120}$/);
  let parent = payload.parent;
  if (!['finish', 'disable'].includes(command)) {
    const active = await getActiveSession(localAppUrl);
    if (active.sessionId !== sessionId) throw new Error('The active Local Chat session changed.');
    parent = active.session?.kind === 'compacted' ? active.session.parentSessionId : sessionId;
  }
  validateObservedStatePart(parent, 'archive', /^[A-Za-z0-9_-]{1,120}$/);
  const scope = {
    conversation,
    parent,
    sessionId,
    key: command === 'finish' ? payload.key : JSON.stringify([localAppUrl, conversation, parent])
  };
  const owner = { tabId, documentId };
  if (command === 'manual' || command === 'finish' || (['renew', 'dispatch'].includes(command) && !payload.automatic))
    return { ...(await automation.handle(command, scope, owner, payload)), parent, key: scope.key };
  if (!concrete || identity.key !== payload.identity) throw new Error('Open the matching provider conversation.');
  if (command === 'disable') {
    const result = await automation.handle(command, scope, owner);
    await broadcastAutomationRevocation([scope.key]);
    return { ...result, parent, key: scope.key };
  }

  const { settings } = await getLocalChatContextSettings({}, sender);
  const { preferences } = await getCompactionPreferences(sender);
  const basis = { providerKey: identity.providerKey, model: typeof payload.model === 'string' ? payload.model : '' };
  const { window, config, threshold, budget } = automationConfigFor(basis, settings, preferences);
  const limit = window ? Math.ceil((window * threshold) / 100) : null;
  const automatic = ['enable', 'observe', 'dispatch', 'renew', 'commit'].includes(command);
  const focused = async () =>
    (await chrome.tabs.query({ active: true, lastFocusedWindow: true })).some((tab) => tab.id === tabId);
  if (automatic && command !== 'observe' && (!window || config !== payload.config || !(await focused())))
    throw new Error('Automation settings or the active tab changed.');

  if (
    ['dispatch', 'commit'].includes(command) &&
    !(await validateAutomationPlan(localAppUrl, sessionId, identity.providerKey, payload))
  ) {
    throw new Error('The automatic compaction plan changed.');
  }
  async function resolveConfig() {
    const current = await getLocalChatContextSettings({}, sender);
    const saved = await getCompactionPreferences(sender);
    return automationConfigFor(basis, current.settings, saved.preferences).config;
  }

  const result = await automation.handle(command, scope, owner, {
    ...payload,
    config,
    basis,
    resolveConfig,
    eligible: payload.eligible === true && Boolean(window) && (command !== 'observe' || (await focused())),
    ...(command === 'observe'
      ? { sample: { ...payload.sample, config, limit: limit ?? Number.MAX_SAFE_INTEGER } }
      : {}),
    ...(['dispatch', 'commit', 'renew'].includes(command)
      ? { validate: async () => (await resolveConfig()) === config && (await focused()) }
      : {})
  });
  return {
    ...result,
    currentConfig: config,
    budget,
    threshold,
    window,
    preferences,
    parent,
    key: scope.key
  };
}

async function validateAutomationPlan(localAppUrl, sessionId, providerKey, payload) {
  const result = await fetchJson(`${localAppUrl}/api/sessions/${encodeURIComponent(sessionId)}/compaction/check`, {
    method: 'POST',
    body: JSON.stringify({
      providerKey,
      planId: payload.planId,
      requestId: payload.requestId,
      exchangeMessageId: payload.exchangeMessageId,
      promptMessageId: payload.promptMessageId
    })
  });
  return result?.ok === true;
}

function validateObservedStatePart(value, label, pattern) {
  const text = String(value || '');
  if (!pattern.test(text)) throw new Error(`Observed context ${label} is invalid.`);
  return text;
}

function contextObservedStorageKey(sender, payload, facetKey, sessionKey) {
  const tabId = tabIdFromSender(sender);
  const providerKey = validateObservedStatePart(payload.providerKey, 'provider', /^[a-z0-9_-]{1,40}$/);
  const conversationFacet = validateObservedStatePart(payload[facetKey], 'conversation', /^[a-z0-9_]{1,80}$/);
  const sessionId = validateObservedStatePart(payload[sessionKey], 'session', /^[A-Za-z0-9_-]{1,120}$/);
  return `${CONTEXT_OBSERVED_STORAGE_PREFIX}:${tabId ?? 'no-tab'}:${providerKey}:${conversationFacet}:${sessionId}`;
}

function normalizeObservedStateRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    throw new TypeError('Observed context record is invalid.');
  }
  for (const key of Object.keys(record)) {
    if (!['baselineTokens', 'anchorMessageId', 'awaitingAnchor'].includes(key)) {
      throw new Error(`Unknown observed context record field: ${key}`);
    }
  }
  const normalized = contextMeter.normalizeObservedRecord(record);
  if (!normalized) throw new Error('Observed context record is invalid.');
  return normalized;
}

async function readContextObservedStorage(key) {
  const session = chrome?.storage?.session;
  if (!session?.get) return contextObservedMemory.get(key) || null;
  const data = await session.get({ [key]: null });
  return data?.[key] ?? null;
}

async function writeContextObservedStorage(key, record) {
  const session = chrome?.storage?.session;
  if (!session?.set) {
    if (record) contextObservedMemory.set(key, record);
    else contextObservedMemory.delete(key);
    return;
  }
  if (record) await session.set({ [key]: record });
  else if (session.remove) await session.remove(key);
}

async function getLocalChatContextObservedState(payload = {}, sender = {}) {
  await initializeStorageSecurity();
  const key = contextObservedStorageKey(sender, payload, 'conversationFacet', 'sessionId');
  const raw = await readContextObservedStorage(key);
  return { ok: true, record: raw ? contextMeter.normalizeObservedRecord(raw) : null };
}

async function setLocalChatContextObservedState(payload = {}, sender = {}) {
  await initializeStorageSecurity();
  const key = contextObservedStorageKey(sender, payload, 'conversationFacet', 'sessionId');
  const record = normalizeObservedStateRecord(payload.record);
  await writeContextObservedStorage(key, record);
  return { ok: true, record };
}

async function migrateLocalChatContextObservedState(payload = {}, sender = {}) {
  await initializeStorageSecurity();
  const sourceKey = contextObservedStorageKey(sender, payload, 'fromConversationFacet', 'fromSessionId');
  const targetKey = contextObservedStorageKey(sender, payload, 'toConversationFacet', 'toSessionId');
  if (sourceKey === targetKey) return { ok: true, migrated: false };
  const record = await readContextObservedStorage(sourceKey);
  if (!record) return { ok: true, migrated: false };
  const normalized = contextMeter.normalizeObservedRecord(record);
  const target = await readContextObservedStorage(targetKey);
  await writeContextObservedStorage(sourceKey, null);
  if (target) return { ok: true, migrated: false };
  await writeContextObservedStorage(targetKey, normalized);
  return { ok: true, migrated: true };
}

async function getLocalChatContextEstimate(payload = {}) {
  const sessionId = String(payload.sessionId || '').trim();
  if (!sessionId) throw new Error('Session ID is required.');
  const anchorMessageId = String(payload.anchorMessageId || '').trim();

  const { localAppUrl } = await getSettings();
  await fetchJson(`${localAppUrl}/api/health`);
  const query = new URLSearchParams();
  if (anchorMessageId) query.set('anchorMessageId', anchorMessageId);
  if (payload.useCompactionPreferences) {
    const { preferences } = await getCompactionPreferences();
    for (const [key, value] of Object.entries(preferences)) query.set(key, value);
    if (payload.providerBudget != null) query.set('providerBudget', payload.providerBudget);
  }
  const url = `${localAppUrl}/api/sessions/${encodeURIComponent(sessionId)}/context-estimate`;
  const estimate = await fetchJson(query.size ? `${url}?${query}` : url);
  return { ok: true, estimate };
}

async function loadLocalChatExport(payload = {}) {
  const sessionId = String(payload.sessionId || '').trim();
  if (!sessionId) throw new Error('Session ID is required.');

  const { localAppUrl } = await getSettings();
  await fetchJson(`${localAppUrl}/api/health`);

  // Export retrieval is read-only, including for older callers that requested activation.
  const previous = await fetchJson(`${localAppUrl}/api/active-session`);
  const query = payload.handoff
    ? `?handoff=${encodeURIComponent(payload.handoff)}`
    : payload.preview
      ? '?preview=true'
      : '';
  const exportData = await fetchJson(`${localAppUrl}/api/sessions/${encodeURIComponent(sessionId)}/export${query}`);
  if (exportData.session?.id !== sessionId) throw new Error('The selected export changed. Try again.');
  return {
    ok: true,
    ...exportData,
    active: null,
    expectedSessionId: previous.sessionId,
    sessionId,
    sessionTitle: exportData.session.title || 'selected session'
  };
}

async function getFreshChatExport(sessionId, handoff) {
  if (typeof sessionId !== 'string' || !sessionId) throw new Error('Session ID is required.');
  const { localAppUrl } = await getSettings();
  return fetchJson(
    `${localAppUrl}/api/sessions/${encodeURIComponent(sessionId)}/export?handoff=${encodeURIComponent(handoff)}`
  );
}

async function requestHistory(payload, sender) {
  const url = new URL(sender.url);
  const provider = automationProviders?.providerInfoForLocation(url)?.key;
  if (
    sender.frameId !== 0 ||
    url.protocol !== 'https:' ||
    sender.origin !== url.origin ||
    !provider ||
    !['load', 'fresh', 'copy'].includes(payload.transfer)
  ) {
    throw new Error('Historical retrieval is unavailable on this page.');
  }
  const { localAppUrl } = await getSettings();
  const sessionId = encodeURIComponent(payload.sessionId);
  const result = await fetchJson(`${localAppUrl}/api/sessions/${sessionId}/history-retrieval`, {
    method: 'POST',
    body: JSON.stringify({
      ...payload,
      provider,
      browserScope: JSON.stringify([sender.tab?.id, sender.documentId, sender.url]).slice(0, 2048)
    })
  });
  return { ok: true, ...result, expectedSessionId: payload.activeSessionId };
}

async function openHistorySource(payload, sender) {
  const url = new URL(sender.url);
  if (
    sender.frameId !== 0 ||
    sender.origin !== url.origin ||
    !automationProviders?.providerInfoForLocation(url)?.key ||
    !/^chat_\d+_[a-f0-9]{8}$/u.test(payload.parentSessionId) ||
    !/^msg_\d+_[a-f0-9]{8}$/u.test(payload.messageId)
  ) {
    throw new Error('Original message is unavailable.');
  }
  const { localAppUrl } = await getSettings();
  const destination = new URL(localAppUrl);
  destination.hash = new URLSearchParams({ archive: payload.parentSessionId, message: payload.messageId }).toString();
  await chrome.tabs.create({ url: destination.href });
  return { ok: true };
}

const freshChat = globalThis.LocalChatFreshChatBackground?.createFreshChatBackground({
  registry: globalThis.LocalChatFreshChatHandoff?.createHandoffRegistry({
    isAllowedDestination: (url) => globalThis.LocalChatContentProviders.freshChatDestination(url) === url.href
  }),
  destinationFor: globalThis.LocalChatContentProviders?.freshChatDestination,
  tabs: typeof chrome !== 'undefined' ? chrome.tabs : null,
  getActive: async () => getActiveSession((await getSettings()).localAppUrl),
  getExport: getFreshChatExport,
  getHistory: requestHistory,
  async verifyHistoricalSource(sender, revision) {
    const result = await chrome.tabs.sendMessage(
      sender.tab.id,
      { type: 'FRESH_CHAT_VERIFY_HISTORICAL_SOURCE', revision },
      { documentId: sender.documentId }
    );
    if (!result?.ok) throw new Error(result?.error || 'The source provider conversation changed.');
  },
  activate: setActiveLocalChatSession
});

function handleRuntimeMessage(message, sender, sendResponse) {
  if (!message) return false;

  if (freshChat && message.type === 'FRESH_CHAT_SOURCE_ABORT') {
    sendResponse(freshChat.abortSource(message.payload, sender));
    return false;
  }

  if (
    freshChat &&
    [
      'FRESH_CHAT_PREPARE',
      'FRESH_CHAT_OPEN',
      'FRESH_CHAT_PROBE',
      'FRESH_CHAT_CLAIM',
      'FRESH_CHAT_VALIDATE',
      'FRESH_CHAT_READY',
      'FRESH_CHAT_ABORT'
    ].includes(message.type)
  ) {
    const operation =
      message.type === 'FRESH_CHAT_PREPARE'
        ? freshChat.prepare(message.payload || {}, sender)
        : message.type === 'FRESH_CHAT_OPEN'
          ? freshChat.open(message.payload || {}, sender)
          : freshChat.receive(message.type, sender);
    operation.then(sendResponse).catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'LOCAL_CHAT_AUTOMATION') {
    automationMessage(message.command, message.payload || {}, sender)
      .then(sendResponse)
      .catch(() => sendResponse({ ok: false, error: 'Automatic compaction is unavailable for this conversation.' }));
    return true;
  }

  if (message.type === 'PAIR_LOCAL_CHAT_APP') {
    pairLocalChatApp(message.payload || {})
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'CHECK_LOCAL_CHAT_APP') {
    checkLocalChatApp()
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message || 'Local chat app is not running.' }));
    return true;
  }

  if (message.type === 'SAVE_LOCAL_CHAT_MESSAGE') {
    saveMessage(message.payload || {})
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'CREATE_LOCAL_CHAT_SESSION') {
    createLocalChatSession(message.payload || {})
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'CREATE_LOCAL_CHAT_FOLDER') {
    createLocalChatFolder(message.payload || {})
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'UPDATE_LOCAL_CHAT_SESSION_FOLDER') {
    updateLocalChatSessionFolder(message.payload || {})
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'UPDATE_LOCAL_CHAT_SESSION_TITLE') {
    updateLocalChatSessionTitle(message.payload || {})
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'DELETE_LOCAL_CHAT_SESSION') {
    deleteLocalChatSession(message.payload || {})
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'UPDATE_LOCAL_CHAT_FOLDER_NAME') {
    updateLocalChatFolderName(message.payload || {})
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'DELETE_LOCAL_CHAT_FOLDER') {
    deleteLocalChatFolder(message.payload || {})
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'LIST_RECENT_LOCAL_CHATS') {
    listRecentLocalChats(message.payload || {})
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'SEARCH_LOCAL_CHATS') {
    searchLocalChats(message.payload || {})
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'LIST_LOCAL_SIDEBAR') {
    listLocalSidebarData(message.payload || {})
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'SET_ACTIVE_LOCAL_CHAT_SESSION') {
    setActiveLocalChatSession(message.payload || {})
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (
    ['PLAN_LOCAL_CHAT_COMPACTION', 'NEXT_LOCAL_CHAT_COMPACTION', 'UPSERT_LOCAL_CHAT_COMPACTION'].includes(message.type)
  ) {
    const operation =
      message.type === 'UPSERT_LOCAL_CHAT_COMPACTION'
        ? upsertLocalChatCompaction(message.payload || {})
        : planLocalChatCompaction(message.payload || {}, message.type === 'NEXT_LOCAL_CHAT_COMPACTION');
    operation.then(sendResponse).catch((error) =>
      sendResponse({
        ok: false,
        error: error.message,
        action: error.action,
        uncertain: !error.status || error.status >= 500
      })
    );
    return true;
  }

  if (
    message.type === 'GET_LOCAL_CHAT_COMPACTION_PREFERENCES' ||
    message.type === 'SET_LOCAL_CHAT_COMPACTION_PREFERENCES'
  ) {
    const operation =
      message.type === 'GET_LOCAL_CHAT_COMPACTION_PREFERENCES'
        ? getCompactionPreferences(sender)
        : setCompactionPreferences(message.payload || {}, sender);
    operation.then(sendResponse).catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'GET_LOCAL_CHAT_CONTEXT_SETTINGS') {
    getLocalChatContextSettings(message.payload || {}, sender)
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'SET_LOCAL_CHAT_CONTEXT_SETTINGS') {
    setLocalChatContextSettings(message.payload || {}, sender)
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'GET_LOCAL_CHAT_CONTEXT_OBSERVED_STATE') {
    getLocalChatContextObservedState(message.payload || {}, sender)
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'SET_LOCAL_CHAT_CONTEXT_OBSERVED_STATE') {
    setLocalChatContextObservedState(message.payload || {}, sender)
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'MIGRATE_LOCAL_CHAT_CONTEXT_OBSERVED_STATE') {
    migrateLocalChatContextObservedState(message.payload || {}, sender)
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'GET_LOCAL_CHAT_CONTEXT_ESTIMATE') {
    getLocalChatContextEstimate(message.payload || {})
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'LOCAL_CHAT_HISTORY' || message.type === 'LOCAL_CHAT_HISTORY_SOURCE') {
    const operation = message.type === 'LOCAL_CHAT_HISTORY' ? requestHistory : openHistorySource;
    operation(message.payload || {}, sender)
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'LOAD_LOCAL_CHAT_EXPORT') {
    loadLocalChatExport(message.payload || {})
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  return false;
}

if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage?.addListener) {
  initializeStorageSecurity().catch(() => {});
  chrome.runtime.onMessage.addListener(handleRuntimeMessage);
  if (freshChat) chrome.tabs.onRemoved.addListener(freshChat.close);
  chrome.tabs?.onUpdated?.addListener((tabId, change) => {
    if (change.status === 'loading') automation.handle('close', null, { tabId }).catch(() => {});
  });
  if (chrome.tabs?.onRemoved?.addListener) {
    chrome.tabs.onRemoved.addListener((tabId) => {
      contextSettingsSubscriberTabs.delete(tabId);
      automation.handle('close', null, { tabId }).catch(() => {});
    });
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    DEFAULT_LOCAL_APP_URL,
    DEFAULT_FETCH_TIMEOUT_MS,
    normalizeBaseUrl,
    normalizeApiUrl,
    preferenceStorage,
    initializeStorageSecurity,
    resetStorageSecurityForTests,
    getSettings,
    requestHeaders,
    fetchJson,
    fetchJsonResult,
    pairLocalChatApp,
    checkLocalChatApp,
    getActiveSession,
    saveMessage,
    createLocalChatSession,
    createLocalChatFolder,
    updateLocalChatSessionFolder,
    updateLocalChatSessionTitle,
    deleteLocalChatSession,
    updateLocalChatFolderName,
    deleteLocalChatFolder,
    listRecentLocalChats,
    searchLocalChats,
    listLocalSidebarData,
    setActiveLocalChatSession,
    upsertLocalChatCompaction,
    getLocalChatContextSettings,
    setLocalChatContextSettings,
    getLocalChatContextObservedState,
    setLocalChatContextObservedState,
    migrateLocalChatContextObservedState,
    getLocalChatContextEstimate,
    getCompactionPreferences,
    setCompactionPreferences,
    loadLocalChatExport,
    handleRuntimeMessage
  };
}
