(function expose(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.LocalChatContentAutomation = api;
})(globalThis, function automationContent() {
  'use strict';

  const preferences =
    typeof module !== 'undefined' && module.exports
      ? require('./compaction-preferences')
      : globalThis.LocalChatCompactionPreferences;
  const { AUTOMATIC_RESPONSE_FRAMING_TOKENS } = preferences;
  const COUNTDOWN_MS = 10000;
  const RENEW_MS = 4000;
  const encoder = new TextEncoder();

  async function digest(rows) {
    const bytes = await crypto.subtle.digest('SHA-256', encoder.encode(JSON.stringify(rows)));
    return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  function tokensFor(text) {
    return Math.ceil(encoder.encode(text).length / 4);
  }

  function createController(deps) {
    let view = {};
    let pending = null;
    let activationRevision = 0;
    let refreshRevision = 0;
    const disableRequests = new Map();

    function scope() {
      const identity = deps.identity();
      const target = deps.target();
      return target
        ? {
            identity: identity?.key || '',
            sessionId: target.sessionId,
            page: location.href,
            parent: deps.parentSessionId?.() || target.sessionId
          }
        : null;
    }

    function isSameScope(expected) {
      const current = scope();
      return Boolean(
        current &&
        current.page === expected.page &&
        current.identity === expected.identity &&
        current.sessionId === expected.sessionId
      );
    }

    function request(command, current, details = {}) {
      return deps.send({ type: 'LOCAL_CHAT_AUTOMATION', command, payload: { ...current, ...details } });
    }

    function setView(current, details) {
      if (!isSameScope(current)) return;
      const next = { ...details, scope: current };
      if (JSON.stringify(view) === JSON.stringify(next)) return;
      view = next;
      deps.render();
    }

    function status() {
      return view.scope && isSameScope(view.scope) ? view : {};
    }

    function scopeKey(current) {
      return JSON.stringify([current.identity, current.parent]);
    }

    async function settings(command = 'status', details = {}) {
      const current = scope();
      if (!current || !['conversation', 'temporary'].includes(deps.identity()?.kind)) return { ok: false };
      const revision = ++refreshRevision;
      const key = scopeKey(current);
      if (command === 'disable') {
        if (disableRequests.get(key) === 'pending') return { ok: false, error: 'Disable is already being saved.' };
        disableRequests.set(key, 'pending');
        activationRevision++;
        if (pending && scopeKey(pending.scope) === key) cancel();
      } else if (command === 'enable' && disableRequests.has(key)) {
        return { ok: false, error: 'Finish disabling automatic Compact before enabling it again.' };
      }
      if (command === 'enable') {
        const observed = readTurns();
        if (observed) {
          details = { ...details, baselineDigest: await digest(observed.normal) };
          if (!isSameScope(current)) return { ok: false };
        }
      }
      let result;
      try {
        result = await request(command, current, details);
      } catch (error) {
        if (command !== 'disable') throw error;
      }
      if (command === 'disable') {
        if (result?.ok) disableRequests.delete(key);
        else disableRequests.set(key, 'failed');
      }
      if (disableRequests.get(key) === 'failed') {
        const error = 'Automatic Compact stopped in this tab. Disable could not be saved across tabs. Retry Disable.';
        if (!pending && isSameScope(current)) setView(current, { ...status(), status: 'disable-failed' });
        if (command === 'disable') return { ok: false, error };
        if (result?.ok) return { ...result, status: 'disable-failed' };
      }
      if (revision === refreshRevision && result?.ok && !pending) setView(current, result);
      return result;
    }

    function capture() {
      const current = scope();
      if (!current || deps.attachments?.()) return null;
      return {
        ...current,
        startedAt: Date.now(),
        emptyNew:
          ['new', 'temporary-new'].includes(deps.identity()?.kind) &&
          deps.turns().length === 0 &&
          !deps.protectedDraft()
      };
    }

    function readTurns() {
      const normal = [];
      let tokens = 0;
      let protocolTokens = 0;
      const protocolTurns = deps.protocolTurns?.();
      for (const container of deps.turns()) {
        const role = deps.role(container);
        const text = deps.text(container, role);
        if (
          !['me', 'bot'].includes(role) ||
          !text ||
          container.querySelector?.('img, video, audio, [data-attachment], [data-file-id]')
        )
          return null;
        const estimated = tokensFor(`${role === 'me' ? 'User' : 'Assistant'}:\n${text}\n`);
        tokens += estimated;
        if (protocolTurns?.has(container) || deps.protocol(container, role, text)) protocolTokens += estimated;
        else normal.push([role, text]);
      }
      if (normal.some(([role], index) => role !== (index % 2 === 0 ? 'me' : 'bot'))) return null;
      return { normal, tokens, protocolTokens };
    }

    function checkLocal(run, prompt, verifyTurns = true) {
      if (
        run.cancelled ||
        run.revision !== activationRevision ||
        !isSameScope(run.scope) ||
        !deps.visible() ||
        !deps.autosaveEnabled() ||
        deps.protectedDraft() ||
        deps.conflict() ||
        deps.saveInProgress() ||
        deps.generating() ||
        !deps.exchangeCurrent(run.exchange)
      ) {
        throw new Error('Automatic compaction paused because the conversation or composer changed.');
      }
      let composer;
      try {
        composer = deps.checkComposer(prompt);
      } catch (error) {
        if (pending === run && run.countdown) cancel();
        throw error;
      }
      if (prompt && composer !== run.composer) throw new Error('The provider composer was replaced.');
      if (!verifyTurns) return;
      const turns = readTurns();
      if (!turns || JSON.stringify(turns.normal) !== run.normal || turns.protocolTokens < run.protocolTokens) {
        throw new Error('Automatic compaction paused because observed turns changed.');
      }
      run.protocolTokens = turns.protocolTokens;
      return turns.tokens;
    }

    async function finish(run, outcome) {
      clearInterval(run.heartbeat);
      if (pending === run) pending = null;
      let result;
      try {
        result = await request('finish', run.scope, {
          ...run.lease,
          outcome,
          dispatched: Boolean(run.clicked),
          pauseReason: run.pauseReason
        });
      } catch {}
      if (!pending)
        setView(
          run.scope,
          result?.ok
            ? { ...run.lease, ...result, runId: undefined }
            : { ...run.lease, status: 'paused', pausedAutomatic: true, pauseReason: run.pauseReason }
        );
      void settings().catch(() => {});
    }

    async function saved(exchange) {
      const current = scope();
      if (
        pending ||
        !current ||
        !['conversation', 'temporary'].includes(deps.identity()?.kind) ||
        current.sessionId !== exchange.scope.sessionId ||
        (exchange.scope.identity !== current.identity && !exchange.scope.emptyNew) ||
        !deps.exchangeCurrent(exchange)
      )
        return;
      const observed = readTurns();
      if (
        !observed ||
        observed.normal.length < 2 ||
        observed.normal.length % 2 ||
        observed.normal.at(-2)[1] !== exchange.prompt ||
        observed.normal.at(-1)[1] !== exchange.answer
      )
        return;
      const revision = activationRevision;
      const normal = JSON.stringify(observed.normal);
      const run = { scope: current, revision, normal, exchange, protocolTokens: observed.protocolTokens, batch: 0 };
      const [prefix, hash] = await Promise.all([digest(observed.normal.slice(0, -2)), digest(observed.normal)]);
      if (!isSameScope(current) || !deps.exchangeCurrent(exchange) || pending) return;
      let eligible = false;
      try {
        checkLocal(run);
        eligible = !disableRequests.has(scopeKey(current)) && !deps.workflow().isRunning();
      } catch {}
      const lease = await request('observe', current, {
        eligible,
        sample: {
          count: observed.normal.length,
          tokens: observed.tokens,
          prefix,
          digest: hash,
          fresh: exchange.scope.emptyNew && observed.protocolTokens === 0,
          protocolTokens: observed.protocolTokens,
          exchangeId: exchange.messageId,
          startedAt: exchange.scope.startedAt
        }
      });
      if (!lease?.runId) return;
      run.lease = lease;
      if (pending || run.revision !== activationRevision || disableRequests.has(scopeKey(current)))
        return finish(run, 'cancelled');
      pending = run;
      run.heartbeat = setInterval(() => {
        if (!pending || pending !== run || run.renewing) return;
        run.renewing = true;
        void request('renew', current, { ...lease, config: lease.currentConfig, automatic: true })
          .then((result) => {
            if (!result?.ok && pending === run) cancel(false);
          })
          .catch(() => {
            if (pending === run) cancel(false);
          })
          .finally(() => {
            run.renewing = false;
          });
      }, RENEW_MS);

      function checkCapacity(plan, prompt) {
        const used = Math.max(checkLocal(run, prompt), run.usedFloor ?? 0);
        const estimate = Math.max(plan.estimates?.promptTokens ?? NaN, prompt ? tokensFor(prompt) : 0);
        const capacity = plan.automaticCapacity;
        const requestTokens = estimate + plan.summaryTargetTokens + AUTOMATIC_RESPONSE_FRAMING_TOKENS;
        const futureTokens = run.batch ? 0 : capacity?.followUpTokens;
        const bound = run.batch ? capacity?.followUpTokens : capacity?.totalTokens - futureTokens;
        if (
          !Number.isSafeInteger(requestTokens) ||
          requestTokens <= 0 ||
          !Number.isSafeInteger(lease.budget) ||
          !Number.isSafeInteger(bound) ||
          !Number.isSafeInteger(futureTokens) ||
          futureTokens < 0 ||
          requestTokens > bound ||
          used + requestTokens + futureTokens > lease.budget
        ) {
          throw Object.assign(
            new Error('The provider window has insufficient estimated room for the full compaction run.'),
            {
              code: 'automatic_capacity'
            }
          );
        }
        return used + requestTokens;
      }

      let outcome = 'paused';
      try {
        checkLocal(run);
        const result = await deps.workflow().startCompaction({
          preferences: lease.preferences,
          automatic: {
            budget: lease.budget,
            observedTokens: observed.tokens,
            parent: lease.parent,
            trackUndo(undo) {
              run.undo = undo;
            },
            async countdown({ start, end, estimate, settings: preferences, plan }) {
              checkCapacity(plan);
              run.countdown = true;
              const deadline = Date.now() + COUNTDOWN_MS;
              while (Date.now() < deadline) {
                checkLocal(run, undefined, false);
                setView(current, {
                  ...lease,
                  status: 'countdown',
                  seconds: Math.ceil((deadline - Date.now()) / 1000),
                  start,
                  end,
                  estimate,
                  used: observed.tokens,
                  preset: preferences.preset
                });
                await deps.sleep(Math.min(250, deadline - Date.now()));
              }
              checkLocal(run);
              run.countdown = false;
              setView(current, { ...lease, status: 'running' });
            },
            check(prompt) {
              return checkLocal(run, prompt);
            },
            checkCapacity,
            async authorize(command, { plan, prompt }) {
              if (command === 'dispatch') checkCapacity(plan, prompt);
              else checkLocal(run);
              const result = await request(command, current, {
                ...lease,
                config: lease.currentConfig,
                automatic: true,
                batch: run.batch + 1,
                planId: plan.planId,
                requestId: plan.requestId,
                exchangeMessageId: run.exchange.messageId,
                promptMessageId: run.exchange.promptMessageId
              });
              if (!result?.ok || (command === 'dispatch' && !Number.isFinite(result.deadline))) {
                throw new Error('Automatic compaction could not revalidate the plan or lease.');
              }
              if (command === 'dispatch') {
                run.nextUsedFloor = checkCapacity(plan, prompt);
                run.batch++;
              } else checkLocal(run);
              return result.deadline;
            },
            markDispatched() {
              run.clicked = true;
              run.usedFloor = run.nextUsedFloor;
              setView(current, { ...lease, status: 'running', dispatched: true });
            },
            captureComposer() {
              run.composer = deps.checkComposer();
            }
          }
        });
        if (result?.ok && !result.noop) outcome = 'complete';
        else if (result?.cancelled && run.userCancelled) outcome = 'cancelled';
      } catch (error) {
        if (error.code === 'automatic_capacity') run.pauseReason = error.code;
        throw error;
      } finally {
        await finish(run, outcome);
      }
    }

    function noteInput() {
      activationRevision++;
      if (pending) cancel(true);
    }

    function cancel(userCancelled = true) {
      if (!pending) return;
      if (pending.cancelled) return;
      pending.userCancelled = userCancelled;
      pending.cancelled = true;
      pending.undo?.();
      deps.workflow().cancelCompaction();
    }

    function disabled(keys) {
      if (pending && (Array.isArray(keys) ? keys : [keys]).includes(pending.lease.key)) cancel();
      void settings().catch(() => {});
    }

    async function manualLease(sessionId) {
      const current = scope();
      if (!current || current.sessionId !== sessionId) throw new Error('The compaction session changed.');
      const lease = await request('manual', current);
      if (!lease?.ok || !lease.runId) throw new Error('Another compaction is active. Retry when it finishes.');
      let busy = false;
      const timer = setInterval(() => {
        if (busy) return;
        busy = true;
        void request('renew', current, lease)
          .catch(() => {})
          .finally(() => {
            busy = false;
          });
      }, RENEW_MS);
      let batch = 0;
      return {
        async authorize() {
          const result = await request('dispatch', current, { ...lease, batch: ++batch });
          if (!result?.ok || !Number.isFinite(result.deadline))
            throw new Error('The compaction lease expired. Start a new manual run.');
          return result.deadline;
        },
        async finish(outcome) {
          clearInterval(timer);
          await request('finish', current, { ...lease, outcome });
        }
      };
    }

    return {
      capture,
      saved,
      settings,
      status,
      cancel,
      disabled,
      noteInput,
      manualLease,
      hasInsertedPrompt: () => Boolean(pending?.undo)
    };
  }

  return { createController, COUNTDOWN_MS, tokensFor };
});
