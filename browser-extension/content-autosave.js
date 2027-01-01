(function exposeLocalChatContentAutosave(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.LocalChatContentAutosave = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createLocalChatContentAutosave() {
  'use strict';

  const DEFAULTS = Object.freeze({
    autoAssistantSaveDelayMs: 650,
    assistantAutoSaveArmWindowMs: 10 * 60 * 1000,
    assistantReadyForButtonStableMs: 1200,
    assistantCompletePollMs: 350,
    assistantCompleteTimeoutMs: 2 * 60 * 1000,
    outgoingDomSaveArmWindowMs: 30 * 1000,
    composerSnapshotMaxAgeMs: 60 * 1000,
    userMessageDomSaveDelayMs: 180,
    outgoingAutoSaveDelayMs: 90
  });

  function createNoopDependency(name) {
    return function missingDependency() {
      throw new Error(`LocalChatContentAutosave dependency is missing: ${name}`);
    };
  }

  function createAutosaveController(deps = {}, options = {}) {
    const config = { ...DEFAULTS, ...options };
    const normalizeText = deps.normalizeText || ((value) => String(value || '').trim());
    const providerInfo = deps.providerInfo || (() => ({ name: 'AI Chat', key: 'provider' }));
    const currentLocalChatTarget = deps.currentLocalChatTarget || (() => null);
    const isAutoSendEnabled = deps.isAutoSendEnabled || (() => true);
    const inferSender = deps.inferSender || (() => 'bot');
    const findMessageContainer = deps.findMessageContainer || ((element) => element || null);
    const isVisibleElement = deps.isVisibleElement || (() => true);
    const isDisabledControl = deps.isDisabledControl || (() => false);
    const findComposerContainerNear = deps.findComposerContainerNear || (() => null);
    const findComposerContainer = deps.findComposerContainer || (() => null);
    const findComposerInputFromTarget = deps.findComposerInputFromTarget || (() => null);
    const findSendButtonNear = deps.findSendButtonNear || (() => null);
    const isSendButton = deps.isSendButton || (() => false);
    const textFromComposer = deps.textFromComposer || (() => '');
    const visibleMessageContainers = deps.visibleMessageContainers || (() => []);
    const providerActionBarSaveTargets = deps.providerActionBarSaveTargets || (() => []);
    const extractMessageText = deps.extractMessageText || createNoopDependency('extractMessageText');
    const extractMessageTextFallback = deps.extractMessageTextFallback || (() => '');
    const cleanExtractedMessageText = deps.cleanExtractedMessageText || ((value) => normalizeText(value));
    const shouldSkipExtractedMessageText = deps.shouldSkipExtractedMessageText || (() => false);
    const isCompactionProtocolText = deps.isCompactionProtocolText || (() => false);
    const assistantContentSignature = deps.assistantContentSignature || (() => '');
    const hasStreamingMarker = deps.hasStreamingMarker || (() => false);
    const sendLocalChatMessage = deps.sendLocalChatMessage || createNoopDependency('sendLocalChatMessage');
    const showToast = deps.showToast || (() => {});
    const removeEmptyChatOnlyButtons = deps.removeEmptyChatOnlyButtons || (() => {});
    const sleep = deps.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    const markers = deps.markers || {};

    const pendingAssistantContainers = new WeakSet();
    const attemptedAssistantContainers = new WeakMap();
    const assistantCompletionStates = new WeakMap();
    const domExchanges = [];
    let outgoingExchange = null;
    let pointerCapture = null;
    let restoredExchange = null;
    let archiveWriteTail = Promise.resolve();
    let savesInProgress = 0;
    let outgoingAutoSaveInstalled = false;
    let composerInputRevision = 0;
    let draftRevision = 0;
    let lastEditedDraft = '';
    let lastComposerSnapshot = { text: '', at: 0 };

    function buildSaveIdempotencyKey(source, providerKey, sender, exchangeId, sessionId = '') {
      const prefix = ['lc', source, providerKey, sender, sessionId || 'active'].join('-');
      return `${prefix.slice(0, 115)}-v2-${exchangeId}`.replace(/[^a-zA-Z0-9._:-]/g, '-');
    }

    function createExchange(target) {
      const turns = autosaveTurns();
      const userCount = turns.filter((turn) => inferSender(turn) === 'me').length;
      const assistants = turns.filter((turn) => inferSender(turn) === 'bot');
      return {
        id: globalThis.crypto.randomUUID(),
        target: target ? { ...target } : null,
        provider: { ...providerInfo() },
        conversation: deps.providerConversationIdentity?.() || null,
        armedAt: Date.now(),
        userIndex: userCount,
        assistantCount: assistants.length,
        baseline: new WeakSet([...turns, ...knownMessageContainers()]),
        draftRevision
      };
    }

    function armAssistantAutoSave(_key = 'submit', target = currentLocalChatTarget()) {
      outgoingExchange = createExchange(target);
      return outgoingExchange;
    }

    function sameConversation(exchange) {
      const previous = exchange.conversation;
      const current = deps.providerConversationIdentity?.() || null;
      if (!previous || !current) return previous === current;
      if (previous.id === current.id && previous.kind === current.kind) return true;
      // A provider can give an empty chat its permanent ID during the first send.
      if (previous.id === 'new' && current.id !== 'new') {
        const user = autosaveTurns().filter((turn) => inferSender(turn) === 'me')[exchange.userIndex];
        const rendered = user && !exchange.baseline.has(user) && normalizeText(extractMessageTextFallback(user, 'me'));
        if (exchange.confirmedRestoration || (exchange.text && rendered === exchange.text)) {
          exchange.conversation = current;
          return true;
        }
      }
      return false;
    }

    function exchangeIsActive(exchange, windowMs = config.assistantAutoSaveArmWindowMs) {
      return exchange && !exchange.cancelled && Date.now() - exchange.armedAt <= windowMs && sameConversation(exchange);
    }

    function sameTurn(turn, container) {
      return turn === container || Boolean(turn.contains?.(container) || container.contains?.(turn));
    }

    function autosavePayload(exchange, sender, text, source, trigger) {
      const { provider, target, id } = exchange;
      return {
        provider: provider.name,
        providerKey: provider.key,
        sender,
        text,
        source,
        ...(trigger ? { trigger } : {}),
        ...(target || {}),
        idempotencyKey: buildSaveIdempotencyKey(source, provider.key, sender, id, target?.sessionId)
      };
    }

    async function sendAutosave(payload) {
      try {
        return await sendLocalChatMessage(payload);
      } catch (error) {
        const uncertain =
          /failed to fetch|networkerror|load failed|timed? out|response (?:was )?lost|message (?:port|channel) closed|connection (?:closed|reset)|socket hang up/i;
        // Without a captured target, a second active-session lookup could write elsewhere.
        if (!payload.sessionId || !uncertain.test(error.message)) throw error;
        return sendLocalChatMessage(payload);
      }
    }

    function enqueueArchiveWrite(save) {
      const pending = archiveWriteTail.then(save);
      archiveWriteTail = pending.catch(() => {});
      return pending;
    }

    function buttonLabel(button) {
      return [
        button?.getAttribute?.('aria-label'),
        button?.getAttribute?.('title'),
        button?.getAttribute?.('data-testid'),
        button?.getAttribute?.('data-state'),
        button?.textContent
      ]
        .filter(Boolean)
        .join(' ')
        .trim()
        .toLowerCase();
    }

    function hasAnyMarker(button) {
      return Boolean(
        button?.hasAttribute?.(markers.EXT_MARKER) ||
        button?.hasAttribute?.(markers.NEW_SESSION_MARKER) ||
        button?.hasAttribute?.(markers.LOAD_PAST_MARKER) ||
        button?.hasAttribute?.(markers.TOP_PIN_SELECT_MARKER) ||
        button?.hasAttribute?.(markers.AUTO_SEND_TOGGLE_MARKER) ||
        button?.closest?.(
          `[${markers.LOAD_PAST_MARKER}], [${markers.LOCAL_SIDEBAR_MARKER}], #local-chat-context-budget-modal, #local-chat-context-settings-modal, #local-chat-compaction-preferences-modal`
        )
      );
    }

    function isGenerationStopControl(button) {
      if (!button || button.nodeType !== Node.ELEMENT_NODE) return false;
      if (!button.matches?.('button, [role="button"]')) return false;
      if (hasAnyMarker(button)) return false;
      // ChatGPT can temporarily disable Stop or localize its label while thinking.
      if (button.matches('[data-testid="stop-button"]') && providerInfo().key === 'chatgpt')
        return isVisibleElement(button);
      if (isDisabledControl(button)) return false;

      const label = buttonLabel(button);
      if (!label) return false;
      if (/(copy|close|dismiss|remove|delete|attach|upload|file|new chat|new session)/i.test(label)) return false;

      if (/\b(stop generating|stop response|stop streaming|interrupt response|stop generation)\b/i.test(label))
        return isVisibleElement(button);

      return (
        /^\s*(stop|cancel|interrupt)\s*$/i.test(label) &&
        isVisibleElement(button) &&
        Boolean(findComposerContainerNear(button))
      );
    }

    function hasVisibleGenerationStopControl() {
      return Array.from(document.querySelectorAll('button, [role="button"]')).some(isGenerationStopControl);
    }

    function knownMessageContainers() {
      const seen = new Set();
      const providerContainers = providerActionBarSaveTargets()
        .map((target) => target?.container)
        .filter(Boolean);

      return [...visibleMessageContainers(), ...providerContainers]
        .map((element) => findMessageContainer(element) || element)
        .filter((element) => {
          if (!element || element.nodeType !== Node.ELEMENT_NODE || seen.has(element)) return false;
          if (!isVisibleElement(element)) return false;
          seen.add(element);
          return true;
        });
    }

    function isLikelyNewestAssistantContainer(container) {
      if (!container || container.nodeType !== Node.ELEMENT_NODE) return false;

      const candidates = knownMessageContainers().filter((element) => inferSender(element) === 'bot');
      const latest = candidates[candidates.length - 1];
      if (!latest) return false;
      return latest === container || latest.contains(container) || container.contains(latest);
    }

    function autosaveTurns() {
      // An empty provider turn list is a valid baseline. Keep ordinal positions
      // in the same list when the first structured turn replaces generic markup.
      const turns = deps.providerTurns ? deps.providerTurns() : knownMessageContainers();
      return turns.filter((turn) => !deps.isCompactionProtocolContainer?.(turn, inferSender(turn)));
    }

    function findRenderedAssistantExchanges() {
      const exchanges = domExchanges.filter(
        (exchange) => exchange.domMatched && !exchange.answerStored && exchangeIsActive(exchange)
      );
      if (!exchanges.length) return () => null;
      const byUser = new Map(exchanges.map((exchange) => [exchange.userIndex, exchange]));
      const answers = [];
      let userIndex = -1;
      let exchange;
      for (const turn of autosaveTurns()) {
        if (inferSender(turn) === 'me') {
          exchange = byUser.get(++userIndex);
          if (
            exchange &&
            (exchange.baseline.has(turn) ||
              normalizeText(extractMessageTextFallback(turn, 'me')) !== exchange.renderedPrompt)
          )
            exchange = null;
        } else if (exchange) {
          answers.push({ turn, exchange });
          exchange = null;
        }
      }
      return (container) => answers.find(({ turn }) => sameTurn(turn, container))?.exchange || null;
    }

    function canSaveAssistant(exchange, container) {
      if (!exchangeIsActive(exchange) || exchange.answerStored || exchange.savingAnswer) return false;
      const turns = autosaveTurns();
      if (
        exchange.baseline.has(container) ||
        turns.some((turn) => exchange.baseline.has(turn) && sameTurn(turn, container))
      )
        return false;
      let assistants = 0;
      let users = 0;
      for (const turn of turns) {
        if (sameTurn(turn, container)) {
          return assistants >= exchange.assistantCount && (!exchange.domMatched || users === exchange.userIndex + 1);
        }
        if (inferSender(turn) === 'bot') assistants++;
        else users++;
      }
      return true;
    }

    function hasActiveGenerationSignal(container, options = {}) {
      if (hasStreamingMarker(container)) return true;
      return (options.assumeNewest || isLikelyNewestAssistantContainer(container)) && hasVisibleGenerationStopControl();
    }

    function isAssistantMessageReadyForButton(container, options = {}) {
      if (!container) return false;
      if (inferSender(container) !== 'bot') return true;

      if (
        options.providerCompletionSignal ? hasStreamingMarker(container) : hasActiveGenerationSignal(container, options)
      ) {
        assistantCompletionStates.delete(container);
        return false;
      }

      const signature = assistantContentSignature(container);
      if (!signature) {
        assistantCompletionStates.delete(container);
        return false;
      }

      // Some providers only expose their native message action toolbar after
      // the assistant response has completed. When the runtime passes that
      // provider-declared completion signal, trust it once no streaming marker
      // remains instead of applying the generic stability/stop-button heuristic.
      if (options.providerCompletionSignal) {
        assistantCompletionStates.set(container, { signature, stableSince: Date.now() });
        return true;
      }

      const now = Date.now();
      let state = assistantCompletionStates.get(container);

      if (!state || state.signature !== signature) {
        state = { signature, stableSince: now };
        assistantCompletionStates.set(container, state);
        return false;
      }

      return now - state.stableSince >= config.assistantReadyForButtonStableMs;
    }

    async function waitForAssistantMessageCompletion(container, options = {}) {
      const startedAt = Date.now();

      while (Date.now() - startedAt < config.assistantCompleteTimeoutMs) {
        if (!document.documentElement.contains(container)) return false;
        if (isAssistantMessageReadyForButton(container, options)) return true;
        await sleep(config.assistantCompletePollMs);
      }

      return false;
    }

    async function saveContainer(container, button, copyButton = null, options = {}) {
      const isAuto = Boolean(options.auto);
      const originalText = button.textContent;
      const { name, key } = providerInfo();

      const exchange = isAuto ? options.exchange || outgoingExchange : null;
      if (isAuto && (!exchange || exchange.answerStored || exchange.savingAnswer)) {
        return { ok: true, skipped: true, reason: 'exchange-unavailable' };
      }
      if (exchange) exchange.savingAnswer = true;
      savesInProgress++;
      button.disabled = true;
      button.textContent = isAuto ? 'Auto-saving…' : 'Saving…';

      async function save() {
        const sender = inferSender(container);
        if (deps.isCompactionProtocolContainer?.(container, sender)) {
          button.textContent = originalText;
          return { ok: true, skipped: true, reason: 'compaction-protocol' };
        }
        const text = cleanExtractedMessageText(await extractMessageText(container, copyButton, sender), sender);

        if (!text) {
          if (!isAuto) showToast('No message text found.', true);
          return { ok: false, skipped: true, reason: 'empty' };
        }

        if (isCompactionProtocolText(text)) {
          button.textContent = originalText;
          return { ok: true, skipped: true, reason: 'compaction-protocol' };
        }

        const source = isAuto ? 'auto-assistant-complete' : 'manual-save-button';
        if (shouldSkipExtractedMessageText(text, sender, source)) {
          if (!isAuto) showToast('That does not look like a complete chat message yet.', true);
          return { ok: true, skipped: true, reason: 'transient-or-transcript' };
        }

        let response;
        if (exchange) {
          exchange.answerPayload ||= autosavePayload(exchange, sender, text, source);
          response = await sendAutosave(exchange.answerPayload);
          exchange.answerStored = true;
        } else {
          response = await sendLocalChatMessage({
            provider: name,
            providerKey: key,
            sender,
            text,
            source,
            ...(currentLocalChatTarget() || {}),
            idempotencyKey: ''
          });
        }

        button.textContent = isAuto ? 'Saved local' : 'Saved';
        button.dataset.localChatAutoSaved = 'true';
        showToast(
          `${isAuto ? 'Auto-saved response' : 'Saved to Local Chat'} → ${response.sessionTitle || 'active session'}`
        );
        if (
          exchange &&
          sender === 'bot' &&
          response?.sessionId === exchange.target?.sessionId &&
          response?.message?.id
        ) {
          setTimeout(() => {
            if (exchange === outgoingExchange && exchange.promptMessageId && exchange.scope) {
              Promise.resolve(
                deps.onSavedExchange?.({
                  scope: exchange.scope,
                  prompt: exchange.text,
                  answer: exchange.answerPayload.text,
                  container,
                  signature: assistantContentSignature(container),
                  messageId: response.message.id,
                  promptMessageId: exchange.promptMessageId,
                  isCurrent: () => exchange === outgoingExchange
                })
              ).catch(() => {});
            }
          }, 0);
        }
        return { ok: true, response };
      }
      try {
        return await (exchange ? enqueueArchiveWrite(save) : save());
      } catch (error) {
        button.textContent = isAuto ? 'Save local' : 'Error';
        if (isAuto) {
          button.dataset.localChatAutoSaveError = error.message || 'Auto-save failed';
          showToast(`AI response auto-save failed: ${error.message || 'Could not save message.'}`, true);
        } else {
          showToast(error.message || 'Could not save message.', true);
        }
        return { ok: false, error };
      } finally {
        if (exchange) exchange.savingAnswer = false;
        savesInProgress--;
        setTimeout(
          () => {
            button.disabled = false;
            if (!button.dataset.localChatAutoSaved) button.textContent = originalText;
          },
          isAuto ? 650 : 1200
        );
      }
    }

    function scheduleAssistantAutoSave(container, button, copyButton, options = {}) {
      if (!isAutoSendEnabled()) return;
      if (!container || !button) return;
      if (inferSender(container) !== 'bot') return;
      if (!options.exchange && !options.assumeNewest && !isLikelyNewestAssistantContainer(container)) return;
      const exchange = options.exchange || outgoingExchange;
      if (!canSaveAssistant(exchange, container)) return;
      if (attemptedAssistantContainers.get(container) === exchange || pendingAssistantContainers.has(container)) return;

      // Do not consume the one-response autosave budget while the provider may
      // still replace/re-render the assistant container. Claude can swap the
      // completed row/action toolbar shortly after it first appears; reserving
      // here would permanently lose the slot if that transient node disappears.
      pendingAssistantContainers.add(container);
      button.dataset.localChatAutoPending = 'true';

      setTimeout(async () => {
        try {
          delete button.dataset.localChatAutoPending;
          if (!isAutoSendEnabled()) return;
          if (!canSaveAssistant(exchange, container)) return;
          if (!document.documentElement.contains(container) || !document.documentElement.contains(button)) return;

          // Finish the render delay before the final check and slot reservation.
          await sleep(120);
          const isComplete = await waitForAssistantMessageCompletion(container, options);
          if (!isAutoSendEnabled()) return;
          if (
            !isComplete ||
            !document.documentElement.contains(container) ||
            !document.documentElement.contains(button)
          )
            return;

          if (!canSaveAssistant(exchange, container)) return;
          attemptedAssistantContainers.set(container, exchange);
          await saveContainer(container, button, copyButton, { auto: true, exchange });
        } finally {
          pendingAssistantContainers.delete(container);
        }
      }, config.autoAssistantSaveDelayMs);
    }

    function rememberComposerSnapshot(target = document.activeElement) {
      const input = findComposerInputFromTarget(target) || findComposerInputFromTarget(document.activeElement);
      const composer = input ? findComposerContainerNear(input) : findComposerContainer();
      const text = textFromComposer(composer, input);

      if (text) lastComposerSnapshot = { text, at: Date.now() };
      return text;
    }

    function recentComposerSnapshotText() {
      if (!lastComposerSnapshot.text) return '';
      if (Date.now() - lastComposerSnapshot.at > config.composerSnapshotMaxAgeMs) return '';
      return lastComposerSnapshot.text;
    }

    function resetComposerSnapshot() {
      lastComposerSnapshot = { text: '', at: 0 };
    }

    function handleComposerSnapshotEvent(event) {
      const edited = event.type === 'input' && findComposerInputFromTarget(event.target);
      const text = rememberComposerSnapshot(event.target);
      if (!edited) return;
      composerInputRevision++;
      const draft = normalizeText(text);
      // A clear after send belongs to the same gesture. Re-entering text after that clear starts a draft.
      if (draft && draft !== lastEditedDraft) {
        draftRevision++;
        pointerCapture = null;
      }
      lastEditedDraft = draft;
    }

    function queueUserTextSave(exchange, text, source, trigger) {
      if (exchange.promptSave || !text) return;
      const payload = autosavePayload(exchange, 'me', text, source, trigger);
      exchange.text = text;
      savesInProgress++;
      const ready = new Promise((resolve) => setTimeout(resolve, config.outgoingAutoSaveDelayMs));
      exchange.promptSave = enqueueArchiveWrite(async () => {
        try {
          await ready;
          if (!isAutoSendEnabled()) return;
          const response = await sendAutosave(payload);
          if (response?.sessionId === exchange.target?.sessionId) exchange.promptMessageId = response?.message?.id;
          showToast(`Saved your prompt → ${response.sessionTitle || 'active session'}`);
        } catch (error) {
          showToast(error.message || 'Could not auto-save your prompt.', true);
        } finally {
          savesInProgress--;
        }
      });
    }

    function scheduleOutgoingDomSaveIfNeeded() {
      const fresh = deps.takeFreshSubmission?.();
      if (fresh && isAutoSendEnabled() && restoredExchange) {
        restoredExchange.confirmedRestoration = true;
        queueUserTextSave(restoredExchange, fresh.text, 'auto-submit', 'fresh-chat');
        restoredExchange = null;
      }
      if (!isAutoSendEnabled()) return;
      const pending = domExchanges.filter(
        (exchange) =>
          !exchange.domMatched && !exchange.domPending && exchangeIsActive(exchange, config.outgoingDomSaveArmWindowMs)
      );
      if (!pending.length) return;

      const candidates = autosaveTurns().filter((turn) => inferSender(turn) === 'me');
      for (const exchange of pending) {
        const container = candidates[exchange.userIndex];
        if (!container || exchange.baseline.has(container)) continue;
        const text = normalizeText(extractMessageTextFallback(container, 'me'));
        if (
          !text ||
          isCompactionProtocolText(text) ||
          shouldSkipExtractedMessageText(text, 'me', 'dom-user-message-preview')
        )
          continue;
        if (exchange.text && text !== exchange.text) continue;

        if (exchange.promptSave) {
          exchange.domMatched = true;
          exchange.renderedPrompt = text;
          continue;
        }
        exchange.domPending = true;
        setTimeout(() => {
          exchange.domPending = false;
          if (!isAutoSendEnabled() || !exchangeIsActive(exchange, config.outgoingDomSaveArmWindowMs)) return;
          const current = autosaveTurns().filter((turn) => inferSender(turn) === 'me')[exchange.userIndex];
          const rendered =
            current && !exchange.baseline.has(current) && normalizeText(extractMessageTextFallback(current, 'me'));
          if (
            !rendered ||
            isCompactionProtocolText(rendered) ||
            shouldSkipExtractedMessageText(rendered, 'me', 'auto-submit-dom-fallback') ||
            (exchange.text && rendered !== exchange.text)
          )
            return;
          exchange.domMatched = true;
          exchange.renderedPrompt = rendered;
          queueUserTextSave(exchange, rendered, 'auto-submit-dom-fallback', 'dom-user-message');
        }, config.userMessageDomSaveDelayMs);
      }
    }

    function shouldIgnoreEnter(event) {
      return (
        event.key !== 'Enter' ||
        event.repeat ||
        event.shiftKey ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.isComposing
      );
    }

    function composerDraftText(composer, input = null) {
      if (!composer) return '';
      const freshText = deps.freshComposerText?.(input);
      return normalizeText(freshText ?? textFromComposer(composer, input) ?? '');
    }

    function createSubmissionConfirmation({ event, composer, input }) {
      const draftBefore = composerDraftText(composer, input);
      const inputRevision = composerInputRevision;
      // Use a task so provider listeners and their microtasks can finish first.
      // Sample once, while the composer change can still be tied to this send.
      return sleep(0)
        .then(() => {
          if (inputRevision !== composerInputRevision) return false;
          return !event.defaultPrevented || Boolean(composer && composerDraftText(composer, input) !== draftBefore);
        })
        .catch(() => false);
    }

    function noteProviderSendActivation(trigger, event = null, { text = '', composer = null, input = null } = {}) {
      if (!normalizeText(text) || event?.defaultPrevented) return false;
      const confirmation = event ? createSubmissionConfirmation({ event, composer, input }) : null;
      const exchange = outgoingExchange;
      if (event?.isTrusted && exchange?.text === normalizeText(text) && !exchange.scope) {
        exchange.scope = deps.captureAutomationScope?.();
      }
      return Boolean(deps.noteProviderSubmission?.({ trigger, ...(confirmation ? { confirmation } : {}) }));
    }

    function queueOutgoingPromptSave(rawText, trigger = 'submit', event = null, capture = null) {
      const restored = deps.captureFreshSubmission?.(rawText, event);
      if (restored?.skip || event?.defaultPrevented) {
        resetComposerSnapshot();
        return false;
      }

      const draft = normalizeText(rawText);
      const previous = outgoingExchange;
      if (restored) {
        resetComposerSnapshot();
        if (isAutoSendEnabled()) restoredExchange = armAssistantAutoSave('fresh-chat', restored.target);
        return Boolean(draft) && !isCompactionProtocolText(draft);
      }

      const capturedDraft = draft || capture?.text;
      const confirmedPointerExchange = capture?.exchange === previous && Boolean(previous);
      const hasNewGesture =
        previous?.activated &&
        previous.domMatched &&
        !confirmedPointerExchange &&
        (trigger === 'enter' || event?.type === 'click');
      const sameDraft =
        !hasNewGesture &&
        exchangeIsActive(previous, config.outgoingDomSaveArmWindowMs) &&
        previous.draftRevision === draftRevision &&
        (!capturedDraft || capturedDraft === previous.text);
      const text = capturedDraft || (sameDraft ? previous.text : recentComposerSnapshotText());
      if (text) removeEmptyChatOnlyButtons();
      if (text && isCompactionProtocolText(text)) {
        resetComposerSnapshot();
        return false;
      }
      if (!isAutoSendEnabled()) return Boolean(text);

      const exchange = sameDraft ? previous : capture?.exchange || createExchange(null);
      if (!sameDraft) {
        const target = currentLocalChatTarget();
        exchange.target = target ? { ...target } : null;
        outgoingExchange = exchange;
        exchange.text = text;
        const last = domExchanges.at(-1);
        if (last?.activated && exchangeIsActive(last, config.outgoingDomSaveArmWindowMs) && !last.domMatched) {
          exchange.userIndex = Math.max(exchange.userIndex, last.userIndex + 1);
        }
        domExchanges.push(exchange);
        if (domExchanges.length > 64) domExchanges.shift();
      }

      if (capture) {
        capture.exchange = exchange;
        capture.confirmed = true;
      }
      exchange.activated = true;
      queueUserTextSave(exchange, text, 'auto-submit', trigger);
      resetComposerSnapshot();
      return Boolean(text);
    }

    function handleOutgoingEnter(event) {
      if (shouldIgnoreEnter(event)) return;
      discardPointerCapture();

      const input = findComposerInputFromTarget(event.target);
      if (!input) return;

      const composer = findComposerContainerNear(input);
      if (!composer) return;

      const sendButton = findSendButtonNear(input);
      if (sendButton && isDisabledControl(sendButton)) return;

      const text = deps.freshComposerText?.(input) ?? textFromComposer(composer, input);
      if (queueOutgoingPromptSave(text, 'enter', event)) {
        noteProviderSendActivation('enter', event, { text: text || outgoingExchange?.text, composer, input });
      }
    }

    function discardPointerCapture() {
      if (!pointerCapture) return;
      pointerCapture = null;
      resetComposerSnapshot();
    }

    function sendButtonFromEvent(event) {
      const target = event.target?.nodeType === Node.ELEMENT_NODE ? event.target : event.target?.parentElement;
      return target?.closest?.('button, [role="button"]');
    }

    function handlePointerEnd(event) {
      if (!pointerCapture || pointerCapture.pointerId !== event.pointerId) return;
      if (event.type === 'pointercancel' || sendButtonFromEvent(event) !== pointerCapture.button) {
        discardPointerCapture();
      } else {
        pointerCapture.pointerEvent = event;
      }
    }

    function matchingPointerCapture(button, composer, draft, event) {
      const capture = pointerCapture;
      if (!capture) return null;
      const text = normalizeText(draft);
      // A form can submit inside a provider's pointer handler, before the click.
      // A later submit on the same button cannot establish that relationship.
      const duringPointerDispatch = capture.pointerEvent.eventPhase !== 0;
      if (
        capture.button !== button ||
        capture.composer !== composer ||
        capture.draftRevision !== draftRevision ||
        (event.type === 'click' && capture.pointerId !== event.pointerId && !duringPointerDispatch) ||
        (event.type === 'submit' && !capture.confirmed && !duringPointerDispatch) ||
        (text && text !== capture.text) ||
        (capture.exchange && !exchangeIsActive(capture.exchange, config.outgoingDomSaveArmWindowMs))
      )
        return null;
      return capture;
    }

    function handleOutgoingSubmitButton(event) {
      const pointer = event.type === 'pointerdown';
      if (pointer) discardPointerCapture();
      const button = sendButtonFromEvent(event);
      const isSend = isSendButton(button) && !isDisabledControl(button);
      const composer = isSend ? findComposerContainerNear(button) : null;
      const text = composer ? (deps.freshComposerText?.() ?? textFromComposer(composer)) : '';

      if (pointer) {
        if (!composer || (event.button ?? 0) !== 0 || event.defaultPrevented) return;
        if (deps.captureFreshSubmission?.(text, event)?.skip) {
          resetComposerSnapshot();
          return;
        }
        const draft = normalizeText(text) || recentComposerSnapshotText();
        if (!draft || isCompactionProtocolText(draft)) return;
        // Keep the draft and its transcript position separate until a send claims them.
        const exchange = isAutoSendEnabled() ? createExchange(null) : null;
        if (exchange) exchange.text = draft;
        pointerCapture = {
          button,
          composer,
          pointerId: event.pointerId,
          pointerEvent: event,
          text: draft,
          draftRevision,
          exchange
        };
        return;
      }

      const capture = matchingPointerCapture(button, composer, text, event);
      discardPointerCapture();
      if (!composer) return;
      const input = findComposerInputFromTarget(button);
      if (queueOutgoingPromptSave(text, 'send-button', event, capture)) {
        noteProviderSendActivation('send-button', event, {
          text: text || capture?.text || outgoingExchange?.text,
          composer,
          input
        });
      }
    }

    function handleOutgoingFormSubmit(event) {
      const form = event.target?.nodeType === Node.ELEMENT_NODE ? event.target : null;
      if (!form?.matches?.('form') || (!findComposerContainerNear(form) && form !== findComposerContainer())) return;

      const input = findComposerInputFromTarget(document.activeElement);
      const text = deps.freshComposerText?.() ?? textFromComposer(form, input);
      const composer = findComposerContainerNear(form) || form;
      const capture = matchingPointerCapture(event.submitter, composer, text, event);
      if (!capture) discardPointerCapture();
      if (queueOutgoingPromptSave(text, 'form-submit', event, capture)) {
        noteProviderSendActivation('form-submit', event, {
          text: text || capture?.text || outgoingExchange?.text,
          composer: form,
          input
        });
      }
    }

    function installOutgoingPromptAutoSave() {
      if (outgoingAutoSaveInstalled) return;
      outgoingAutoSaveInstalled = true;

      document.addEventListener('input', handleComposerSnapshotEvent, true);
      document.addEventListener('keyup', handleComposerSnapshotEvent, true);
      document.addEventListener('keydown', handleOutgoingEnter, true);
      document.addEventListener('pointerdown', handleOutgoingSubmitButton, true);
      document.addEventListener('pointerup', handlePointerEnd, true);
      document.addEventListener('pointercancel', handlePointerEnd, true);
      document.defaultView?.addEventListener('blur', discardPointerCapture);
      document.addEventListener('click', handleOutgoingSubmitButton, true);
      document.addEventListener('submit', handleOutgoingFormSubmit, true);
    }

    function clearTransientState() {
      if (outgoingExchange) outgoingExchange.cancelled = true;
      for (const exchange of domExchanges) exchange.cancelled = true;
      domExchanges.length = 0;
      outgoingExchange = null;
      restoredExchange = null;
      discardPointerCapture();
      resetComposerSnapshot();
    }

    function markAssistantContainerReadyForTest(container) {
      const signature = assistantContentSignature(container);
      if (!signature) return false;
      assistantCompletionStates.set(container, {
        signature,
        stableSince: Date.now() - config.assistantReadyForButtonStableMs - 10
      });
      return true;
    }

    function resetForTest() {
      clearTransientState();
      archiveWriteTail = Promise.resolve();
      draftRevision = 0;
      lastEditedDraft = '';
      composerInputRevision = 0;
      outgoingAutoSaveInstalled = false;
    }

    return {
      buildSaveIdempotencyKey,
      hasSaveInProgress: () => savesInProgress > 0,
      armAssistantAutoSave,
      clearTransientState,
      isAssistantMessageReadyForButton,
      waitForAssistantMessageCompletion,
      saveContainer,
      scheduleAssistantAutoSave,
      findRenderedAssistantExchanges,
      rememberComposerSnapshot,
      recentComposerSnapshotText,
      resetComposerSnapshot,
      queueOutgoingPromptSave,
      noteProviderSendActivation,
      scheduleOutgoingDomSaveIfNeeded,
      installOutgoingPromptAutoSave,
      hasVisibleGenerationStopControl,
      markAssistantContainerReadyForTest,
      resetForTest
    };
  }

  return {
    DEFAULTS,
    createAutosaveController
  };
});
