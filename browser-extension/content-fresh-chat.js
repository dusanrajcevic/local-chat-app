(function exposeFreshChatContent(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.LocalChatFreshChatContent = api;
})(globalThis, function createFreshChatContentApi() {
  'use strict';

  const CLEARED_DRAFT_GRACE_MS = 60_000;
  const CONTINUATION_HEADER =
    /^===== BEGIN PREVIOUS CONVERSATION CONTEXT =====\nChat title: [^\n]+\nAI name: [^\n]+\nCreated: [^\n]+\nLast updated: [^\n]+$/m;
  const CONTINUATION_END = '\n===== END PREVIOUS CONVERSATION CONTEXT =====\n';
  const HISTORY_SECTION = /^Quoted historical evidence \(may have been corrected or superseded\):$/m;
  const PIN_SECTION = /^Pinned context:[ \t]*\r?\n[ \t]*\r?\n\[Pinned 1\]/m;

  function normalizeContinuationLayout(text) {
    return text
      .split(/\r?\n/)
      .map((line) => line.trim().replace(/[ \t]+/g, ' '))
      .filter(Boolean)
      .join('\n');
  }

  function continuationIdentity(text, pinnedByteCount) {
    const header = normalizeContinuationLayout(text).match(CONTINUATION_HEADER)?.[0];
    const pinStart = text.search(PIN_SECTION);
    let pinLength = 0;
    if (header && pinStart !== -1 && Number.isSafeInteger(pinnedByteCount) && pinnedByteCount > 0) {
      // The serializer counts exact UTF-8 bytes, including the section separator.
      const bytes = new TextEncoder().encode(text.slice(pinStart));
      pinLength = new TextDecoder().decode(bytes.subarray(0, pinnedByteCount)).replace(/\r\n?/g, '\n').length;
    }
    const normalizedPinStart = pinLength ? text.slice(0, pinStart).replace(/\r\n?/g, '\n').length : 0;
    const evidence = text
      .match(/^Quoted historical evidence \(may have been corrected or superseded\):[\s\S]*?^Retained history \(/m)?.[0]
      .slice(0, -'Retained history ('.length);
    return { header, pinStart: normalizedPinStart, pinLength, evidence };
  }

  function isHistoricalContinuation(text) {
    const layout = normalizeContinuationLayout(text || '');
    return HISTORY_SECTION.test(layout) && CONTINUATION_HEADER.test(layout) && `${layout}\n`.includes(CONTINUATION_END);
  }

  function createFreshChatController(deps) {
    const {
      send,
      composer,
      workflow,
      destinationFor,
      splitRestoredContext,
      turns,
      inferSender,
      extractUserText,
      normalizeText,
      updateSession,
      onFreshChatReady = () => {},
      showToast
    } = deps;
    let restored = null;
    let clearedDraftTimer = null;
    let running = false;
    let retry = null;
    let status = null;
    let sourceHistory = null;

    async function request(action, payload) {
      const result = await send({ type: `FRESH_CHAT_${action}`, payload });
      if (!result?.ok) throw new Error(result?.error || 'The fresh chat transfer is no longer available.');
      return result;
    }

    function removeStatus() {
      status?.remove();
      status = null;
    }

    function showFallback(message, source) {
      removeStatus();
      status = document.createElement('div');
      status.className = 'local-chat-fresh-status';
      const label = document.createElement('span');
      label.setAttribute('role', 'status');
      label.textContent = `${message} Use Load past conversations in an empty new chat.`;
      status.append(label);
      const fallbackPage = location.href;
      const fallbackSessionId = source ? deps.activeSessionId() : null;
      const copySessionId = source && (retry?.sessionId || fallbackSessionId);
      if (copySessionId) {
        const copy = document.createElement('button');
        copy.type = 'button';
        copy.textContent = 'Copy context';
        copy.addEventListener('click', async () => {
          try {
            const response = await send({
              type: 'LOAD_LOCAL_CHAT_EXPORT',
              payload: { sessionId: copySessionId, preview: true }
            });
            if (!response?.ok || !response.text) throw new Error('Could not load continuation context.');
            if (response.context?.pinnedContextCount) {
              const page = location.href;
              if (!(await composer.previewPinnedContinuation(response, 'Copy to clipboard'))) return;
              const current = await send({
                type: 'LOAD_LOCAL_CHAT_EXPORT',
                payload: { sessionId: copySessionId, handoff: response.revision }
              });
              if (!current?.ok || current.revision !== response.revision || location.href !== page) {
                throw new Error('The continuation changed. Review it again.');
              }
            }
            await navigator.clipboard.writeText(response.text);
            showToast('Continuation context copied.');
          } catch (error) {
            showToast(error.message, true);
          }
        });
        const copyWithHistory = document.createElement('button');
        copyWithHistory.type = 'button';
        copyWithHistory.textContent = 'Find history and copy';
        copyWithHistory.addEventListener('click', async () => {
          const checkCurrent = () => {
            if (location.href !== fallbackPage || deps.activeSessionId() !== fallbackSessionId)
              throw new Error('The source conversation or active local session changed.');
          };
          let review;
          try {
            checkCurrent();
            review = await composer.reviewHistoricalContinuation({
              sessionId: copySessionId,
              activeSessionId: fallbackSessionId,
              transfer: 'copy',
              checkCurrent
            });
            if (!review) return;
            const current = await review.validate();
            checkCurrent();
            await navigator.clipboard.writeText(current.text);
            showToast('Continuation context copied.');
          } catch (error) {
            showToast(error.message, true);
          } finally {
            void review?.discard();
          }
        });
        status.append(copy, copyWithHistory);
      }
      const dismiss = document.createElement('button');
      dismiss.type = 'button';
      dismiss.textContent = 'Dismiss';
      dismiss.addEventListener('click', removeStatus);
      status.append(dismiss);
      document.body.append(status);
    }

    async function start(options = {}) {
      if (running) return;
      running = true;
      const sourcePage = location.href;
      let historical;
      let stopWatching;
      try {
        if (!destinationFor(location)) throw new Error('This provider page does not support opening a fresh chat.');
        if (
          options.preferences ||
          !retry ||
          retry.page !== sourcePage ||
          retry.expectedSessionId !== deps.activeSessionId()
        ) {
          retry = null;
          const result = await workflow.startCompaction({ ...options, fresh: true });
          if (!result.ok) return;
          retry = { page: sourcePage, sessionId: result.sessionId, expectedSessionId: result.sourceSessionId };
          if (
            result.noop &&
            !window.confirm('No older exchanges are eligible. Continue in a fresh chat with the current context?')
          ) {
            retry = null;
            return;
          }
        }
        if (sourcePage !== location.href || retry.expectedSessionId !== deps.activeSessionId()) {
          throw new Error('The source conversation or active local session changed.');
        }
        removeStatus();
        const { sessionId, expectedSessionId } = retry;
        const checkCurrent = () => {
          if (sourcePage !== location.href || expectedSessionId !== deps.activeSessionId()) {
            throw new Error('The source conversation or active local session changed.');
          }
        };
        if (options.history) {
          historical = await composer.reviewHistoricalContinuation({
            sessionId,
            activeSessionId: expectedSessionId,
            transfer: 'fresh',
            checkCurrent
          });
          if (!historical) return;
          await historical.validate();
          checkCurrent();
        }
        const prepared = await request('PREPARE', {
          sessionId,
          expectedSessionId,
          ...(historical ? { historical: historical.payload } : {})
        });
        const { revision } = prepared;
        if (
          !historical &&
          prepared.context?.pinnedContextCount &&
          !(await composer.previewPinnedContinuation(prepared))
        )
          return;
        if (historical) {
          sourceHistory = { revision, checkBudget: historical.checkBudget };
          const abort = () => request('SOURCE_ABORT', { revision }).catch(() => {});
          const verifyPage = () => {
            try {
              checkCurrent();
            } catch {
              abort();
            }
          };
          const timer = setInterval(verifyPage, 200);
          window.addEventListener('pagehide', abort, { once: true });
          window.addEventListener('popstate', verifyPage);
          window.navigation?.addEventListener('currententrychange', verifyPage);
          stopWatching = () => {
            clearInterval(timer);
            window.removeEventListener('pagehide', abort);
            window.removeEventListener('popstate', verifyPage);
            window.navigation?.removeEventListener('currententrychange', verifyPage);
          };
        }
        checkCurrent();
        await request('OPEN', { sessionId, expectedSessionId, revision });
        retry = null;
      } catch (error) {
        showFallback(error.message, true);
      } finally {
        sourceHistory = null;
        stopWatching?.();
        void historical?.discard();
        running = false;
      }
    }

    async function verifyHistoricalSource(revision) {
      if (!sourceHistory || sourceHistory.revision !== revision) return { ok: false };
      try {
        await sourceHistory.checkBudget();
        return { ok: true };
      } catch (error) {
        return { ok: false, error: error.message };
      }
    }

    async function receive() {
      const page = location.href;
      if (destinationFor(location) !== page) return;
      try {
        await request('PROBE');
      } catch {
        return;
      }
      // Keep the document usable while waiting for a provider's delayed composer.
      const checkFreshPage = () => {
        if (
          location.href !== page ||
          turns().length ||
          composer.hasVisibleChatMessage() ||
          deps.isGenerating() ||
          deps.hasLoginForm()
        ) {
          throw new Error('Open an empty, signed-in provider chat.');
        }
      };
      const abort = () => {
        request('ABORT').catch(() => {});
      };
      window.addEventListener('pagehide', abort, { once: true });
      try {
        checkFreshPage();
        const input = await composer.waitForComposerInput(undefined, { fresh: true });
        checkFreshPage();
        const container = composer.findComposerContainer({ visibleOnly: true });
        composer.checkContinuationComposer(input, container);
        const result = await request('CLAIM');
        checkFreshPage();
        await composer.replaceComposerWithText(result.text, {
          input,
          budgetTokens: result.context?.budgetTokens,
          allowBudgetAdjustment: false,
          historical: Boolean(result.context?.retrieval),
          hasPins: Boolean(result.context?.pinnedContextCount || result.context?.retrievedExcerptCount),
          checkCurrent: () => {
            checkFreshPage();
            if (composer.freshComposerInput() !== input) throw new Error('The fresh composer changed.');
          },
          validate: () => request('VALIDATE'),
          beforeInsert: () => {
            trackInsertion(result);
          }
        });
        await request('READY');
        restored.ready = true;
        updateSession(result, result.session.id);
        onFreshChatReady({ session: result.session, sessionId: result.session?.id, context: result.context });
        input.focus();
        showToast('Ready to review');
      } catch (error) {
        if (restored) restored.failed = true;
        abort();
        showFallback(error.message, false);
      } finally {
        window.removeEventListener('pagehide', abort);
      }
    }

    function trackInsertion(result, existingConversation = false) {
      const previousTurns = new WeakSet(existingConversation ? turns() : []);
      const insertion = {
        context: result.text.replace(/\r\n?/g, '\n'),
        target: { sessionId: result.session.id, sessionTitle: result.session.title },
        ready: false,
        initialPage: location.href,
        previousTurns,
        hasPins: Boolean(result.context?.pinnedContextCount || result.context?.retrievedExcerptCount),
        identity: continuationIdentity(result.text, result.context?.pinnedContextByteCount),
        existingConversation
      };
      clearTimeout(clearedDraftTimer);
      restored = insertion;
      return (ready) => {
        insertion.ready = ready;
        insertion.failed = !ready;
      };
    }

    function containsRestoredDraft(raw) {
      const text = normalizeText(raw);
      const context = normalizeText(restored.context);
      const submitted = restored.submitted && normalizeText(restored.submitted);
      if (text === context || (submitted && text === submitted)) return true;
      if (text.startsWith(context) && /\s/.test(text.charAt(context.length))) return true;
      if (submitted && text.startsWith(submitted) && /\s/.test(text.charAt(submitted.length))) return true;

      const { header, pinStart, pinLength, evidence } = restored.identity;
      if (evidence && normalizeContinuationLayout(raw).includes(normalizeContinuationLayout(evidence))) return true;
      if (!header) return false;
      const layout = `\n${normalizeContinuationLayout(raw)}\n`;
      const headerIndex = layout.indexOf(`\n${header}\n`);
      if (headerIndex !== -1 && layout.indexOf(CONTINUATION_END, headerIndex + header.length) !== -1) {
        return true;
      }
      // A complete, labeled pin section identifies the draft even if the envelope
      // was edited. A bare copy of note text provides no such evidence.
      if (!pinLength) return false;
      const pins = normalizeContinuationLayout(restored.context.slice(pinStart, pinStart + pinLength));
      return layout.includes(`\n${pins}\n`);
    }

    function observeComposerInput(input) {
      if (!restored || input !== composer.chooseComposerInput()) return;
      const raw = composer.rawComposerText(input);
      if (raw.trim()) {
        if (restored.draftCleared && containsRestoredDraft(raw)) {
          clearTimeout(clearedDraftTimer);
          restored.draftCleared = false;
        }
        return;
      }
      if (restored.draftCleared || (!restored.failed && !restored.ready)) return;
      // A provider may clear and restore the textbox or render a sent turn later.
      // Keep one cleared draft in memory briefly so it can still be recognized.
      restored.draftCleared = true;
      if (!restored.firstTurn) {
        const insertion = restored;
        clearedDraftTimer = setTimeout(() => {
          if (restored !== insertion || !insertion.draftCleared || insertion.firstTurn) return;
          if (containsRestoredDraft(composer.rawComposerText(composer.chooseComposerInput()))) {
            insertion.draftCleared = false;
          } else {
            restored = null;
          }
        }, CLEARED_DRAFT_GRACE_MS);
        clearedDraftTimer?.unref?.();
      }
    }

    function freshComposerText(input = composer.chooseComposerInput()) {
      if (!restored || (restored.firstTurn && !restored.draftCleared)) return undefined;
      return composer.rawComposerText(input);
    }

    function captureSubmission(raw, event) {
      if (!restored) return null;
      if (restored.draftCleared) {
        if (!normalizeText(raw)) return { skip: true };
        if (!containsRestoredDraft(raw)) return null;
        clearTimeout(clearedDraftTimer);
        restored.draftCleared = false;
      }
      const navigated = location.href !== restored.initialPage;
      const wrongSession =
        (restored.hasPins || restored.existingConversation) &&
        restored.ready &&
        deps.activeSessionId() !== restored.target.sessionId;
      if ((navigated || wrongSession) && (!restored.firstTurn || containsRestoredDraft(raw))) {
        event?.preventDefault();
        event?.stopImmediatePropagation();
        showToast(
          'The conversation changed. Clear this draft, then reload context for the intended conversation.',
          true
        );
        return { skip: true };
      }
      if (restored.firstTurn) return null;
      if (restored.submitted) {
        const repeated = normalizeText(raw) === normalizeText(restored.submitted);
        if (repeated || !raw) return { skip: true };
      }
      if (event?.type === 'pointerdown') return { skip: true };
      if (!raw && restored.failed) return { skip: true };
      if (!restored.ready) {
        event?.preventDefault();
        event?.stopImmediatePropagation();
        showToast(
          restored.failed
            ? 'The transfer failed. Clear this draft before using Load past.'
            : 'Wait for the continuation to finish loading.',
          true
        );
        return { skip: true };
      }
      if (!raw) return { skip: true };
      const submitted = raw.replace(/\r\n?/g, '\n');
      const classification = splitRestoredContext(submitted, restored.context);
      let text = classification.text;
      if (classification.status === 'edited') {
        text = window.prompt(
          'The restored context was edited. Enter only the new message to save locally. Leave blank to save only the reply.'
        );
        if (text === null) {
          event?.preventDefault();
          event?.stopImmediatePropagation();
          return { skip: true };
        }
        text = text.trim();
      }
      restored.submitted = submitted;
      restored.capture = { text, target: restored.target };
      return restored.capture;
    }

    function firstUserTurn() {
      return turns().find((turn) => inferSender(turn) === 'me' && !restored.previousTurns.has(turn));
    }

    function takeFreshSubmission() {
      if (!restored?.capture) return null;
      const first = firstUserTurn();
      const text = first && extractUserText(first);
      if (
        !text ||
        ((restored.existingConversation || restored.hasPins) &&
          normalizeText(text) !== normalizeText(restored.submitted))
      ) {
        return null;
      }
      restored.firstTurn = first;
      restored.firstText = text;
      const capture = restored.capture;
      restored.capture = null;
      return capture;
    }

    function isRestoredTurn(container, sender) {
      if (!restored || (sender && sender !== 'me')) return false;
      const first = firstUserTurn();
      if (!first || !(first.contains(container) || container.contains(first))) return false;
      const text = extractUserText(first);
      return (
        first === restored.firstTurn ||
        Boolean(restored.firstText && restored.firstText === text) ||
        containsRestoredDraft(text)
      );
    }

    return {
      start,
      receive,
      verifyHistoricalSource,
      trackInsertion,
      observeComposerInput,
      freshComposerText,
      captureSubmission,
      takeFreshSubmission,
      isRestoredTurn,
      hasProtectedDraft: () => Boolean(restored && (!restored.firstTurn || restored.draftCleared)),
      isRunning: () => running
    };
  }

  return { createFreshChatController, isHistoricalContinuation };
});
