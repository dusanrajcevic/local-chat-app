(function exposeLocalChatContentCompactionWorkflow(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.LocalChatContentCompactionWorkflow = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createLocalChatContentCompactionWorkflow() {
  'use strict';

  const preferences =
    typeof module !== 'undefined' && module.exports
      ? require('./compaction-preferences')
      : globalThis.LocalChatCompactionPreferences;

  const RUNNING_PHASES = new Set([
    'loading-source',
    'countdown',
    'sending-request',
    'waiting-response',
    'validating',
    'cancelling',
    'persisting',
    'activating'
  ]);

  const CANCELLABLE_PHASES = new Set([
    'loading-source',
    'countdown',
    'sending-request',
    'waiting-response',
    'validating'
  ]);

  const DEFAULTS = Object.freeze({
    sendButtonTimeoutMs: 5000,
    // Inactivity timeout: reset whenever the provider is visibly generating or
    // the assistant response text changes. Long conversations can legitimately
    // take several minutes, so active generation must not hit a fixed 2-minute wall.
    responseTimeoutMs: 2 * 60 * 1000,
    // Absolute safety cap so a broken provider UI cannot leave Compact running forever.
    responseHardTimeoutMs: 15 * 60 * 1000,
    responsePollMs: 250,
    responseStableMs: 1200
  });

  function createNoopDependency(name) {
    return function missingDependency() {
      throw new Error(`LocalChatContentCompactionWorkflow dependency is missing: ${name}`);
    };
  }

  function createCompactionWorkflow(deps = {}, options = {}) {
    const config = { ...DEFAULTS, ...options };
    const protocol = deps.protocol || createNoopDependency('protocol')();
    const providerInfo = deps.providerInfo || (() => ({ name: 'AI Chat', key: 'provider' }));
    const currentLocalChatTarget = deps.currentLocalChatTarget || (() => null);
    const currentPageIdentity = deps.currentPageIdentity || (() => String(globalThis.location?.href || ''));
    const currentDocument = deps.currentDocument || (() => globalThis.document);
    const loadPreferences = deps.loadPreferences;
    const getProviderBudget = deps.getProviderBudget || (() => null);
    const confirmRun = deps.confirmRun || ((message) => globalThis.confirm(message));
    const insertPrompt = deps.insertPrompt || createNoopDependency('insertPrompt');
    const checkComposer = deps.checkComposer || createNoopDependency('checkComposer');
    const findComposerContainer = deps.findComposerContainer || (() => null);
    const findSendButtonNear = deps.findSendButtonNear || (() => null);
    const isDisabledControl = deps.isDisabledControl || (() => false);
    const visibleMessageContainers = deps.visibleMessageContainers || (() => []);
    const messageContainers = deps.messageContainers || visibleMessageContainers;
    const inferSender = deps.inferSender || (() => 'bot');
    const extractMessageTextFallback = deps.extractMessageTextFallback || (() => '');
    const cleanExtractedMessageText = deps.cleanExtractedMessageText || ((value) => String(value || '').trim());
    const shouldSkipExtractedMessageText =
      deps.shouldSkipExtractedMessageText || ((value) => !String(value || '').trim());
    const hasStreamingMarker = deps.hasStreamingMarker || (() => false);
    const hasVisibleGenerationStopControl = deps.hasVisibleGenerationStopControl || (() => false);
    const hasMessageCompletionCopyControl = deps.hasMessageCompletionCopyControl || (() => false);
    const sendRuntimeMessage = deps.sendRuntimeMessage || createNoopDependency('sendRuntimeMessage');
    const setActiveSession = deps.setActiveSession || (() => {});
    const refreshSidebar = deps.refreshSidebar || (() => {});
    const showToast = deps.showToast || (() => {});
    const sleep = deps.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    const onStateChange = deps.onStateChange || (() => {});

    let state = { phase: 'idle', requestId: '', sessionId: '', error: '' };
    let activePromise = null;
    let activeRun = null;

    function setState(phase, details = {}) {
      state = {
        phase,
        requestId: details.requestId ?? state.requestId ?? '',
        sessionId: details.sessionId ?? state.sessionId ?? '',
        error: details.error || '',
        ...(details.progress ? { progress: details.progress } : {}),
        ...(details.detail ? { detail: details.detail } : {})
      };
      onStateChange({ ...state });
      return state;
    }

    function getState() {
      return {
        ...state,
        running: RUNNING_PHASES.has(state.phase),
        cancellable: CANCELLABLE_PHASES.has(state.phase)
      };
    }

    function isRunning() {
      return Boolean(activePromise) || RUNNING_PHASES.has(state.phase);
    }

    function cancellationError() {
      const error = new Error('Compaction was cancelled.');
      error.name = 'CompactionCancelledError';
      return error;
    }

    function assertNotCancelled(run) {
      if (run?.cancelled) throw cancellationError();
    }

    function isCancellationError(error) {
      return error?.name === 'CompactionCancelledError';
    }

    function markProtocolTurn(container, kind) {
      if (!container?.setAttribute) return false;
      container.removeAttribute?.('data-local-chat-compaction-pending-response');
      container.setAttribute('data-local-chat-compaction-turn', kind || 'protocol');
      container.classList?.add?.('local-chat-compaction-protocol-turn');
      return true;
    }

    function markPendingResponseTurn(container) {
      if (!container?.setAttribute) return false;
      // Keep the provider response visible while generation is in progress, but
      // exclude this internal handoff turn from normal autosave/Save local logic.
      if (!container.hasAttribute?.('data-local-chat-compaction-pending-response'))
        container.setAttribute('data-local-chat-compaction-pending-response', 'true');
      return true;
    }

    function restoreProtocolTurns(turns) {
      for (const [container, kind] of turns) {
        if (container.hasAttribute('data-local-chat-compaction-turn')) continue;
        if (kind === 'response' && isRunning()) markPendingResponseTurn(container);
        else markProtocolTurn(container, kind);
      }
    }

    function matchingRequestIndex(containers, requestId) {
      for (let index = containers.length - 1; index >= 0; index -= 1) {
        const container = containers[index];
        if (inferSender(container) !== 'me') continue;
        const text = String(extractMessageTextFallback(container, 'me') || '').trim();
        // Only the request header identifies a send. Quoted messages may contain old IDs.
        const header = text.split(protocol.PREVIOUS_MEMORY_START_V2, 1)[0];
        return header.startsWith(protocol.REQUEST_START_V2) &&
          header.match(/"requestId"\s*:\s*"([^"]+)"/)?.[1] === requestId
          ? index
          : -1;
      }
      return -1;
    }

    function assistantResponseText(container) {
      const raw = String(extractMessageTextFallback(container, 'bot') || '');
      const cleaned = String(cleanExtractedMessageText(raw, 'bot') || '').trim();
      if (shouldSkipExtractedMessageText(cleaned, 'bot', 'compaction-response')) return '';
      return cleaned;
    }

    function responseCandidate(expected) {
      const containers = messageContainers();
      const requestIndex = matchingRequestIndex(containers, expected.requestId);
      if (requestIndex < 0) return null;
      const request = containers[requestIndex];
      if (expected.before.has(request)) return null;
      if (!request.hasAttribute?.('data-local-chat-compaction-turn')) markProtocolTurn(request, 'request');
      // Copy can appear between segments. Only the newest turn can finish this batch.
      const container = containers.at(-1);
      if (container === request || expected.before.has(container) || inferSender(container) !== 'bot') return null;
      return { container, text: assistantResponseText(container) };
    }

    function hasGeneratingAssistant() {
      if (hasVisibleGenerationStopControl()) return true;
      const latest = messageContainers().at(-1);
      if (latest && inferSender(latest) === 'bot') {
        if (hasStreamingMarker(latest)) return true;
        if (deps.isTransientAssistantStatusText?.(extractMessageTextFallback(latest, 'bot'))) return true;
      }
      return visibleMessageContainers().some(
        (container) => inferSender(container) === 'bot' && Boolean(hasStreamingMarker(container))
      );
    }

    async function waitForSendButton(run) {
      const startedAt = Date.now();
      while (Date.now() - startedAt < config.sendButtonTimeoutMs) {
        checkRun(run);
        const composer = findComposerContainer();
        const button = composer ? findSendButtonNear(composer) : null;
        if (button && !isDisabledControl(button)) return button;
        await sleep(100);
      }
      throw new Error('Could not find an enabled provider send button for compaction.');
    }

    function checkRun(run) {
      assertNotCancelled(run);
      assertConversationUnchanged(run.expected);
      if (run.expiresAt != null && Date.now() >= run.expiresAt)
        throw new Error('Compaction plan expired. Retry to plan again.');
    }

    function assertConversationUnchanged(expected) {
      const target = currentLocalChatTarget();
      if (!target?.sessionId || target.sessionId !== expected.sessionId) {
        throw new Error('The active Local Chat session changed while compaction was running.');
      }
      if (
        currentDocument() !== expected.document ||
        providerInfo().key !== expected.providerKey ||
        currentPageIdentity() !== expected.pageIdentity
      ) {
        throw new Error('The provider conversation changed while compaction was running.');
      }
    }

    async function waitForResponse(expected, run) {
      const startedAt = Date.now();
      let lastActivityAt = startedAt;
      let lastText = '';
      let stableSince = 0;
      let lastContainer = null;
      while (Date.now() - startedAt < config.responseHardTimeoutMs) {
        checkRun(run);
        const candidate = responseCandidate(expected);
        const generating = hasGeneratingAssistant();
        const now = Date.now();
        if (candidate) markPendingResponseTurn(candidate.container);
        if (generating || candidate?.text !== lastText || candidate?.container !== lastContainer) {
          lastActivityAt = now;
          lastText = candidate?.text;
          lastContainer = candidate?.container;
          stableSince = now;
        }
        if (!generating && candidate?.text && hasMessageCompletionCopyControl(candidate.container)) {
          if (now - stableSince >= config.responseStableMs) return candidate;
        } else {
          stableSince = now;
        }
        if (now - lastActivityAt >= config.responseTimeoutMs) {
          throw new Error('Timed out waiting for provider activity during compaction.');
        }
        await sleep(config.responsePollMs);
      }
      throw new Error('Compaction exceeded the maximum provider wait time.');
    }

    async function sendCompactionRequest(expected, run, plan) {
      const prompt = protocol.buildCompactionPromptV2({
        requestId: expected.requestId,
        previousMemory: plan.previousMemory,
        messages: plan.nextBatch.messages,
        summaryTargetTokens: plan.summaryTargetTokens,
        settings: run.settings
      });
      checkRun(run);
      if (hasGeneratingAssistant())
        throw new Error('Wait for the current assistant response to finish before compacting.');
      checkComposer();
      if (run.automatic) {
        run.automatic.checkCapacity(plan);
        run.automatic.captureComposer();
      }
      const undo = await insertPrompt(prompt, { automatic: Boolean(run.automatic) });
      run.automatic?.trackUndo(undo);
      let clicked = false;
      try {
        checkRun(run);
        let sendButton = await waitForSendButton(run);
        const deadline = run.automatic
          ? await run.automatic.authorize('dispatch', { plan, prompt })
          : await run.lease?.authorize();
        if (run.automatic || run.lease) {
          const composer = findComposerContainer();
          sendButton = composer ? findSendButtonNear(composer) : null;
          if (!sendButton || !sendButton.isConnected || isDisabledControl(sendButton))
            throw new Error('The provider send control changed.');
        }
        checkRun(run);
        checkComposer(prompt);
        if (hasGeneratingAssistant()) throw new Error('The provider is busy. Retry when generation finishes.');
        run.automatic?.check(prompt);
        expected.before = new Set(messageContainers());
        if (deadline !== undefined && Date.now() >= deadline) throw new Error('The provider dispatch permit expired.');
        clicked = true;
        try {
          sendButton.click();
        } finally {
          run.automatic?.markDispatched?.();
        }
      } finally {
        run.automatic?.trackUndo(null);
        if (!clicked) undo?.();
      }
    }

    async function sendCheckedRuntimeMessage(type, payload) {
      const message = { type, payload };
      const saving = type === 'UPSERT_LOCAL_CHAT_COMPACTION';
      let response;
      try {
        response = await sendRuntimeMessage(message);
      } catch (error) {
        if (!saving) throw error;
      }
      // A lost PUT acknowledgement is safe to retry with the identical payload.
      if (saving && (!response || response.uncertain || (response.ok && !response.sessionId))) {
        response = await sendRuntimeMessage(message);
      }
      if (!response?.ok)
        throw Object.assign(new Error(response?.error || `Local Chat ${type} request failed.`), {
          action: response?.action
        });
      return response;
    }

    function validatePlan(plan, expected, run, previous) {
      if (
        plan?.protocolVersion !== 2 ||
        !plan.planId ||
        !Number.isFinite(Date.parse(plan.expiresAt)) ||
        (!previous && plan.requestId !== expected.requestId)
      ) {
        throw new Error('Update Local Chat App and reload the extension to use rolling compaction.');
      }
      if (
        run.settings &&
        (!plan.settings ||
          Object.entries(run.settings).some(([key, value]) => plan.settings[key] !== value) ||
          plan.providerBudget !== run.providerBudget ||
          (!previous && !plan.preview) ||
          (plan.status === 'ready' && plan.summaryTargetTokens !== run.settings.summaryTargetTokens))
      ) {
        throw new Error('Compaction settings did not match the plan. Update Local Chat App or retry planning.');
      }
      if (!previous && plan.status === 'noop') return;
      const batch = plan.nextBatch;
      if (
        plan.status !== 'ready' ||
        !Number.isSafeInteger(plan.summaryTargetTokens) ||
        plan.summaryTargetTokens <= 0 ||
        !Number.isSafeInteger(plan.coverageEnd) ||
        !Number.isSafeInteger(batch?.startIndex) ||
        batch.startIndex < 0 ||
        !batch.messages?.length ||
        batch.endNumber !== batch.startIndex + batch.messages.length ||
        batch.endNumber > plan.coverageEnd ||
        (previous &&
          (plan.planId !== previous.planId ||
            plan.requestId === previous.requestId ||
            plan.coverageEnd !== previous.coverageEnd ||
            plan.expiresAt !== previous.expiresAt ||
            plan.parentSessionId !== previous.parentSessionId ||
            batch.startIndex !== previous.nextBatch.endNumber))
      ) {
        throw new Error('Invalid compaction batch. Retry to plan again.');
      }
    }

    async function releaseManualLease(run, outcome) {
      if (!run.lease) return;
      try {
        await run.lease.finish(outcome);
      } catch {
        // A lost release expires in the worker and remains uncertain after a dispatch.
      }
      run.lease = null;
    }

    async function executePlan(run, replanning) {
      const expected = run.expected;
      expected.requestId = (!replanning && run.requestId) || protocol.createCompactionRequestId();
      run.expiresAt = null;
      setState('loading-source', expected);
      const { sessionId, providerKey, requestId } = expected;
      let { plan } = await sendCheckedRuntimeMessage('PLAN_LOCAL_CHAT_COMPACTION', {
        sessionId,
        providerKey,
        requestId,
        ...(run.settings ? { preferences: run.settings, providerBudget: run.providerBudget } : {}),
        ...(run.rebuild ? { rebuildFromParent: true } : {}),
        ...(run.automatic?.observedTokens ? { automaticObservedTokens: run.automatic.observedTokens } : {})
      });
      checkRun(run);
      validatePlan(plan, expected, run);
      if (plan.status === 'noop') {
        if (plan.warning) throw Object.assign(new Error(plan.warning.message), { code: plan.warning.code });
        const detail = 'No older exchanges are eligible. Nothing was sent.';
        await releaseManualLease(run, 'complete');
        setState('complete', { ...expected, detail });
        showToast(detail);
        return run.fresh
          ? { ok: true, noop: true, sessionId: plan.continuationSessionId || sessionId, sourceSessionId: sessionId }
          : { ok: true, noop: true, sessionId };
      }
      if (
        run.automatic &&
        (plan.parentSessionId !== run.automatic.parent ||
          plan.rebuildRequired ||
          plan.willPruneCheckpoint ||
          plan.preview?.overflow ||
          plan.warning)
      ) {
        throw new Error('This plan needs manual review in Compaction settings.');
      }
      if (run.fresh) checkComposer();
      run.expiresAt = Date.parse(plan.expiresAt);
      checkRun(run);
      const start = plan.nextBatch.startIndex;
      if (run.rebuild && (start !== 0 || plan.previousMemory !== null)) {
        throw new Error('The rebuild plan must start at the first archive message with empty memory.');
      }
      const estimate =
        plan.automaticCapacity?.requestCount ?? Math.ceil((plan.coverageEnd - start) / plan.nextBatch.messages.length);
      const preview = run.settings ? preferences.describePreview(plan, providerInfo().name, run.sessionTitle) : '';
      if (run.automatic) {
        setState('countdown', expected);
        await run.automatic.countdown({
          start: start + 1,
          end: plan.coverageEnd,
          estimate,
          settings: run.settings,
          plan
        });
        checkRun(run);
      } else if (
        run.rebuild ||
        estimate > 1 ||
        replanning ||
        plan.willPruneCheckpoint ||
        plan.preview?.overflow ||
        (run.settings && (run.review || run.settings.preset !== 'balanced' || run.settings.focus))
      ) {
        const notice = replanning ? 'The archive changed. A new plan is ready. ' : '';
        const purpose = run.rebuild ? 'Rebuild from original archive. ' : '';
        const retention = plan.retentionNotice ? ` ${plan.retentionNotice}` : '';
        if (
          !confirmRun(
            `${notice}${purpose}Send messages ${start + 1}–${plan.coverageEnd} and cumulative memory to ${providerInfo().name} in about ${estimate} ${estimate === 1 ? 'request' : 'requests'}?${retention}${preview ? `\n\n${preview}` : ''}`
          )
        )
          throw cancellationError();
        // A modal confirmation can outlive the sidebar's last active-session refresh.
        const { active } = await sendCheckedRuntimeMessage('CHECK_LOCAL_CHAT_APP', {});
        checkRun(run);
        if (active?.sessionId !== sessionId)
          throw new Error('The active Local Chat session changed during confirmation.');
      }

      const quickPreview =
        run.settings?.preset === 'balanced' && !run.settings.focus ? preview.replaceAll('\n\n', ' · ') : '';
      let batchNumber = 0;
      let payload;
      while (true) {
        checkRun(run);
        expected.requestId = plan.requestId;
        expected.progress = `Batch ${++batchNumber} · Messages ${plan.nextBatch.startIndex + 1}–${plan.nextBatch.endNumber} of ${plan.coverageEnd}`;
        setState('sending-request', { ...expected, detail: batchNumber === 1 ? quickPreview : '' });
        if (run.automatic && (plan.rebuildRequired || plan.warning)) throw new Error('This batch needs manual review.');
        await sendCompactionRequest(expected, run, plan);
        checkRun(run);
        setState('waiting-response', expected);
        const candidate = await waitForResponse(expected, run);
        checkRun(run);
        setState('validating', expected);
        markProtocolTurn(candidate.container, 'response');
        const parsed = protocol.parseCompactionResponse(candidate.text, {
          expectedVersion: 2,
          expectedRequestId: plan.requestId
        });
        payload = { sessionId, planId: plan.planId, ...protocol.compactionApiPayload(parsed, providerKey) };
        checkRun(run);
        if (plan.nextBatch.endNumber === plan.coverageEnd) break;
        const next = await sendCheckedRuntimeMessage('NEXT_LOCAL_CHAT_COMPACTION', payload);
        checkRun(run);
        validatePlan(next.plan, expected, run, plan);
        plan = next.plan;
      }
      if (run.automatic) {
        await run.automatic.authorize('commit', { plan });
        checkRun(run);
      }
      setState('persisting', expected);
      const persisted = await sendCheckedRuntimeMessage('UPSERT_LOCAL_CHAT_COMPACTION', payload);
      assertConversationUnchanged(expected);
      const compactedSessionId = persisted.sessionId;
      if (!compactedSessionId) throw new Error('Local Chat App did not return the compacted session ID.');
      if (run.fresh) {
        await releaseManualLease(run, 'complete');
        setState('complete', { requestId: plan.requestId, sessionId: compactedSessionId });
        return { ok: true, sessionId: compactedSessionId, sourceSessionId: sessionId };
      }
      setState('activating', { ...expected, sessionId: compactedSessionId });
      if (compactedSessionId !== sessionId) {
        await sendCheckedRuntimeMessage('SET_ACTIVE_LOCAL_CHAT_SESSION', {
          sessionId: compactedSessionId,
          expectedSessionId: sessionId
        });
        assertConversationUnchanged(expected);
      }
      setActiveSession({ sessionId: compactedSessionId, session: persisted.session });
      refreshSidebar(true);
      await releaseManualLease(run, 'complete');
      setState('complete', { requestId: plan.requestId, sessionId: compactedSessionId });
      showToast(`Compacted → ${persisted.sessionTitle || 'compacted session'}`);
      return {
        ok: true,
        requestId: plan.requestId,
        sourceSessionId: sessionId,
        sessionId: compactedSessionId,
        session: persisted.session
      };
    }

    async function runCompaction(run) {
      const target = currentLocalChatTarget();
      if (!target?.sessionId) throw new Error('Open a local chat session before compacting this conversation.');
      if (hasGeneratingAssistant())
        throw new Error('Wait for the current assistant response to finish before compacting.');
      if (!run.fresh) checkComposer();
      run.expected = {
        sessionId: target.sessionId,
        providerKey: providerInfo().key,
        pageIdentity: currentPageIdentity(),
        document: currentDocument()
      };
      run.sessionTitle = target.sessionTitle || 'Selected local chat';
      if (!run.automatic && deps.acquireManualLease) {
        run.lease = await deps.acquireManualLease(target.sessionId);
        checkRun(run);
      }
      if (loadPreferences || run.override !== undefined) {
        setState('loading-source', run.expected);
        const choice = run.override ?? (await loadPreferences());
        run.settings = preferences.resolvePreferences(
          run.automatic ? preferences.normalizePreferences(choice) : choice
        );
        run.providerBudget = preferences.normalizeProviderBudget(run.automatic?.budget ?? (await getProviderBudget()));
        checkRun(run);
      }
      try {
        return await executePlan(run, false);
      } catch (error) {
        assertNotCancelled(run);
        if (run.automatic || error.action !== 'replan' || !['persisting', 'validating'].includes(state.phase))
          throw error;
        assertConversationUnchanged(run.expected);
        return executePlan(run, true);
      }
    }

    function startCompaction({
      fresh = false,
      rebuild = false,
      preferences: override,
      requestId,
      review = false,
      automatic
    } = {}) {
      if (activePromise || RUNNING_PHASES.has(state.phase)) {
        return Promise.reject(new Error('A compaction is already in progress.'));
      }

      const run = {
        cancelled: false,
        fresh: !automatic && fresh,
        rebuild: !automatic && rebuild,
        override,
        requestId,
        review,
        automatic
      };
      activeRun = run;
      activePromise = runCompaction(run)
        .catch(async (error) => {
          if (run.cancelled || isCancellationError(error)) {
            await releaseManualLease(run, 'cancelled');
            setState('cancelled', {
              requestId: state.requestId,
              sessionId: state.sessionId
            });
            if (!automatic) showToast('Compaction cancelled.');
            return { ok: false, cancelled: true, requestId: state.requestId, sessionId: state.sessionId };
          }

          await releaseManualLease(run, 'paused');
          setState('error', {
            requestId: state.requestId,
            sessionId: state.sessionId,
            error: automatic
              ? 'Automatic compaction paused. Review the conversation and use manual Compact to recover.'
              : error?.message || 'Compaction failed.'
          });
          if (!automatic) showToast(error?.message || 'Could not compact this conversation.', true);
          throw error;
        })
        .finally(() => {
          activePromise = null;
          activeRun = null;
        });

      return activePromise;
    }

    function cancelCompaction() {
      if (!activeRun || !CANCELLABLE_PHASES.has(state.phase)) return false;
      activeRun.cancelled = true;
      setState('cancelling', { requestId: state.requestId, sessionId: state.sessionId });
      return true;
    }

    function clearStatus() {
      if (isRunning()) return false;
      setState('idle', { requestId: '', sessionId: '', error: '' });
      return true;
    }

    function resetForTest() {
      activePromise = null;
      activeRun = null;
      state = { phase: 'idle', requestId: '', sessionId: '', error: '' };
    }

    return {
      restoreProtocolTurns,
      hasGeneratingAssistant,
      getState,
      isRunning,
      startCompaction,
      cancelCompaction,
      clearStatus,
      resetForTest
    };
  }

  return {
    DEFAULTS,
    RUNNING_PHASES,
    CANCELLABLE_PHASES,
    createCompactionWorkflow
  };
});
