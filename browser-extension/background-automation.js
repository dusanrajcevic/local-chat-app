(function expose(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.LocalChatBackgroundAutomation = api;
})(globalThis, function automationCoordinator() {
  'use strict';

  const LEASE_MS = 20000;
  const PERMIT_MS = 2000;

  function validSample(sample) {
    return (
      Number.isSafeInteger(sample?.count) &&
      sample.count >= 2 &&
      sample.count % 2 === 0 &&
      Number.isSafeInteger(sample.tokens) &&
      sample.tokens > 0 &&
      typeof sample.prefix === 'string' &&
      typeof sample.digest === 'string' &&
      typeof sample.exchangeId === 'string' &&
      sample.exchangeId.length > 0 &&
      Number.isSafeInteger(sample.startedAt) &&
      sample.startedAt > 0 &&
      Number.isSafeInteger(sample.protocolTokens) &&
      sample.protocolTokens >= 0 &&
      typeof sample.config === 'string' &&
      Number.isFinite(sample.limit) &&
      sample.limit > 0
    );
  }

  function consentConfig(record) {
    const consent = record?.consent;
    return consent?.version === 1 &&
      consent.enabled === true &&
      Number.isSafeInteger(consent.at) &&
      consent.at > 0 &&
      typeof consent.config === 'string' &&
      consent.config
      ? consent.config
      : null;
  }

  function createCoordinator({ read, write, now = Date.now, newId = () => crypto.randomUUID() }) {
    let queue = Promise.resolve();

    function handle(command, scope, owner, input = {}) {
      const operation = queue.then(async () => {
        const stored = await read();
        const data =
          stored?.version === 1 &&
          stored.records &&
          !Array.isArray(stored.records) &&
          typeof stored.records === 'object'
            ? stored
            : { version: 1, records: {}, lease: null };
        if (data.lease && (!Number.isFinite(data.lease.expiresAt) || typeof data.lease.id !== 'string')) {
          throw new Error('Compaction coordination metadata is invalid.');
        }
        let changed = false;
        function expire(status) {
          const lease = data.lease;
          if (!lease) return;
          const record = data.records[lease.key];
          if (lease.automatic || (status === 'paused' && lease.batch)) {
            data.records[lease.key] = {
              ...(record && typeof record === 'object' ? record : {}),
              status,
              pausedAutomatic: Boolean(lease.automatic),
              dispatched: Boolean(lease.batch),
              conversation: lease.conversation
            };
          }
          data.lease = null;
          changed = true;
        }
        if (data.lease && data.lease.expiresAt <= now()) expire('paused');
        if (command === 'close') {
          if (data.lease?.tabId === owner.tabId) expire('paused');
          if (changed) await write(data);
          return { ok: true };
        }
        const entry = Object.hasOwn(data.records, scope.key) ? data.records[scope.key] : null;
        const record = entry && typeof entry === 'object' && !Array.isArray(entry) ? entry : {};
        const enabled = consentConfig(record) !== null;
        const lease = data.lease;
        const owns =
          lease &&
          lease.id === input.runId &&
          lease.key === scope.key &&
          lease.sessionId === scope.sessionId &&
          lease.tabId === owner.tabId &&
          lease.documentId === owner.documentId;
        let result = { ok: true };
        function update(fields) {
          data.records[scope.key] = Object.assign(record, fields);
          changed = true;
        }
        function acquire(automatic) {
          const id = newId();
          data.lease = {
            id,
            key: scope.key,
            conversation: scope.conversation,
            sessionId: scope.sessionId,
            ...owner,
            automatic,
            expiresAt: now() + LEASE_MS,
            batch: 0
          };
          changed = true;
          result.runId = id;
        }

        switch (command) {
          case 'enable':
            if (typeof input.config !== 'string' || !input.config || (lease && lease.key === scope.key)) {
              result.ok = false;
              break;
            }
            update({
              consent: { version: 1, enabled: true, config: input.config, at: now() },
              status: record.status === 'paused' ? 'paused' : 'waiting',
              armed:
                validSample(record.sample) &&
                record.sample.digest === input.baselineDigest &&
                record.sample.config === input.config &&
                record.sample.tokens < record.sample.limit
            });
            break;
          case 'disable':
            update({ consent: null });
            if (lease?.automatic && lease.key === scope.key) {
              lease.revoked = true;
              update({ status: lease.batch ? 'paused' : 'cancelled', dispatched: Boolean(lease.batch) });
            }
            break;
          case 'recover':
            if (!enabled || record.status !== 'paused' || lease) result.ok = false;
            else update({ status: 'waiting', dispatched: false });
            break;
          case 'manual':
            if (lease) result.ok = false;
            else acquire(false);
            break;
          case 'observe': {
            const sample = input.sample;
            const previous = record.sample;
            if (!validSample(sample)) break;
            if (previous?.digest === sample.digest && previous.count === sample.count) break;
            const continued =
              validSample(previous) &&
              sample.count === previous.count + 2 &&
              sample.prefix === previous.digest &&
              sample.exchangeId !== previous.exchangeId &&
              sample.protocolTokens >= previous.protocolTokens &&
              sample.tokens > previous.tokens;
            if (!continued && (!sample.fresh || sample.count !== 2 || previous)) break;
            const armed = record.armed === true;
            update({ sample, conversation: scope.conversation, armed: sample.tokens < sample.limit });
            if (
              continued &&
              armed &&
              enabled &&
              record.status !== 'paused' &&
              !lease &&
              input.eligible !== false &&
              sample.config === record.consent.config &&
              sample.startedAt > record.consent.at &&
              sample.startedAt <= now() &&
              previous.config === sample.config &&
              !Object.values(data.records).some(
                (item) => item?.status === 'paused' && item.dispatched && item.conversation === scope.conversation
              ) &&
              previous.tokens < sample.limit &&
              sample.tokens >= sample.limit
            ) {
              acquire(true);
              update({ status: 'running', dispatched: false });
            }
            break;
          }
          case 'commit':
          case 'renew':
          case 'dispatch':
            if (
              !owns ||
              lease.revoked ||
              Boolean(lease.automatic) !== (input.automatic === true) ||
              (lease.automatic && (!enabled || record.status !== 'running')) ||
              (command === 'commit' && (!lease.automatic || !lease.batch)) ||
              (command === 'dispatch' && (!Number.isSafeInteger(input.batch) || input.batch !== lease.batch + 1))
            ) {
              result.ok = false;
              break;
            }
            if (input.validate && (!(await input.validate()) || lease.expiresAt <= now())) {
              result.ok = false;
              break;
            }
            lease.expiresAt = now() + LEASE_MS;
            if (command === 'dispatch') {
              lease.batch = input.batch;
              if (lease.automatic) update({ dispatched: true });
              result.deadline = now() + PERMIT_MS;
            }
            changed = true;
            break;
          case 'finish':
            if (!owns) result.ok = false;
            else
              expire(
                input.outcome === 'complete'
                  ? 'complete'
                  : input.outcome === 'cancelled' && !lease.batch
                    ? 'cancelled'
                    : 'paused'
              );
            break;
          case 'status':
            break;
          default:
            result.ok = false;
        }
        if (changed) await write(data);
        const updated = data.records[scope.key];
        return {
          ...result,
          enabled: consentConfig(updated) !== null,
          config: consentConfig(updated),
          status: updated?.status || 'off',
          dispatched: Boolean(updated?.dispatched),
          pausedAutomatic: Boolean(updated?.pausedAutomatic)
        };
      });
      queue = operation.catch(() => {});
      return operation;
    }
    return { handle };
  }

  return { createCoordinator, LEASE_MS };
});
