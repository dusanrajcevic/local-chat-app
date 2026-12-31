(function exposeFreshChatContent(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.LocalChatFreshChatContent = api;
})(globalThis, function createFreshChatContentApi() {
  'use strict';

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
    let running = false;
    let retry = null;
    let status = null;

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
      const copySessionId = source && (retry?.sessionId || deps.activeSessionId());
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
        status.append(copy);
      }
      const dismiss = document.createElement('button');
      dismiss.type = 'button';
      dismiss.textContent = 'Dismiss';
      dismiss.addEventListener('click', removeStatus);
      status.append(dismiss);
      document.body.append(status);
    }

    async function start() {
      if (running) return;
      running = true;
      const sourcePage = location.href;
      try {
        if (!destinationFor(location)) throw new Error('This provider page does not support opening a fresh chat.');
        if (!retry || retry.page !== sourcePage || retry.expectedSessionId !== deps.activeSessionId()) {
          retry = null;
          const result = await workflow.startCompaction({ fresh: true });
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
        const prepared = await request('PREPARE', { sessionId, expectedSessionId });
        const { revision } = prepared;
        if (prepared.context?.pinnedContextCount && !(await composer.previewPinnedContinuation(prepared))) return;
        if (sourcePage !== location.href || expectedSessionId !== deps.activeSessionId()) {
          throw new Error('The source conversation or active local session changed.');
        }
        await request('OPEN', { sessionId, expectedSessionId, revision });
        retry = null;
      } catch (error) {
        showFallback(error.message, true);
      } finally {
        running = false;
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
          hasPins: Boolean(result.context?.pinnedContextCount),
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
        hasPins: Boolean(result.context?.pinnedContextCount),
        existingConversation
      };
      restored = insertion;
      return (ready) => {
        insertion.ready = ready;
        insertion.failed = !ready;
      };
    }

    function observeComposerInput(input) {
      if (!restored || input !== composer.chooseComposerInput() || composer.rawComposerText(input).trim()) return;
      if (restored.failed || restored.ready) {
        // A provider can clear the composer before its submitted turn renders.
        // Keep that capture pending, but release the cleared draft.
        if (restored.submitted) restored.draftCleared = true;
        else restored = null;
      }
    }

    function freshComposerText(input = composer.chooseComposerInput()) {
      if (!restored || restored.draftCleared || restored.firstTurn) return undefined;
      return composer.rawComposerText(input);
    }

    function captureSubmission(raw, event) {
      if (!restored) return null;
      if (restored.draftCleared) return null;
      const navigated = location.href !== restored.initialPage;
      const wrongSession =
        (restored.hasPins || restored.existingConversation) &&
        restored.ready &&
        deps.activeSessionId() !== restored.target.sessionId;
      const retainedAfterSend =
        restored.firstTurn &&
        (normalizeText(raw) === normalizeText(restored.submitted) ||
          normalizeText(raw).startsWith(normalizeText(restored.context)));
      if ((navigated || wrongSession) && (!restored.firstTurn || retainedAfterSend)) {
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
      if (!raw && restored.failed) {
        restored = null;
        return { skip: true };
      }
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
        normalizeText(text).startsWith(normalizeText(restored.context))
      );
    }

    return {
      start,
      receive,
      trackInsertion,
      observeComposerInput,
      freshComposerText,
      captureSubmission,
      takeFreshSubmission,
      isRestoredTurn,
      isRunning: () => running
    };
  }

  return { createFreshChatController };
});
