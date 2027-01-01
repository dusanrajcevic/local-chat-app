(function exposeFreshChatBackground(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.LocalChatFreshChatBackground = api;
})(globalThis, function createFreshChatBackgroundApi() {
  'use strict';

  function createFreshChatBackground({
    registry,
    destinationFor,
    tabs,
    getActive,
    getExport,
    getHistory,
    verifyHistoricalSource,
    activate,
    timeout = 30_000
  }) {
    const transfers = new Map();
    const preparations = new Map();

    function finish(tabId, error) {
      registry.discard(tabId);
      const transfer = transfers.get(tabId);
      if (!transfer) return;
      transfers.delete(tabId);
      clearTimeout(transfer.timer);
      transfer.resolve(error ? { ok: false, error } : { ok: true });
    }

    function sourceDestination(sender) {
      const destination = destinationFor({ href: sender?.url });
      if (
        !destination ||
        sender.frameId !== 0 ||
        !Number.isInteger(sender.tab?.id) ||
        sender.origin !== new URL(destination).origin
      ) {
        throw new Error('This provider page does not support opening a fresh chat.');
      }
      return destination;
    }

    async function checkActive(expected) {
      if ((await getActive()).sessionId !== expected) {
        throw new Error('The active local session changed. Select the intended chat and prepare it again.');
      }
    }

    async function prepare(payload, sender) {
      sourceDestination(sender);
      await checkActive(payload.expectedSessionId);
      preparations.delete(sender.tab.id);
      const historical = payload.historical;
      if (
        historical &&
        (historical.sessionId !== payload.sessionId ||
          historical.activeSessionId !== payload.expectedSessionId ||
          historical.transfer !== 'fresh')
      )
        throw new Error('The historical continuation scope changed.');
      const result = historical
        ? await getHistory({ ...historical, action: 'validate' }, sender)
        : await getExport(payload.sessionId, 'prepare');
      await checkActive(payload.expectedSessionId);
      if (historical || result.context?.pinnedContextCount) {
        if (!historical && !result.sourceSessionIds?.includes(payload.expectedSessionId)) {
          throw new Error('Select the original or compacted conversation before transferring its pins.');
        }
        preparations.set(sender.tab.id, {
          url: sender.url,
          documentId: sender.documentId,
          sessionId: payload.sessionId,
          expectedSessionId: payload.expectedSessionId,
          revision: result.revision,
          expires: Date.now() + timeout,
          historical
        });
      }
      const { revision, text, context } = result;
      return { ok: true, revision, ...(context ? { text, context } : {}) };
    }

    async function open(payload, sender) {
      const destination = sourceDestination(sender);
      const { sessionId, revision, expectedSessionId } = payload;
      if (!/^[a-f0-9]{64}$/.test(revision || '')) throw new Error('Prepare the continuation before opening it.');
      await checkActive(expectedSessionId);
      const prepared = preparations.get(sender.tab.id);
      preparations.delete(sender.tab.id);
      if (
        prepared &&
        (prepared.url !== sender.url ||
          prepared.documentId !== sender.documentId ||
          prepared.sessionId !== sessionId ||
          prepared.expectedSessionId !== expectedSessionId ||
          prepared.revision !== revision ||
          prepared.expires < Date.now())
      )
        throw new Error('The prepared continuation changed or expired. Review it again.');
      if (prepared) {
        if (prepared.historical) {
          await verifyHistoricalSource(sender, revision);
          await getHistory({ ...prepared.historical, action: 'validate' }, sender);
        } else {
          await getExport(sessionId, revision);
        }
        await checkActive(expectedSessionId);
      }
      const { id: tabId } = await tabs.create({ url: 'about:blank', active: true, windowId: sender.tab.windowId });
      registry.bind({ tabId, origin: sender.origin, destination, sessionId, revision });
      const outcome = new Promise((resolve) => {
        const timer = setTimeout(() => finish(tabId, 'The fresh chat did not become ready in time.'), timeout);
        transfers.set(tabId, {
          resolve,
          timer,
          destination,
          expectedSessionId,
          sourceTabId: sender.tab.id,
          reviewedPins: Boolean(prepared),
          historical: prepared?.historical,
          sourceSender: prepared?.historical ? sender : undefined,
          sourceDocumentId: sender.documentId,
          revision
        });
      });
      try {
        await tabs.update(tabId, { url: destination });
      } catch {
        finish(tabId, 'Could not open a fresh provider chat.');
      }
      return outcome;
    }

    async function validateHistoricalTransfer(transfer) {
      await verifyHistoricalSource(transfer.sourceSender, transfer.revision);
      return getHistory({ ...transfer.historical, action: 'validate' }, transfer.sourceSender);
    }

    async function receive(type, sender) {
      const tabId = sender.tab?.id;
      const transfer = transfers.get(tabId);
      if (
        !transfer ||
        sender.frameId !== 0 ||
        sender.url !== transfer.destination ||
        sender.origin !== new URL(transfer.destination).origin
      )
        return { ok: false };

      if (type === 'FRESH_CHAT_PROBE') {
        if (!sender.documentId || !registry.peek(sender)) return { ok: false };
        transfer.documentId ??= sender.documentId;
        return { ok: transfer.documentId === sender.documentId };
      }
      if (!transfer.documentId || sender.documentId !== transfer.documentId) return { ok: false };
      if (type === 'FRESH_CHAT_ABORT') {
        finish(tabId, 'The destination composer was unavailable or changed. Check the fresh tab before sending.');
        return { ok: true };
      }

      try {
        if (type === 'FRESH_CHAT_CLAIM') {
          const claim = registry.claim(sender);
          if (!claim) return { ok: false };
          transfer.claim = claim;
          await checkActive(transfer.expectedSessionId);
          const result = transfer.historical
            ? await validateHistoricalTransfer(transfer)
            : await getExport(claim.sessionId, claim.revision);
          if (result.context?.pinnedContextCount && !transfer.reviewedPins) {
            throw new Error('Preview the pinned continuation before transferring it.');
          }
          await checkActive(transfer.expectedSessionId);
          if (transfers.get(tabId) !== transfer) return { ok: false };
          return { ok: true, ...result };
        }
        if (!transfer.claim) return { ok: false };
        const { sessionId, revision } = transfer.claim;
        await checkActive(transfer.expectedSessionId);
        const result = transfer.historical
          ? await validateHistoricalTransfer(transfer)
          : await getExport(sessionId, 'prepare');
        if (result.revision !== revision) throw new Error('The continuation changed. Prepare it again.');
        await checkActive(transfer.expectedSessionId);
        if (transfers.get(tabId) !== transfer) return { ok: false };
        if (type === 'FRESH_CHAT_VALIDATE') return { ok: true };
        if (type === 'FRESH_CHAT_READY') {
          if (sessionId !== transfer.expectedSessionId)
            await activate({ sessionId, expectedSessionId: transfer.expectedSessionId });
          finish(tabId);
          return { ok: true };
        }
        return { ok: false };
      } catch (error) {
        finish(tabId, error.message);
        return { ok: false };
      }
    }

    function abortSource(payload, sender) {
      for (const [tabId, transfer] of transfers) {
        if (
          transfer.historical &&
          transfer.sourceTabId === sender.tab?.id &&
          transfer.sourceDocumentId === sender.documentId &&
          sender.frameId === 0 &&
          transfer.revision === payload?.revision
        )
          finish(tabId, 'The source provider conversation changed.');
      }
      return { ok: true };
    }

    function close(tabId) {
      preparations.delete(tabId);
      finish(tabId, 'The fresh chat was closed.');
      for (const [destinationTabId, transfer] of transfers) {
        if (transfer.sourceTabId === tabId) finish(destinationTabId, 'The source chat was closed.');
      }
    }

    return { prepare, open, receive, close, abortSource };
  }

  return { createFreshChatBackground };
});
