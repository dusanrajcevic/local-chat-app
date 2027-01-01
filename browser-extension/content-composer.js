(function exposeLocalChatContentComposer(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.LocalChatContentComposer = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createLocalChatContentComposer() {
  'use strict';

  const CHATGPT_COMPOSER_SELECTOR =
    '[data-composer-body], [data-composer-surface="true"], form[data-chatgpt-composer], [data-testid="composer"]';

  const DEFAULTS = Object.freeze({
    clipboardCaptureTimeoutMs: 900,
    clipboardCapturePollMs: 80,
    pastedAttachmentWatchMs: 5000,
    pastedAttachmentPollMs: 180,
    composerReadyTimeoutMs: 15000,
    composerReadyPollMs: 150,
    modalSearchDebounceMs: 260,
    composerClearSettleMs: 180,
    continuationSettleMs: 350,
    contextBudgetTokens: 128000
  });
  const CONTINUATION_ESTIMATOR_ID = 'utf8-bytes-divided-by-4-v1';
  const CONTEXT_BUDGET_MODAL_ID = 'local-chat-context-budget-modal';

  function createComposerController(deps = {}, options = {}) {
    const config = { ...DEFAULTS, ...options };
    const markers = deps.markers || {};
    const EXT_MARKER = markers.EXT_MARKER || 'data-local-chat-save';
    const NEW_SESSION_MARKER = markers.NEW_SESSION_MARKER || 'data-local-chat-new-session';
    const LOAD_PAST_MARKER = markers.LOAD_PAST_MARKER || 'data-local-chat-load-past';
    const TOP_PIN_SELECT_MARKER = markers.TOP_PIN_SELECT_MARKER || 'data-local-chat-top-pin-select';
    const AUTO_SEND_TOGGLE_MARKER = markers.AUTO_SEND_TOGGLE_MARKER || 'data-local-chat-auto-send';
    const LOCAL_SIDEBAR_MARKER = markers.LOCAL_SIDEBAR_MARKER || 'data-local-chat-sidebar';
    const LOAD_PAST_MODAL_ID = markers.LOAD_PAST_MODAL_ID || 'local-chat-load-past-modal';

    const normalizeText =
      deps.normalizeText ||
      ((value) =>
        String(value || '')
          .trim()
          .replace(/\s+/g, ' '));
    const isVisibleElement =
      deps.isVisibleElement ||
      ((element) => {
        const rect = element?.getBoundingClientRect?.();
        return Boolean(rect && rect.width > 0 && rect.height > 0);
      });
    const escapeHtml =
      deps.escapeHtml ||
      ((value) =>
        String(value ?? '').replace(
          /[&<>"']/g,
          (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]
        ));
    const formatLocalDate = deps.formatLocalDate || ((value) => String(value || ''));
    const sleep = deps.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    const shouldExposeLocalChatUi = deps.shouldExposeLocalChatUi || (() => true);
    const showToast = deps.showToast || (() => {});
    const resetComposerSnapshot = deps.resetComposerSnapshot || (() => {});
    const providerInfo = deps.providerInfo || (() => ({ name: 'AI Chat', key: 'unknown' }));
    const getSidebarData = deps.getSidebarData || (() => ({ folders: [], sessions: [], activeSessionId: null }));
    const getActiveLocalSidebarSession = deps.getActiveLocalSidebarSession || (() => null);
    const setActiveSessionFromExport = deps.setActiveSessionFromExport || (() => {});
    const requestLocalSidebarData =
      deps.requestLocalSidebarData || (() => Promise.resolve({ folders: [], sessions: [], activeSessionId: null }));
    const scheduleLocalSidebarRefresh = deps.scheduleLocalSidebarRefresh || (() => {});
    const isLocalPinSelectElement = deps.isLocalPinSelectElement || (() => false);
    const markLocalPinSelectInteraction = deps.markLocalPinSelectInteraction || (() => {});
    const isLocalPinSelectInteracting = deps.isLocalPinSelectInteracting || (() => false);
    const handleLocalPinSelectInteractionEvent = deps.handleLocalPinSelectInteractionEvent || (() => {});
    const handleLocalSidebarChange = deps.handleLocalSidebarChange || (() => {});
    const chromeApi = deps.chromeApi || (typeof chrome !== 'undefined' ? chrome : null);
    const requestContextBudgetAdjustment = deps.requestContextBudgetAdjustment || null;
    let contextBudgetAdjusted = false;
    let currentLoad = null;
    let dismissLoadModal = null;
    let cancelBudget = null;
    let cancelPreview = null;

    function previewPinnedContinuation(result, action = 'Continue') {
      if (!result.context?.pinnedContextCount) return Promise.resolve(true);
      cancelPreview?.();
      return new Promise((resolve) => {
        const opener = document.activeElement;
        const host = document.createElement('div');
        host.setAttribute('data-local-chat-pin-preview', '');
        // Keep the preview outside the provider's readable DOM until the user approves insertion.
        const shadow = host.attachShadow({ mode: 'closed' });
        const dialog = document.createElement('dialog');
        dialog.setAttribute('aria-labelledby', 'preview-heading');
        dialog.style.cssText =
          'width:min(42rem,90vw);max-height:85vh;padding:1rem;color-scheme:light dark;font:14px system-ui';
        const title = document.createElement('h2');
        title.id = 'preview-heading';
        title.textContent =
          action === 'Continue' ? `Preview continuation for ${providerInfo().name}` : 'Preview continuation';
        const hint = document.createElement('p');
        hint.textContent =
          action === 'Continue'
            ? 'Continuing places this text in the provider’s composer. Send it yourself when ready.'
            : 'Review the exact text before copying.';
        const content = document.createElement('pre');
        content.tabIndex = 0;
        content.setAttribute('aria-label', 'Exact continuation text');
        content.style.cssText = 'white-space:pre-wrap;overflow-wrap:anywhere;max-height:50vh;overflow:auto';
        content.textContent = result.text;
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.autofocus = true;
        cancel.textContent = 'Cancel';
        const approve = document.createElement('button');
        approve.type = 'button';
        approve.textContent = action;
        function finish(accepted) {
          cancelPreview = null;
          window.removeEventListener('pagehide', abort);
          host.remove();
          if (opener?.isConnected) opener.focus();
          resolve(accepted);
        }
        const abort = () => finish(false);
        cancelPreview = abort;
        cancel.addEventListener('click', abort);
        approve.addEventListener('click', () => finish(true));
        dialog.addEventListener('cancel', (event) => {
          event.preventDefault();
          abort();
        });
        window.addEventListener('pagehide', abort, { once: true });
        dialog.append(title, hint, content, cancel, approve);
        shadow.append(dialog);
        document.body.append(host);
        dialog.showModal();
      });
    }

    function extensionChrome() {
      if (!chromeApi?.runtime?.sendMessage) throw new Error('Browser extension APIs are unavailable.');
      return chromeApi;
    }

    function isExtensionOwnedElement(element) {
      return Boolean(
        element?.closest?.(`
      [${EXT_MARKER}],
      [${NEW_SESSION_MARKER}],
      [${LOAD_PAST_MARKER}],
      [${TOP_PIN_SELECT_MARKER}],
      [${AUTO_SEND_TOGGLE_MARKER}],
      [${LOCAL_SIDEBAR_MARKER}],
      #${LOAD_PAST_MODAL_ID},
      #${CONTEXT_BUDGET_MODAL_ID}
    `)
      );
    }

    function isDisabledControl(element) {
      if (!element || element.nodeType !== Node.ELEMENT_NODE) return true;
      return Boolean(
        element.disabled ||
        element.getAttribute('aria-disabled') === 'true' ||
        element.getAttribute('disabled') !== null ||
        element.closest?.('[aria-disabled="true"], [disabled]')
      );
    }

    function isLikelyComposerInput(input) {
      if (!input || input.nodeType !== Node.ELEMENT_NODE) return false;
      if (!document.documentElement.contains(input)) return false;
      if (isExtensionOwnedElement(input)) return false;

      const tag = input.tagName?.toLowerCase();
      const editable =
        tag === 'textarea' ||
        tag === 'input' ||
        input.isContentEditable ||
        input.getAttribute('contenteditable') === 'true';
      if (!editable) return false;
      if (isDisabledControl(input)) return false;

      const label = [
        input.id,
        input.getAttribute('aria-label'),
        input.getAttribute('aria-placeholder'),
        input.getAttribute('placeholder'),
        input.getAttribute('data-testid'),
        input.getAttribute('role'),
        input.getAttribute('name')
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();

      // Settings search and profile fields can also be textboxes in forms.
      if (providerInfo().key === 'chatgpt') {
        if (input.closest('aside, nav, [role="search"], [role="searchbox"]')) return false;
        return Boolean(
          input.closest(CHATGPT_COMPOSER_SELECTOR) ||
          /prompt-textarea|chatgpt-composer|message chatgpt|ask chatgpt/.test(label)
        );
      }

      if (/prompt|composer|message|ask|textbox/.test(label)) return true;
      if (input.closest?.('form')) return true;

      // Keep a broad fallback for AI sites that expose an unlabeled contenteditable
      // composer. Long local transcripts should still be clearable after paste.
      if (input.closest?.('main, [role="main"], form, [data-testid*="composer" i], [class*="composer" i]')) return true;

      const currentText =
        tag === 'textarea' || tag === 'input'
          ? String(input.value || '')
          : String(input.innerText || input.textContent || '');
      return currentText.trim().length < 2000;
    }

    function isVisibleComposerInput(input) {
      if (!isVisibleElement(input) || input.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
      if (input.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) === false) return false;
      const rect = input.getBoundingClientRect();
      return rect.bottom > 0 && rect.right > 0 && rect.top < window.innerHeight && rect.left < window.innerWidth;
    }

    function findComposerContainer({ visibleOnly = false } = {}) {
      const chatGpt = providerInfo().key === 'chatgpt';
      if (chatGpt && [location.pathname, location.hash].some((part) => /^[/#]settings(?:[/?#]|$)/i.test(part)))
        return null;
      const inputs = composerInputs(document, { visibleOnly });

      for (const input of inputs.reverse()) {
        if (chatGpt && visibleOnly) {
          return input.closest(CHATGPT_COMPOSER_SELECTOR) || input.closest('form') || input.parentElement;
        }
        let node = input;
        let depth = 0;
        const fallback = input.closest?.('form') || input.parentElement || null;

        while (node && node !== document.body && depth < 10) {
          if (node.nodeType === Node.ELEMENT_NODE) {
            const buttons = node.querySelectorAll?.('button, [role="button"], input[type="file"]');
            const hasUsefulButtons = buttons && buttons.length > 0;
            if (hasUsefulButtons) return node;
          }

          node = node.parentElement;
          depth += 1;
        }

        if (fallback) return fallback;
      }

      return null;
    }

    function isFileAttachButton(button, composer) {
      if (!button || button.nodeType !== Node.ELEMENT_NODE) return false;
      if (
        button.hasAttribute(EXT_MARKER) ||
        button.hasAttribute(NEW_SESSION_MARKER) ||
        button.hasAttribute(LOAD_PAST_MARKER) ||
        button.hasAttribute(TOP_PIN_SELECT_MARKER) ||
        button.hasAttribute(AUTO_SEND_TOGGLE_MARKER) ||
        button.closest?.(`[${LOAD_PAST_MARKER}], [${LOCAL_SIDEBAR_MARKER}]`)
      )
        return false;
      if (!composer?.contains(button)) return false;

      const label = [
        button.getAttribute('aria-label'),
        button.getAttribute('title'),
        button.getAttribute('data-testid'),
        button.textContent
      ]
        .filter(Boolean)
        .join(' ')
        .trim()
        .toLowerCase();

      if (button.matches?.('input[type="file"]')) return true;
      if (button.querySelector?.('input[type="file"]')) return true;
      if (/(attach|upload|file|files|photo|image|add photos|add files)/i.test(label)) return true;

      const compactPlusButton =
        (button.textContent || '').trim() === '+' &&
        button.getBoundingClientRect().width <= 54 &&
        button.getBoundingClientRect().height <= 54;

      return compactPlusButton && !label.includes('new chat') && !label.includes('copy');
    }

    function findAttachButton() {
      const composer = findComposerContainer();
      if (!composer) return null;

      const candidates = Array.from(composer.querySelectorAll('button, [role="button"], input[type="file"]')).filter(
        (button) => isVisibleElement(button) && isFileAttachButton(button, composer)
      );

      return candidates[0] || null;
    }

    function removeLoadPastButtons() {
      if (typeof document === 'undefined') return;
      document.querySelectorAll(`[${LOAD_PAST_MARKER}]`).forEach((button) => button.remove());
    }

    function setNativeValue(element, value) {
      const tag = element.tagName?.toLowerCase();
      const property = tag === 'textarea' || tag === 'input' ? 'value' : 'textContent';
      const prototype = Object.getPrototypeOf(element);
      const descriptor = Object.getOwnPropertyDescriptor(prototype, property);
      const ownDescriptor = Object.getOwnPropertyDescriptor(element, property);
      const setter = descriptor?.set || ownDescriptor?.set;

      if (setter) setter.call(element, value);
      else element[property] = value;
    }

    function dispatchComposerInputEvents(input, text) {
      try {
        input.dispatchEvent(
          new InputEvent('beforeinput', {
            bubbles: true,
            cancelable: true,
            inputType: 'insertText',
            data: text
          })
        );
      } catch {}

      try {
        input.dispatchEvent(
          new InputEvent('input', {
            bubbles: true,
            inputType: 'insertText',
            data: text
          })
        );
      } catch {
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }

      input.dispatchEvent(new Event('change', { bubbles: true }));
    }

    function clearComposerInput(input) {
      if (!input) return false;

      const tag = input.tagName?.toLowerCase();
      input.focus();

      if (tag === 'textarea' || tag === 'input') {
        setNativeValue(input, '');
        try {
          input.setSelectionRange(0, 0);
        } catch {}
      } else {
        try {
          input.innerHTML = '';
        } catch {
          setNativeValue(input, '');
        }
      }

      try {
        input.dispatchEvent(
          new InputEvent('input', {
            bubbles: true,
            inputType: 'deleteContentBackward',
            data: null
          })
        );
      } catch {
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }

      input.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }

    function elementLooksLikePastedTextAttachment(element) {
      if (!element || element.nodeType !== Node.ELEMENT_NODE || !isVisibleElement(element)) return false;

      const label = [
        element.getAttribute('aria-label'),
        element.getAttribute('title'),
        element.getAttribute('data-testid'),
        element.textContent
      ]
        .filter(Boolean)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();

      if (!label || label.length > 800) return false;

      return Boolean(
        label.includes('pasted text') ||
        label.includes('too long to show') ||
        (label.includes('pasted') && label.includes('attachment')) ||
        (label.includes('pasted') && label.includes('.txt')) ||
        (label.includes('text') && label.includes('attachment') && label.includes('remove'))
      );
    }

    function composerAttachmentRoots(composer = findComposerContainer({ visibleOnly: true })) {
      const root = composer?.closest('form') || composer;
      if (!root || root === document.body || root === document.documentElement) return [];
      return [root];
    }

    function composerAttachments(composer) {
      const selector = [
        'input[type="file"]',
        '[data-attachment]',
        '[data-file-id]',
        '[data-uploading="true"]',
        '[data-testid*="attachment" i]',
        '[data-testid*="file-preview" i]',
        '[aria-label*="remove" i]',
        '[title*="remove" i]',
        '[aria-label*="pasted text" i]',
        '[title*="pasted text" i]',
        'img',
        'progress',
        '[role="progressbar"]',
        '[aria-busy="true"]'
      ].join(',');
      return composerAttachmentRoots(composer).flatMap((root) =>
        Array.from(root.querySelectorAll(selector)).filter((element) => {
          if (isExtensionOwnedElement(element) || element.closest('article, [data-message-author-role]')) return false;
          if (element.matches('input[type="file"]')) return Boolean(element.files?.length);
          if (element.matches('button[aria-label^="Attach" i], button[aria-label^="Add" i]')) return false;
          return (
            isVisibleElement(element) || element.matches('[data-file-id], [data-uploading="true"], [aria-busy="true"]')
          );
        })
      );
    }

    function hasPastedTextAttachment(composer) {
      return composerAttachments(composer).some(elementLooksLikePastedTextAttachment);
    }

    function elementHasPastedTextAttachmentNearby(element, composer = null) {
      let node = element?.nodeType === Node.ELEMENT_NODE ? element : element?.parentElement;
      let depth = 0;

      while (node && node !== document.body && node !== document.documentElement && depth < 7) {
        if (elementLooksLikePastedTextAttachment(node)) return true;
        if (composer && node === composer) break;
        node = node.parentElement;
        depth += 1;
      }

      return false;
    }

    function isAttachmentRemoveButton(button, composer = null) {
      if (!button || button.nodeType !== Node.ELEMENT_NODE) return false;
      if (!button.matches?.('button, [role="button"]')) return false;
      if (!isVisibleElement(button)) return false;
      if (
        button.closest?.(
          `[${EXT_MARKER}], [${LOAD_PAST_MARKER}], [${TOP_PIN_SELECT_MARKER}], [${AUTO_SEND_TOGGLE_MARKER}], [${LOCAL_SIDEBAR_MARKER}], #${LOAD_PAST_MODAL_ID}, #${CONTEXT_BUDGET_MODAL_ID}`
        )
      )
        return false;

      const label = [
        button.getAttribute('aria-label'),
        button.getAttribute('title'),
        button.getAttribute('data-testid'),
        button.textContent
      ]
        .filter(Boolean)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();

      if (!/(remove|delete|dismiss|close|clear|x)/i.test(label)) return false;
      return (
        elementHasPastedTextAttachmentNearby(button, composer) ||
        elementLooksLikePastedTextAttachment(button) ||
        elementLooksLikePastedTextAttachment(button.parentElement)
      );
    }

    async function removePastedTextAttachmentsNearComposer(composer = null) {
      const roots = composerAttachmentRoots(composer);
      let removed = false;

      for (const root of roots) {
        const buttons = Array.from(root.querySelectorAll?.('button, [role="button"]') || []).filter((button) =>
          isAttachmentRemoveButton(button, root)
        );

        for (const button of buttons) {
          try {
            button.click();
            removed = true;
            await sleep(80);
          } catch {}
        }
      }

      return removed;
    }

    async function waitForComposerInput(timeoutMs = config.composerReadyTimeoutMs, { fresh = false } = {}) {
      const startedAt = Date.now();

      while (Date.now() - startedAt < timeoutMs) {
        const input = fresh ? freshComposerInput() : chooseComposerInput();
        if (input && document.documentElement.contains(input) && isLikelyComposerInput(input)) {
          return input;
        }
        await sleep(config.composerReadyPollMs);
      }

      return null;
    }

    async function clearComposerForLocalChatLoad(input = null) {
      let targetInput = input && document.documentElement.contains(input) ? input : await waitForComposerInput();
      if (!targetInput) throw new Error('Could not find the message textbox.');

      let composer = findComposerContainerNear(targetInput) || findComposerContainer();
      const clearInputs = () => {
        const inputs = composerInputs(composer);
        if (inputs.length) {
          inputs.forEach(clearComposerInput);
        } else if (targetInput && document.documentElement.contains(targetInput)) {
          clearComposerInput(targetInput);
        }
      };

      clearInputs();
      await removePastedTextAttachmentsNearComposer(composer);
      await sleep(config.composerClearSettleMs);

      targetInput = (await waitForComposerInput(3000)) || targetInput;
      composer = findComposerContainerNear(targetInput) || findComposerContainer() || composer;
      clearInputs();

      resetComposerSnapshot();
      return targetInput;
    }

    function checkCompactionComposer(expected = '') {
      const composer = findComposerContainer({ visibleOnly: true });
      const inputs = composerInputs(composer, { visibleOnly: true });
      if (inputs.length !== 1 || inputs[0].readOnly || isDisabledControl(inputs[0])) {
        throw new Error('Open an idle provider composer before compacting.');
      }
      if (composerAttachments(composer).length) {
        throw new Error('Remove composer attachments before compacting.');
      }
      const input = inputs[0];
      const value = input.value ?? input.innerText ?? input.textContent;
      const empty = input.value === undefined ? !input.textContent.trim() : !value;
      if (expected ? value !== expected : !empty) {
        throw new Error(
          expected ? 'The composer changed. Compaction was not sent.' : 'Save or clear your draft before compacting.'
        );
      }
      return input;
    }

    function insertCompactionPrompt(prompt, { automatic = false } = {}) {
      // Compaction sends a prompt and must avoid paste-to-attachment conversion.
      const input = checkCompactionComposer();
      if (!automatic) input.focus();
      if (input !== checkCompactionComposer()) throw new Error('The composer changed.');
      if (automatic || !input.isContentEditable || !document.execCommand?.('insertText', false, prompt)) {
        setNativeValue(input, prompt);
        dispatchComposerInputEvents(input, prompt);
      }
      return () => {
        if (input.isConnected && (input.value ?? input.innerText ?? input.textContent) === prompt)
          clearComposerInput(input);
      };
    }

    function normalizeBudgetTokens(value) {
      const budget = value === undefined || value === null ? config.contextBudgetTokens : value;
      if (!Number.isInteger(budget) || budget <= 0) {
        throw new RangeError('Continuation context budget tokens must be a positive integer.');
      }
      return budget;
    }

    function utf8ByteLength(value) {
      const text = String(value ?? '');
      let bytes = 0;
      for (let index = 0; index < text.length; index += 1) {
        const code = text.charCodeAt(index);
        if (code < 0x80) {
          bytes += 1;
        } else if (code < 0x800) {
          bytes += 2;
        } else if (
          code >= 0xd800 &&
          code <= 0xdbff &&
          index + 1 < text.length &&
          text.charCodeAt(index + 1) >= 0xdc00 &&
          text.charCodeAt(index + 1) <= 0xdfff
        ) {
          bytes += 4;
          index += 1;
        } else {
          bytes += 3;
        }
      }
      return bytes;
    }

    function measureSerializedContext(text, { budgetTokens } = {}) {
      const normalizedBudget = normalizeBudgetTokens(budgetTokens);
      const value = String(text ?? '');
      const byteCount = utf8ByteLength(value);
      const estimatedTokens = byteCount > 0 ? Math.max(1, Math.ceil(byteCount / 4)) : 0;
      return {
        estimator: CONTINUATION_ESTIMATOR_ID,
        characterCount: value.length,
        byteCount,
        estimatedTokens,
        budgetTokens: normalizedBudget,
        fitsBudget: estimatedTokens <= normalizedBudget,
        overByTokens: Math.max(0, estimatedTokens - normalizedBudget)
      };
    }

    function openContextBudgetDialog({ measurement }) {
      return new Promise((resolve) => {
        if (typeof document === 'undefined' || !document.body) {
          resolve(null);
          return;
        }
        cancelBudget?.();
        const previousFocus = document.activeElement;
        const suggested = Math.max(measurement.estimatedTokens, measurement.budgetTokens);
        const overlay = document.createElement('div');
        overlay.id = CONTEXT_BUDGET_MODAL_ID;
        overlay.className = 'local-chat-modal-backdrop';
        overlay.dataset.localChatProvider = providerInfo().key || 'unknown';
        overlay.innerHTML = `
      <div class="local-chat-modal-card local-chat-modal-card--compact" role="dialog" aria-modal="true" aria-labelledby="localChatContextBudgetTitle" aria-describedby="localChatContextBudgetDescription">
        <div class="local-chat-modal-header">
          <div>
            <div class="local-chat-modal-eyebrow">Local Chat</div>
            <h2 id="localChatContextBudgetTitle">Context is too large</h2>
            <p id="localChatContextBudgetDescription">This conversation context is about ${escapeHtml(measurement.estimatedTokens)} estimated tokens. The current budget is ${escapeHtml(measurement.budgetTokens)} tokens. Nothing was inserted, and your draft is unchanged. Raise the budget to load the full context; no required content is dropped.</p>
          </div>
          <button type="button" class="local-chat-modal-close" aria-label="Close">×</button>
        </div>
        <div class="local-chat-modal-form">
          <label class="local-chat-modal-eyebrow" for="localChatContextBudgetInput">Context budget in tokens</label>
          <input id="localChatContextBudgetInput" class="local-chat-modal-input" type="number" min="1" step="1000" inputmode="numeric" value="${escapeHtml(suggested)}" />
          <div class="local-chat-modal-error" data-local-chat-budget-error role="alert"></div>
          <div class="local-chat-modal-actions">
            <button type="button" class="local-chat-modal-button" data-local-chat-dialog-cancel>Cancel</button>
            <button type="button" class="local-chat-modal-button local-chat-modal-button--primary" data-local-chat-dialog-submit>Load full context</button>
          </div>
        </div>
      </div>
    `;

        const input = overlay.querySelector('#localChatContextBudgetInput');
        const errorEl = overlay.querySelector('[data-local-chat-budget-error]');
        let settled = false;
        const cleanup = (value) => {
          if (settled) return;
          settled = true;
          cancelBudget = null;
          document.removeEventListener('keydown', onKeyDown, true);
          overlay.remove();
          if (previousFocus?.focus && document.documentElement.contains(previousFocus)) {
            try {
              previousFocus.focus();
            } catch {}
          }
          resolve(value);
        };
        cancelBudget = () => cleanup(null);
        const submit = () => {
          const value = Number(input.value);
          if (!Number.isInteger(value) || value <= 0) {
            errorEl.textContent = 'Enter a positive whole number of tokens.';
            input.focus();
            return;
          }
          if (value < measurement.estimatedTokens) {
            errorEl.textContent = `The budget must be at least ${measurement.estimatedTokens} estimated tokens for this context.`;
            input.focus();
            return;
          }
          cleanup(value);
        };
        const onKeyDown = (event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            cleanup(null);
            return;
          }
          if (event.key !== 'Tab') return;
          const focusable = Array.from(
            overlay.querySelectorAll('button, input, select, textarea, a[href], [tabindex]:not([tabindex="-1"])')
          ).filter((element) => !element.disabled && element.tabIndex !== -1);
          if (!focusable.length) return;
          const first = focusable[0];
          const last = focusable[focusable.length - 1];
          if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last.focus();
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first.focus();
          }
        };

        overlay.addEventListener('click', (event) => {
          if (
            event.target === overlay ||
            event.target.closest?.('[data-local-chat-dialog-cancel], .local-chat-modal-header .local-chat-modal-close')
          ) {
            cleanup(null);
          }
          if (event.target.closest?.('[data-local-chat-dialog-submit]')) submit();
        });
        input.addEventListener('keydown', (event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            submit();
          }
        });

        document.addEventListener('keydown', onKeyDown, true);
        document.body.appendChild(overlay);
        input.focus();
        input.select?.();
      });
    }

    async function ensureSerializedContextFits(text, options = {}) {
      let requestedBudget = options.budgetTokens;
      if (
        contextBudgetAdjusted &&
        (requestedBudget === undefined || requestedBudget === null || config.contextBudgetTokens > requestedBudget)
      ) {
        requestedBudget = config.contextBudgetTokens;
      }
      const providerBudget = options.hasPins ? await deps.getContinuationBudget?.() : null;
      if (Number.isInteger(providerBudget)) {
        requestedBudget = providerBudget;
      }
      let budgetTokens = normalizeBudgetTokens(requestedBudget);
      let measurement = measureSerializedContext(text, { budgetTokens });
      if (measurement.fitsBudget) return measurement;
      if (Number.isInteger(providerBudget) && measurement.estimatedTokens > providerBudget) {
        throw new Error(
          `The continuation needs about ${measurement.estimatedTokens} tokens. The configured provider budget after reply reserve is ${providerBudget}. Remove pins or adjust Context settings.`
        );
      }
      if (options.allowBudgetAdjustment === false) {
        throw new Error(
          'The continuation exceeds the context budget. Remove pins or adjust the continuation budget in Load past.'
        );
      }

      const adjusted = requestContextBudgetAdjustment
        ? await requestContextBudgetAdjustment({ measurement, text })
        : await openContextBudgetDialog({ measurement });
      if (adjusted === null || adjusted === undefined) {
        throw new Error(
          `This conversation context is too large to load: about ${measurement.estimatedTokens} estimated tokens, above the ${measurement.budgetTokens}-token budget. Nothing was inserted and your draft is unchanged.`
        );
      }

      budgetTokens = normalizeBudgetTokens(adjusted);
      measurement = measureSerializedContext(text, { budgetTokens });
      if (!measurement.fitsBudget) {
        throw new Error(
          `This conversation context is still too large: about ${measurement.estimatedTokens} estimated tokens, above the ${measurement.budgetTokens}-token budget. Nothing was inserted and your draft is unchanged.`
        );
      }
      config.contextBudgetTokens = budgetTokens;
      contextBudgetAdjusted = true;
      return measurement;
    }

    function rawComposerText(input) {
      if (!input) return '';
      const tag = input.tagName?.toLowerCase();
      if (tag === 'textarea' || tag === 'input') return String(input.value || '');
      return String(input.innerText ?? input.textContent ?? '');
    }

    function freshComposerInput() {
      const inputs = composerInputs(document, { visibleOnly: true });
      if (inputs.length > 1) throw new Error('The fresh page has more than one possible composer.');
      if (!inputs.length || inputs[0].readOnly || inputs[0].closest('[aria-readonly="true"], [aria-busy="true"]'))
        return null;
      return inputs[0];
    }

    function checkContinuationComposer(input, composer, inserted = false) {
      const inputs = composerInputs(composer, { visibleOnly: true });
      if (
        !composer ||
        composer !== findComposerContainer({ visibleOnly: true }) ||
        inputs.length !== 1 ||
        inputs[0] !== input ||
        input.readOnly ||
        isDisabledControl(input) ||
        input.closest('[aria-readonly="true"], [aria-busy="true"]')
      ) {
        throw new Error('The composer changed or is not ready. Open an idle textbox and try again.');
      }
      if (composerAttachments(composer).length) {
        throw new Error(
          inserted
            ? 'An attachment appeared during insertion. Check the textbox and attachments before sending.'
            : 'Resolve composer attachments and pending uploads before loading a conversation.'
        );
      }
      if (!inserted && (input.value ?? input.textContent)) {
        throw new Error('The composer already has a draft. Clear it before loading a local conversation.');
      }
    }

    async function replaceComposerWithText(text, options = {}) {
      // Explicit deletion is the only caller allowed to clear the composer.
      if (text === '') {
        await clearComposerForLocalChatLoad();
        return true;
      }
      if (typeof text !== 'string' || !text.trim()) throw new Error('The continuation export is empty.');
      const input = options.input || (await waitForComposerInput());
      options.checkCurrent?.();
      const composer = findComposerContainer({ visibleOnly: true });
      checkContinuationComposer(input, composer);
      await ensureSerializedContextFits(text, options);
      await sleep(config.composerClearSettleMs);
      if (!options.historical) await options.validate?.();
      const checkEmpty = () => {
        options.checkCurrent?.();
        checkContinuationComposer(input, composer);
      };
      checkEmpty();
      input.focus();
      if (options.hasPins) {
        // Validation and focus can outlast a provider, model or settings change.
        await ensureSerializedContextFits(text, { ...options, allowBudgetAdjustment: false });
      }
      if (options.historical) await options.validate?.();
      checkEmpty();
      if (document.activeElement !== input) throw new Error('Could not focus the composer.');
      options.beforeInsert?.();
      insertContinuation(input, text, checkEmpty);
      // Controlled editors may truncate, rerender or convert the paste after the input event.
      await sleep(config.continuationSettleMs);
      if (options.hasPins) await options.validate?.();
      options.checkCurrent?.();
      checkContinuationComposer(input, composer, true);
      const normalizeLineEndings = (value) => value.replace(/\r\n?/g, '\n');
      if (normalizeLineEndings(rawComposerText(input)) !== normalizeLineEndings(text)) {
        throw new Error('Could not verify the complete continuation. Check the textbox before sending.');
      }
      return true;
    }

    async function clearComposerTextIfPastedAttachmentAppears(input, originalText = '') {
      const composer = findComposerContainerNear(input) || findComposerContainer();
      const startedAt = Date.now();

      while (Date.now() - startedAt < config.pastedAttachmentWatchMs) {
        if (hasPastedTextAttachment(composer)) {
          if (originalText && rawComposerText(input) === originalText) {
            clearComposerInput(input);
            showToast('Detected a pasted-text attachment, so I cleared the duplicate textbox content.');
          }
          return true;
        }

        await sleep(config.pastedAttachmentPollMs);
      }

      return false;
    }

    function chooseComposerInput() {
      const composer = findComposerContainer();
      const inputs = composerInputs(composer);
      if (!inputs.length) return null;

      const active = document.activeElement;
      if (active && inputs.includes(active)) return active;

      return inputs[inputs.length - 1];
    }

    function insertContinuation(input, text, checkEmpty) {
      if (input.value === undefined) {
        // Let rich editors consume a plain-text paste. Never retry over a handled paste.
        if (typeof DataTransfer === 'function' && typeof ClipboardEvent === 'function') {
          const data = new DataTransfer();
          data.setData('text/plain', text);
          const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data });
          if (!input.dispatchEvent(event) || rawComposerText(input)) return;
          checkEmpty();
        }
        if (document.execCommand?.('insertText', false, text)) return;
        checkEmpty();
      }
      setNativeValue(input, text);
      dispatchComposerInputEvents(input, text);
    }

    async function reviewHistoricalContinuation({ sessionId, activeSessionId, transfer, checkCurrent }) {
      const api = extensionChrome();
      const frame = globalThis.LocalChatHistoryRetrieval;
      if (!frame || !api.runtime.getURL) throw new Error('Reload the Local Chat extension to retrieve history.');
      const scopeId = crypto.randomUUID();
      const getBudget = async () => (await deps.getContinuationBudget?.()) ?? DEFAULTS.contextBudgetTokens;
      const base = { sessionId, scopeId, transfer, activeSessionId };
      async function send(type, payload) {
        const response = await api.runtime.sendMessage({ type, payload });
        if (!response?.ok) throw new Error(response?.error || 'Historical retrieval is unavailable.');
        return response;
      }
      async function request(action, payload) {
        const budgetTokens = action === 'discard' ? DEFAULTS.contextBudgetTokens : await getBudget();
        if (action !== 'discard') checkCurrent();
        const result = await send('LOCAL_CHAT_HISTORY', { ...base, ...payload, budgetTokens, action });
        return { ...result, retrievalBudget: budgetTokens };
      }
      const review = await frame.open({
        dialogUrl: api.runtime.getURL('history-retrieval-dialog.html'),
        request,
        inspect: (payload) => send('LOCAL_CHAT_HISTORY_SOURCE', payload),
        checkCurrent,
        actionLabel: transfer === 'copy' ? 'Copy to clipboard' : 'Continue',
        destination:
          transfer === 'copy'
            ? 'Review the exact text before copying.'
            : `Approval places the preview in a ${providerInfo().name} composer. Send it yourself when ready.`
      });
      if (!review) return null;
      const { preview, selections } = review;
      const payload = { ...base, selections, handoff: preview.revision, budgetTokens: preview.retrievalBudget };
      return {
        preview,
        payload,
        async validate() {
          const result = await request('validate', { selections, handoff: preview.revision });
          await checkBudget();
          return result;
        },
        checkBudget,
        discard: () => request('discard', { selections }).catch(() => {})
      };

      async function checkBudget() {
        if ((await getBudget()) !== preview.retrievalBudget)
          throw new Error('The continuation budget changed. Review it again.');
        checkCurrent();
      }
    }

    // Both entry points share one pending operation. Once the conditional PUT is
    // dispatched, wait for its result before accepting another selection.
    async function loadContinuation(sessionId, modal = null, { history = false } = {}) {
      if (currentLoad?.activating) throw new Error('Wait for the current selection to finish.');
      cancelBudget?.();
      cancelPreview?.();
      let finishReview;
      let historical;
      const load = {
        modal,
        input: chooseComposerInput(),
        page: location.href,
        active: getSidebarData().activeSessionId
      };
      currentLoad = load;
      const cancel = () => {
        if (currentLoad === load) {
          currentLoad = null;
          cancelBudget?.();
          cancelPreview?.();
        }
      };
      const checkCurrent = () => {
        if (
          currentLoad !== load ||
          location.href !== load.page ||
          (modal && !modal.isConnected) ||
          (load.input && load.input !== chooseComposerInput())
        ) {
          throw new Error('The page or composer changed. Load the conversation again.');
        }
        const active = getSidebarData().activeSessionId;
        if (active !== load.active && !(load.activating && active === sessionId)) {
          throw new Error('The active local session changed. Load the conversation again.');
        }
      };
      window.addEventListener('pagehide', cancel);
      try {
        let response;
        if (history) {
          if (load.input) checkContinuationComposer(load.input, findComposerContainer({ visibleOnly: true }));
          historical = await reviewHistoricalContinuation({
            sessionId,
            activeSessionId: load.active ?? null,
            transfer: 'load',
            checkCurrent
          });
          if (!historical) return null;
          response = historical.preview;
          sessionId = response.session.id;
        } else {
          response = await extensionChrome().runtime.sendMessage({
            type: 'LOAD_LOCAL_CHAT_EXPORT',
            payload: { sessionId, activate: false, preview: true }
          });
        }
        checkCurrent();
        if (!response?.ok) throw new Error(response?.error || 'Could not load the selected conversation.');
        if (!response.text) throw new Error('The continuation export is empty.');
        const expectedSessionId = response.expectedSessionId;
        if (
          expectedSessionId === undefined ||
          (load.active && expectedSessionId !== load.active) ||
          (response.sessionId && response.sessionId !== sessionId)
        ) {
          scheduleLocalSidebarRefresh(true);
          throw new Error('The active local session changed. Refresh and try again.');
        }
        if (!history && response.context?.pinnedContextCount) {
          if (!response.revision) throw new Error('The pin revision is missing. Update Local Chat and try again.');
          if (load.input) checkContinuationComposer(load.input, findComposerContainer({ visibleOnly: true }));
          if (!(await previewPinnedContinuation(response))) return null;
        }
        checkCurrent();
        const validate =
          historical?.validate ||
          (response.revision &&
            (async () => {
              const current = await extensionChrome().runtime.sendMessage({
                type: 'LOAD_LOCAL_CHAT_EXPORT',
                payload: { sessionId, handoff: response.revision }
              });
              checkCurrent();
              if (
                !current?.ok ||
                current.revision !== response.revision ||
                current.expectedSessionId !== expectedSessionId
              ) {
                throw new Error(current?.error || 'The continuation changed. Review it again.');
              }
            }));
        const protectedContext = Boolean(
          response.context?.pinnedContextCount || response.context?.retrievedExcerptCount
        );
        await replaceComposerWithText(response.text, {
          budgetTokens: response.context?.budgetTokens,
          input: load.input,
          hasPins: protectedContext,
          historical: history,
          allowBudgetAdjustment: history ? false : undefined,
          validate,
          beforeInsert: () => {
            if (protectedContext) finishReview = deps.trackPinnedInsertion?.(response);
          },
          checkCurrent
        });
        checkCurrent();
        load.activating = true;
        const activation = await extensionChrome().runtime.sendMessage({
          type: 'SET_ACTIVE_LOCAL_CHAT_SESSION',
          payload: { sessionId, expectedSessionId }
        });
        checkCurrent();
        if (!activation?.ok || activation.sessionId !== sessionId) {
          throw new Error(activation?.error || 'Could not confirm the selected session.');
        }
        setActiveSessionFromExport(response, sessionId);
        finishReview?.(true);
        return response;
      } catch (error) {
        finishReview?.(false);
        if (load.activating) scheduleLocalSidebarRefresh(true);
        if (currentLoad !== load) return null;
        if (load.activating)
          throw new Error(`Text inserted. Check the active session before sending. ${error.message}`, { cause: error });
        throw error;
      } finally {
        void historical?.discard();
        window.removeEventListener('pagehide', cancel);
        if (currentLoad === load) currentLoad = null;
      }
    }

    function renderLocalChatList(listEl, chats, query = '') {
      const items = Array.isArray(chats) ? chats : [];
      const hasQuery = Boolean(normalizeText(query));

      if (!items.length) {
        listEl.innerHTML = hasQuery
          ? '<div class="local-chat-modal-empty">No local conversations matched your search.</div>'
          : '<div class="local-chat-modal-empty">No local conversations found yet.</div>';
        return;
      }

      listEl.innerHTML = items
        .map((chat) => {
          const match = chat.match || {};
          const snippets = Array.isArray(match.snippets) ? match.snippets : [];
          const preview = match.preview || snippets[0]?.snippet || '';
          const matchLabel = hasQuery
            ? `${Number(match.messageCount || snippets.length || 0)} message match${Number(match.messageCount || snippets.length || 0) === 1 ? '' : 'es'}`
            : '';

          return `
        <button type="button" class="local-chat-modal-item" data-local-chat-session-id="${escapeHtml(chat.id)}">
          <span class="local-chat-modal-item-title">${escapeHtml(chat.title || 'Untitled chat')}</span>
          <span class="local-chat-modal-item-meta">${escapeHtml(chat.aiName || 'AI Bot')} · ${Number(chat.messageCount || 0)} messages · ${escapeHtml(formatLocalDate(chat.updatedAt))}${matchLabel ? ` · ${escapeHtml(matchLabel)}` : ''}</span>
          ${preview ? `<span class="local-chat-modal-item-snippet">${escapeHtml(preview)}</span>` : ''}
        </button>
      `;
        })
        .join('');
    }

    function debounce(fn, delay = 250) {
      let timer = null;
      return (...args) => {
        clearTimeout(timer);
        timer = setTimeout(() => fn(...args), delay);
      };
    }

    async function requestLocalChatSearch(query = '') {
      const messageType = normalizeText(query) ? 'SEARCH_LOCAL_CHATS' : 'LIST_RECENT_LOCAL_CHATS';
      const response = await extensionChrome().runtime.sendMessage({
        type: messageType,
        payload: normalizeText(query) ? { query, limit: 200 } : { limit: 200 }
      });

      if (!response?.ok) throw new Error(response?.error || 'Could not load local conversations.');
      return Array.isArray(response.chats) ? response.chats : [];
    }

    async function listRecentLocalChatsForModal(listEl, searchInput = null) {
      let searchCounter = 0;

      async function runSearch(query = '') {
        const requestId = ++searchCounter;
        listEl.innerHTML = normalizeText(query)
          ? '<div class="local-chat-modal-loading">Searching inside local conversations…</div>'
          : '<div class="local-chat-modal-loading">Loading recent local conversations…</div>';

        try {
          const chats = await requestLocalChatSearch(query);
          if (requestId !== searchCounter) return;
          renderLocalChatList(listEl, chats, query);
        } catch (error) {
          if (requestId !== searchCounter) return;
          listEl.innerHTML = `<div class="local-chat-modal-error">${escapeHtml(error.message || 'Could not load local conversations.')}</div>`;
        }
      }

      if (searchInput) {
        const debouncedSearch = debounce(() => runSearch(searchInput.value), config.modalSearchDebounceMs);
        searchInput.addEventListener('input', debouncedSearch);
      }

      listEl.addEventListener('click', async (event) => {
        const button = event.target?.closest?.('[data-local-chat-session-id]');
        if (!button) return;

        const sessionId = button.getAttribute('data-local-chat-session-id');
        const previousText = button.querySelector('.local-chat-modal-item-title')?.textContent || 'Conversation';
        button.disabled = true;
        button.classList.add('loading');

        try {
          const modal = listEl.closest('#' + LOAD_PAST_MODAL_ID);
          const history = modal?.querySelector('[data-local-chat-history]')?.checked === true;
          const exportResponse = await loadContinuation(sessionId, modal, { history });
          if (!exportResponse) return;
          closeLoadPastModal(false);
          updateLoadPastControls();
          scheduleLocalSidebarRefresh(true);
          showToast(
            `Selected local conversation → ${exportResponse.session?.title || previousText}. Future saves go there.`
          );
        } catch (error) {
          showToast(error.message || 'Could not paste local conversation.', true);
        } finally {
          button.disabled = false;
          button.classList.remove('loading');
          if (button.isConnected && !listEl.closest('[role="dialog"]')?.contains(document.activeElement))
            button.focus();
        }
      });

      await runSearch(searchInput?.value || '');
    }

    function closeLoadPastModal(restoreFocus = true) {
      dismissLoadModal?.(restoreFocus);
    }

    function openLoadPastModal() {
      if (currentLoad?.activating) return;
      deps.cancelPendingSidebarLoad?.();
      closeLoadPastModal();
      const opener = document.activeElement;

      const overlay = document.createElement('div');
      overlay.id = LOAD_PAST_MODAL_ID;
      overlay.className = 'local-chat-modal-backdrop';
      overlay.dataset.localChatProvider = providerInfo().key || 'unknown';
      overlay.innerHTML = `
      <div class="local-chat-modal-card" role="dialog" aria-modal="true" aria-label="Load past local conversations">
        <div class="local-chat-modal-header">
          <div>
            <div class="local-chat-modal-eyebrow">Local Chat</div>
            <h2>Load past conversations</h2>
            <p>Load a conversation into an empty textbox without sending. It becomes the save target after the full text is verified.</p>
          </div>
          <button type="button" class="local-chat-modal-close" aria-label="Close">×</button>
        </div>
        <input class="local-chat-modal-search" type="search" placeholder="Search titles and full chat contents…" autocomplete="off" />
        <label><input type="checkbox" data-local-chat-history /> Find historical evidence before loading</label>
        <div class="local-chat-modal-list"></div>
      </div>
    `;

      overlay.addEventListener('click', (event) => {
        if (event.target === overlay || event.target.closest?.('.local-chat-modal-close')) closeLoadPastModal();
      });

      const handleKeys = (event) => {
        if (cancelBudget) return;
        if (cancelPreview) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          closeLoadPastModal();
        }
        if (event.key === 'Tab') {
          const controls = overlay.querySelectorAll('button:enabled, input:enabled');
          const edge = event.shiftKey ? controls[0] : controls[controls.length - 1];
          if (document.activeElement === edge || !overlay.contains(document.activeElement)) {
            event.preventDefault();
            (event.shiftKey ? controls[controls.length - 1] : controls[0])?.focus();
          }
        }
      };
      dismissLoadModal = (restoreFocus) => {
        if (currentLoad?.modal === overlay) {
          if (currentLoad.activating) {
            showToast('Finishing session selection…');
            return;
          }
          currentLoad = null;
          cancelBudget?.();
          cancelPreview?.();
        }
        document.removeEventListener('keydown', handleKeys, true);
        overlay.remove();
        dismissLoadModal = null;
        if (restoreFocus && opener?.isConnected) opener.focus();
      };
      document.addEventListener('keydown', handleKeys, true);

      document.body.appendChild(overlay);

      const listEl = overlay.querySelector('.local-chat-modal-list');
      const searchInput = overlay.querySelector('.local-chat-modal-search');
      searchInput?.focus();

      listRecentLocalChatsForModal(listEl, searchInput).catch((error) => {
        listEl.innerHTML = `<div class="local-chat-modal-error">${escapeHtml(error.message || 'Could not load local conversations.')}</div>`;
      });
    }

    function renderTopActiveChatFolderSelect() {
      const sidebarData = getSidebarData();
      const folders = Array.isArray(sidebarData.folders) ? sidebarData.folders : [];
      const activeSession = getActiveLocalSidebarSession();

      if (!activeSession?.id) {
        return `
        <select class="local-chat-top-folder-select" ${TOP_PIN_SELECT_MARKER} disabled title="Select a local chat first">
          <option>No active local chat</option>
        </select>
      `;
      }

      const currentFolderId = activeSession.pinnedFolderId || '';
      const folderOptions = folders
        .map(
          (folder) => `
      <option value="${escapeHtml(folder.id)}"${folder.id === currentFolderId ? ' selected' : ''}>${escapeHtml(folder.name || 'Untitled folder')}</option>
    `
        )
        .join('');

      return `
      <select class="local-chat-top-folder-select" ${TOP_PIN_SELECT_MARKER} data-local-sidebar-pin-select data-local-sidebar-session-id="${escapeHtml(activeSession.id)}" title="Folder for active local chat">
        <option value=""${currentFolderId ? '' : ' selected'}>No pinned folder</option>
        ${folderOptions}
      </select>
    `;
    }

    function updateLoadPastControls(options = {}) {
      const controls = document.querySelector(`[${LOAD_PAST_MARKER}]`);
      if (!controls) return;

      const holder = controls.querySelector('.local-chat-top-folder-holder');
      if (!holder) return;

      if (!options.force && isLocalPinSelectInteracting(holder)) return;
      holder.innerHTML = renderTopActiveChatFolderSelect();
    }

    function createLoadPastControls() {
      const controls = document.createElement('div');
      controls.className = 'local-chat-top-controls';
      controls.setAttribute(LOAD_PAST_MARKER, 'true');

      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'local-chat-top-load-btn';
      button.textContent = 'Load past conversations';
      button.title = 'Select a local conversation as the active save target and paste its context without sending it';

      button.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        openLoadPastModal();
      });

      const holder = document.createElement('span');
      holder.className = 'local-chat-top-folder-holder';
      holder.innerHTML = renderTopActiveChatFolderSelect();

      controls.addEventListener('pointerdown', handleLocalPinSelectInteractionEvent, true);
      controls.addEventListener('mousedown', handleLocalPinSelectInteractionEvent, true);
      controls.addEventListener('focusin', handleLocalPinSelectInteractionEvent, true);

      controls.addEventListener('click', (event) => {
        if (isLocalPinSelectElement(event.target)) markLocalPinSelectInteraction();
        event.stopPropagation();
      });

      controls.addEventListener('change', handleLocalSidebarChange);
      controls.append(button, holder);
      return controls;
    }

    function injectLoadPastButton() {
      if (!shouldExposeLocalChatUi()) {
        removeLoadPastButtons();
        return;
      }

      if (hasVisibleChatMessage()) {
        removeLoadPastButtons();
        return;
      }

      if (!findComposerContainer({ visibleOnly: true })) {
        removeLoadPastButtons();
        return;
      }

      let controls = document.querySelector(`[${LOAD_PAST_MARKER}]`);
      if (!controls) {
        controls = createLoadPastControls();
        document.body.appendChild(controls);
      }

      updateLoadPastControls();
      if (!isLocalPinSelectInteracting(controls)) {
        requestLocalSidebarData(false)
          .then(() => updateLoadPastControls())
          .catch(() => updateLoadPastControls());
      }
    }

    function isInsideComposer(element) {
      const composer = findComposerContainer();
      return Boolean(composer && element && (composer === element || composer.contains(element)));
    }

    function hasVisibleChatMessage() {
      const candidates = Array.from(
        document.querySelectorAll(
          [
            '[data-message-author-role="user"]',
            '[data-message-author-role="assistant"]',
            '[data-testid^="conversation-turn"]',
            '[data-testid="message-content"]',
            '.markdown',
            '.prose',
            'article'
          ].join(',')
        )
      );

      return candidates.some((element) => {
        if (!isVisibleElement(element)) return false;
        if (
          element.hasAttribute(NEW_SESSION_MARKER) ||
          element.hasAttribute(EXT_MARKER) ||
          element.hasAttribute(LOAD_PAST_MARKER) ||
          element.hasAttribute(AUTO_SEND_TOGGLE_MARKER)
        )
          return false;
        if (
          element.closest?.(
            `[${NEW_SESSION_MARKER}], [${EXT_MARKER}], [${LOAD_PAST_MARKER}], [${AUTO_SEND_TOGGLE_MARKER}], #${LOAD_PAST_MODAL_ID}, #${CONTEXT_BUDGET_MODAL_ID}`
          )
        )
          return false;
        if (isInsideComposer(element)) return false;

        const text = normalizeText(element.innerText || element.textContent || '');
        if (text.length < 2) return false;

        const explicitTurn = element.matches?.(
          '[data-message-author-role], [data-testid^="conversation-turn"], [data-testid="message-content"]'
        );
        const nestedTurn = element.querySelector?.(
          '[data-message-author-role], [data-testid^="conversation-turn"], [data-testid="message-content"]'
        );
        const hasActionBar = Boolean(element.querySelector?.('button, [role="button"]'));

        if (explicitTurn || nestedTurn) return true;
        return text.length > 20 && hasActionBar;
      });
    }

    function findComposerContainerNear(startNode) {
      let node = startNode?.nodeType === Node.ELEMENT_NODE ? startNode : startNode?.parentElement;
      let depth = 0;

      while (node && node !== document.body && depth < 12) {
        if (node.nodeType === Node.ELEMENT_NODE) {
          const inputs = Array.from(
            node.querySelectorAll?.('textarea, input[type="text"], [contenteditable="true"]') || []
          ).filter(
            (input) => isLikelyComposerInput(input) && (isVisibleElement(input) || document.activeElement === input)
          );
          const buttons = Array.from(node.querySelectorAll?.('button, [role="button"]') || []).filter(isVisibleElement);

          if (inputs.length && (buttons.length || node.matches?.('form'))) return node;
        }

        node = node.parentElement;
        depth += 1;
      }

      return findComposerContainer();
    }

    function composerInputs(composer, { visibleOnly = false } = {}) {
      if (!composer) return [];

      return Array.from(composer.querySelectorAll('textarea, input[type="text"], [contenteditable="true"]'))
        .filter((input) =>
          visibleOnly
            ? isVisibleComposerInput(input)
            : isVisibleElement(input) ||
              document.activeElement === input ||
              /prompt|composer/i.test(`${input.id || ''} ${input.getAttribute?.('data-testid') || ''}`)
        )
        .filter(isLikelyComposerInput);
    }

    function findComposerInputFromTarget(target) {
      if (!target || target.nodeType !== Node.ELEMENT_NODE) return null;

      const direct = target.matches?.('textarea, [contenteditable="true"]')
        ? target
        : target.closest?.('textarea, [contenteditable="true"]');
      if (direct && isVisibleElement(direct) && isLikelyComposerInput(direct)) return direct;

      return null;
    }

    function textFromComposerInput(input) {
      if (!input) return '';
      const tag = input.tagName?.toLowerCase();

      if (tag === 'textarea' || tag === 'input') {
        return normalizeText(input.value || '');
      }

      return normalizeText(input.innerText || input.textContent || '');
    }

    function textFromComposer(composer, preferredInput = null) {
      const inputs = composerInputs(composer);
      const candidates = [];

      if (preferredInput && inputs.includes(preferredInput)) {
        candidates.push(textFromComposerInput(preferredInput));
      }

      for (const input of inputs) {
        if (input !== preferredInput) candidates.push(textFromComposerInput(input));
      }

      return (
        candidates
          .map(normalizeText)
          .filter(Boolean)
          .sort((a, b) => b.length - a.length)[0] || ''
      );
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

    function isSendButtonLike(button) {
      if (!button || button.nodeType !== Node.ELEMENT_NODE) return false;
      if (
        button.hasAttribute(EXT_MARKER) ||
        button.hasAttribute(NEW_SESSION_MARKER) ||
        button.hasAttribute(LOAD_PAST_MARKER) ||
        button.hasAttribute(TOP_PIN_SELECT_MARKER) ||
        button.hasAttribute(AUTO_SEND_TOGGLE_MARKER) ||
        button.closest?.(`[${LOAD_PAST_MARKER}], [${LOCAL_SIDEBAR_MARKER}]`)
      )
        return false;
      if (!button.matches?.('button, [role="button"]')) return false;
      if (!isVisibleElement(button)) return false;

      const label = buttonLabel(button);
      if (/(copy|attach|upload|file|image|photo|new chat|new session|stop|cancel|voice|mic|microphone)/i.test(label)) {
        return false;
      }

      if (/\b(send|submit)\b/i.test(label)) return true;
      if (/send-button|composer-submit|submit-button/i.test(label)) return true;
      if (button.getAttribute('type') === 'submit' && findComposerContainerNear(button)) return true;

      return false;
    }

    function isSendButton(button) {
      return isSendButtonLike(button) && !isDisabledControl(button);
    }

    function findSendButtonNear(startNode) {
      const composer = findComposerContainerNear(startNode);
      if (!composer) return null;

      return Array.from(composer.querySelectorAll('button, [role="button"]')).find(isSendButton) || null;
    }

    function resetForTest() {
      closeLoadPastModal();
      if (typeof document !== 'undefined') document.getElementById?.(CONTEXT_BUDGET_MODAL_ID)?.remove();
      removeLoadPastButtons();
    }

    return {
      constants: {
        PASTED_ATTACHMENT_WATCH_MS: config.pastedAttachmentWatchMs,
        PASTED_ATTACHMENT_POLL_MS: config.pastedAttachmentPollMs,
        COMPOSER_READY_TIMEOUT_MS: config.composerReadyTimeoutMs,
        COMPOSER_READY_POLL_MS: config.composerReadyPollMs
      },
      isExtensionOwnedElement,
      isDisabledControl,
      isLikelyComposerInput,
      findComposerContainer,
      isFileAttachButton,
      findAttachButton,
      removeLoadPastButtons,
      setNativeValue,
      dispatchComposerInputEvents,
      clearComposerInput,
      elementLooksLikePastedTextAttachment,
      hasPastedTextAttachment,
      composerAttachmentRoots,
      isAttachmentRemoveButton,
      removePastedTextAttachmentsNearComposer,
      waitForComposerInput,
      clearComposerForLocalChatLoad,
      isLoadInProgress: () => Boolean(currentLoad),
      hasCompactionAttachments: () => composerAttachments(findComposerContainer({ visibleOnly: true })).length > 0,
      checkCompactionComposer,
      insertCompactionPrompt,
      measureSerializedContext,
      ensureSerializedContextFits,
      openContextBudgetDialog,
      replaceComposerWithText,
      previewPinnedContinuation,
      reviewHistoricalContinuation,
      loadContinuation,
      clearComposerTextIfPastedAttachmentAppears,
      chooseComposerInput,
      rawComposerText,
      checkContinuationComposer,
      freshComposerInput,
      renderLocalChatList,
      debounce,
      requestLocalChatSearch,
      listRecentLocalChatsForModal,
      closeLoadPastModal,
      openLoadPastModal,
      renderTopActiveChatFolderSelect,
      updateLoadPastControls,
      createLoadPastControls,
      injectLoadPastButton,
      isInsideComposer,
      hasVisibleChatMessage,
      findComposerContainerNear,
      composerInputs,
      findComposerInputFromTarget,
      textFromComposerInput,
      textFromComposer,
      buttonLabel,
      isSendButtonLike,
      isSendButton,
      findSendButtonNear,
      resetForTest
    };
  }

  return {
    DEFAULTS,
    createComposerController
  };
});
