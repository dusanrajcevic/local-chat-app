(function exposeFreshChatHandoff(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.LocalChatFreshChatHandoff = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createFreshChatHandoffApi() {
  'use strict';

  // Worker-local metadata only. Restarting the worker intentionally invalidates transfers.
  function createHandoffRegistry({ now = Date.now, ttlMs = 60_000, isAllowedDestination = (url) => !url.search } = {}) {
    const pending = new Map();

    function prune() {
      for (const [tabId, entry] of pending) {
        if (entry.expiresAt <= now()) pending.delete(tabId);
      }
    }

    function bind({ tabId, origin, destination, sessionId, revision }) {
      prune();
      const url = new URL(destination);
      if (
        !Number.isInteger(tabId) ||
        url.protocol !== 'https:' ||
        url.origin !== origin ||
        url.username ||
        url.password ||
        !isAllowedDestination(url) ||
        url.hash ||
        typeof sessionId !== 'string' ||
        !sessionId ||
        typeof revision !== 'string' ||
        !revision ||
        pending.has(tabId)
      ) {
        throw new Error('Invalid fresh-chat handoff.');
      }
      pending.set(tabId, { origin, destination: url.href, sessionId, revision, expiresAt: now() + ttlMs });
    }

    function peek(sender) {
      prune();
      const tabId = sender?.tab?.id;
      const entry = pending.get(tabId);
      if (!entry || sender.frameId !== 0 || sender.url !== entry.destination || sender.origin !== entry.origin) {
        return null;
      }
      return { sessionId: entry.sessionId, revision: entry.revision };
    }

    function claim(sender) {
      const entry = peek(sender);
      if (!entry) return null;
      const tabId = sender.tab.id;
      // Consume before any asynchronous export retrieval to prevent concurrent replay.
      pending.delete(tabId);
      return { sessionId: entry.sessionId, revision: entry.revision };
    }

    function discard(tabId) {
      pending.delete(tabId);
    }

    return { bind, peek, claim, discard, prune };
  }

  // Never silently strip a modified context. The caller must resolve edited text explicitly.
  function splitRestoredContext(text, context) {
    if (typeof text !== 'string' || typeof context !== 'string' || !context) {
      throw new TypeError('Expected submitted text and restored context.');
    }
    if (text === context) return { status: 'context-only', text: '' };
    if (text.startsWith(`${context}\n`)) {
      const suffix = text.slice(context.length).trim();
      return { status: suffix ? 'appended' : 'context-only', text: suffix };
    }
    return { status: 'edited', text: null };
  }

  return { createHandoffRegistry, splitRestoredContext };
});
