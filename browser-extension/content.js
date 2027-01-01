const LocalChatContentDom = (() => {
  if (typeof require === 'function') return require('./content-dom');
  if (typeof globalThis !== 'undefined' && globalThis.LocalChatContentDom) return globalThis.LocalChatContentDom;
  throw new Error('LocalChatContentDom must be loaded before content.js');
})();

const LocalChatContentAutosave = (() => {
  if (typeof require === 'function') return require('./content-autosave');
  if (typeof globalThis !== 'undefined' && globalThis.LocalChatContentAutosave)
    return globalThis.LocalChatContentAutosave;
  throw new Error('LocalChatContentAutosave must be loaded before content.js');
})();

const LocalChatContentSidebar = (() => {
  if (typeof require === 'function') return require('./content-sidebar');
  if (typeof globalThis !== 'undefined' && globalThis.LocalChatContentSidebar)
    return globalThis.LocalChatContentSidebar;
  throw new Error('LocalChatContentSidebar must be loaded before content.js');
})();

const LocalChatContentComposer = (() => {
  if (typeof require === 'function') return require('./content-composer');
  if (typeof globalThis !== 'undefined' && globalThis.LocalChatContentComposer)
    return globalThis.LocalChatContentComposer;
  throw new Error('LocalChatContentComposer must be loaded before content.js');
})();

const LocalChatContentRuntime = (() => {
  if (typeof require === 'function') return require('./content-runtime');
  if (typeof globalThis !== 'undefined' && globalThis.LocalChatContentRuntime)
    return globalThis.LocalChatContentRuntime;
  throw new Error('LocalChatContentRuntime must be loaded before content.js');
})();

const LocalChatContentCompaction = (() => {
  if (typeof require === 'function') return require('./content-compaction');
  if (typeof globalThis !== 'undefined' && globalThis.LocalChatContentCompaction)
    return globalThis.LocalChatContentCompaction;
  throw new Error('LocalChatContentCompaction must be loaded before content.js');
})();

const LocalChatContentCompactionWorkflow = (() => {
  if (typeof require === 'function') return require('./content-compaction-workflow');
  if (typeof globalThis !== 'undefined' && globalThis.LocalChatContentCompactionWorkflow)
    return globalThis.LocalChatContentCompactionWorkflow;
  throw new Error('LocalChatContentCompactionWorkflow must be loaded before content.js');
})();

const LocalChatContentMessageSave = (() => {
  if (typeof require === 'function') return require('./content-message-save');
  if (typeof globalThis !== 'undefined' && globalThis.LocalChatContentMessageSave)
    return globalThis.LocalChatContentMessageSave;
  throw new Error('LocalChatContentMessageSave must be loaded before content.js');
})();

const {
  markers: {
    EXT_MARKER,
    NEW_SESSION_MARKER,
    LOAD_PAST_MARKER,
    TOP_PIN_SELECT_MARKER,
    AUTO_SEND_TOGGLE_MARKER,
    LOCAL_SIDEBAR_MARKER,
    LOAD_PAST_MODAL_ID
  },
  providerInfo,
  normalizeText,
  isCopyButton,
  isNestedContentCopyButton,
  isProviderActionBarControl,
  providerActionBarForControl,
  providerActionBarSaveTargets,
  hasMessageCompletionCopyControl,
  findMessageContainer,
  markdownForElement,
  messageExtractionSource,
  extractMessageTextFallback,
  inferSender,
  assistantContentSignature,
  hasStreamingMarker,
  shouldSkipExtractedMessageText,
  isProviderTranscriptText,
  cleanExtractedMessageText
} = LocalChatContentDom;

function escapeHtml(value) {
  return String(value || '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

function formatLocalDate(value) {
  if (!value) return '';
  try {
    return new Date(value).toLocaleString([], {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    });
  } catch {
    return '';
  }
}

function showToast(message, isError = false) {
  let toast = document.querySelector('#local-chat-save-toast');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'local-chat-save-toast';
    toast.setAttribute('role', 'status');
    document.documentElement.appendChild(toast);
  }

  toast.textContent = message;
  toast.className = isError ? 'local-chat-save-toast error show' : 'local-chat-save-toast show';
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => {
    toast.classList.remove('show');
  }, 2200);
}

let runtimeController = null;
let messageSaveController = null;
let sidebarController = null;
let composerController = null;
let autosaveController = null;
let compactionWorkflow = null;
let freshChatController = null;
let automationController = null;

function composerControllerOrNull() {
  return composerController || null;
}

function requireComposerController() {
  if (!composerController) throw new Error('LocalChatContentComposer has not been initialized.');
  return composerController;
}

function runtimeControllerOrNull() {
  return runtimeController || null;
}

function shouldExposeLocalChatUi() {
  return runtimeControllerOrNull()?.shouldExposeLocalChatUi?.() || false;
}

function sleep(ms) {
  return messageSaveController?.sleep?.(ms) || new Promise((resolve) => setTimeout(resolve, ms));
}

function isVisibleElement(element) {
  if (messageSaveController) return messageSaveController.isVisibleElement(element);
  if (!element || element.nodeType !== Node.ELEMENT_NODE) return false;
  const rect = element.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function extractMessageText(container, copyButton = null, senderHint = null) {
  if (!messageSaveController) throw new Error('LocalChatContentMessageSave has not been initialized.');
  return messageSaveController.extractMessageText(container, copyButton, senderHint);
}

function visibleMessageContainers() {
  return messageSaveController?.visibleMessageContainers?.() || [];
}

function isAutoSendEnabled() {
  return runtimeControllerOrNull()?.isAutoSendEnabled?.() || false;
}

function ensureTemporaryChatUrlForLocalMode(options = {}) {
  return runtimeControllerOrNull()?.ensureTemporaryChatUrlForLocalMode?.(options) || false;
}

function isLocalChatAppConnectionError(message) {
  return (
    runtimeControllerOrNull()?.isLocalChatAppConnectionError?.(message) ||
    /failed|network|connect/i.test(String(message || ''))
  );
}

function setLocalChatAppAvailability(available, error = '') {
  return runtimeControllerOrNull()?.setLocalChatAppAvailability?.(available, error);
}

function currentLocalChatTarget() {
  return runtimeControllerOrNull()?.currentLocalChatTarget?.() || null;
}

function sendLocalChatMessage(payload) {
  if (!runtimeController) throw new Error('LocalChatContentRuntime has not been initialized.');
  return runtimeController.sendLocalChatMessage(payload);
}

function injectButtons() {
  return runtimeControllerOrNull()?.injectButtons?.();
}

function collectMessageSaveTargets() {
  return runtimeControllerOrNull()?.collectMessageSaveTargets?.() || [];
}

function createSaveButton(container, copyButton = null) {
  if (!runtimeController) throw new Error('LocalChatContentRuntime has not been initialized.');
  return runtimeController.createSaveButton(container, copyButton);
}

function saveButtonForCopyButton(copyButton) {
  return runtimeControllerOrNull()?.saveButtonForCopyButton?.(copyButton) || null;
}

function removeEmptyChatOnlyButtons() {
  return runtimeControllerOrNull()?.removeEmptyChatOnlyButtons?.();
}

function replaceComposerWithText(text, options) {
  return requireComposerController().replaceComposerWithText(text, options);
}

function updateLoadPastControls(options = {}) {
  return composerControllerOrNull()?.updateLoadPastControls(options);
}

function removeLoadPastButtons() {
  if (composerController) composerController.removeLoadPastButtons();
  else document.querySelectorAll?.(`[${LOAD_PAST_MARKER}]`).forEach((button) => button.remove());
}

function injectLoadPastButton() {
  return composerControllerOrNull()?.injectLoadPastButton();
}

function isInsideComposer(element) {
  return composerControllerOrNull()?.isInsideComposer(element) || false;
}

function findComposerContainerNear(startNode) {
  return composerControllerOrNull()?.findComposerContainerNear(startNode) || null;
}

function findComposerContainer() {
  return composerControllerOrNull()?.findComposerContainer() || null;
}

function findVisibleComposerContainer() {
  return composerControllerOrNull()?.findComposerContainer({ visibleOnly: true }) || null;
}

function findComposerInputFromTarget(target) {
  return composerControllerOrNull()?.findComposerInputFromTarget(target) || null;
}

function textFromComposer(composer, preferredInput = null) {
  return composerControllerOrNull()?.textFromComposer(composer, preferredInput) || '';
}

function buttonLabel(button) {
  return (
    composerControllerOrNull()?.buttonLabel(button) ||
    [
      button?.getAttribute?.('aria-label'),
      button?.getAttribute?.('title'),
      button?.getAttribute?.('data-testid'),
      button?.getAttribute?.('data-state'),
      button?.textContent
    ]
      .filter(Boolean)
      .join(' ')
      .trim()
      .toLowerCase()
  );
}

function isDisabledControl(element) {
  return composerControllerOrNull()?.isDisabledControl(element) ?? true;
}

function isSendButton(button) {
  return composerControllerOrNull()?.isSendButton(button) || false;
}

function findSendButtonNear(startNode) {
  return composerControllerOrNull()?.findSendButtonNear(startNode) || null;
}

function isCompactionProtocolText(text) {
  return (
    LocalChatContentCompaction.isCompactionRequestText(text) ||
    LocalChatContentCompaction.isCompactionResponseText(text)
  );
}

function isCompactionProtocolContainer(container, sender = null, observedText) {
  if (!container) return false;
  if (container.closest?.('[data-local-chat-compaction-turn], [data-local-chat-compaction-pending-response]'))
    return true;
  const text = observedText ?? extractMessageTextFallback(container, sender || inferSender(container));
  return (
    isCompactionProtocolText(text) ||
    (sender !== 'bot' && globalThis.LocalChatFreshChatContent?.isHistoricalContinuation(text))
  );
}

function sendExtensionRuntimeMessage(message) {
  if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
    return Promise.reject(new Error('Browser extension runtime is unavailable.'));
  }
  return chrome.runtime.sendMessage(message);
}

messageSaveController = LocalChatContentMessageSave.createMessageSaveController({
  markers: LocalChatContentDom.markers,
  normalizeText,
  selectionInside: LocalChatContentDom.selectionInside,
  findMessageContainer,
  extractMessageTextFallback,
  isInsideComposer
});

sidebarController = LocalChatContentSidebar.createSidebarController({
  markers: {
    EXT_MARKER,
    NEW_SESSION_MARKER,
    LOAD_PAST_MARKER,
    TOP_PIN_SELECT_MARKER,
    AUTO_SEND_TOGGLE_MARKER,
    LOCAL_SIDEBAR_MARKER,
    LOAD_PAST_MODAL_ID,
    LOCAL_SIDEBAR_NATIVE_HIDDEN_MARKER: LocalChatContentDom.markers.LOCAL_SIDEBAR_NATIVE_HIDDEN_MARKER
  },
  providerInfo,
  normalizeText,
  isVisibleElement,
  escapeHtml,
  formatLocalDate,
  isAutoSendEnabled,
  hasVisibleComposer: () => Boolean(findVisibleComposerContainer()),
  shouldExposeLocalChatUi,
  ensureTemporaryChatUrlForLocalMode,
  isLocalChatAppConnectionError,
  setLocalChatAppAvailability,
  replaceComposerWithText,
  loadContinuation: (...args) => requireComposerController().loadContinuation(...args),
  updateLoadPastControls,
  showToast,
  automationStatus: () => automationController?.status(),
  automationSettings: (...args) => automationController?.settings(...args),
  cancelAutomation: () => automationController?.cancel(),
  startCompaction: (options) => compactionWorkflow?.startCompaction?.(options),
  startFreshChat: (options) => freshChatController?.start(options),
  supportsFreshChat: () => Boolean(globalThis.LocalChatContentProviders?.freshChatDestination(location)),
  isFreshChatRunning: () => freshChatController?.isRunning() || false,
  cancelCompaction: () => compactionWorkflow?.cancelCompaction?.() || false,
  clearCompactionStatus: () => compactionWorkflow?.clearStatus?.() || false,
  getCompactionState: () =>
    compactionWorkflow?.getState?.() || { phase: 'idle', running: false, cancellable: false, error: '' },
  isCompactionRunning: () => compactionWorkflow?.isRunning?.() || false,
  hasProviderTurns: () => LocalChatContentDom.providerTurns().length > 0,
  providerConversationIdentity: () => globalThis.LocalChatContentProviders?.providerConversationIdentity(location),
  chromeApi: typeof chrome !== 'undefined' ? chrome : null
});

composerController = LocalChatContentComposer.createComposerController({
  markers: {
    EXT_MARKER,
    NEW_SESSION_MARKER,
    LOAD_PAST_MARKER,
    TOP_PIN_SELECT_MARKER,
    AUTO_SEND_TOGGLE_MARKER,
    LOCAL_SIDEBAR_MARKER,
    LOAD_PAST_MODAL_ID
  },
  normalizeText,
  isVisibleElement,
  escapeHtml,
  formatLocalDate,
  sleep,
  shouldExposeLocalChatUi,
  showToast,
  providerInfo,
  resetComposerSnapshot: () => autosaveController?.resetComposerSnapshot?.(),
  getSidebarData: () => sidebarController.getData(),
  getContinuationBudget: () => sidebarController.getContinuationBudget(),
  trackPinnedInsertion: (result) => freshChatController?.trackInsertion(result, true),
  cancelPendingSidebarLoad: () => sidebarController.cancelPendingSidebarLoad(),
  getActiveLocalSidebarSession: () => sidebarController.getActiveLocalSidebarSession(),
  setActiveSessionFromExport: (...args) => sidebarController.setActiveSessionFromExport(...args),
  requestLocalSidebarData: (force = false) => sidebarController.requestLocalSidebarData(force),
  scheduleLocalSidebarRefresh: (force = false) => sidebarController.scheduleLocalSidebarRefresh(force),
  isLocalPinSelectElement: (element) => sidebarController.isLocalPinSelectElement(element),
  markLocalPinSelectInteraction: () => sidebarController.markLocalPinSelectInteraction(),
  isLocalPinSelectInteracting: (container = document) => sidebarController.isLocalPinSelectInteracting(container),
  handleLocalPinSelectInteractionEvent: (event) => sidebarController.handleLocalPinSelectInteractionEvent(event),
  handleLocalSidebarChange: (event) => sidebarController.handleLocalSidebarChange(event),
  chromeApi: typeof chrome !== 'undefined' ? chrome : null
});

autosaveController = LocalChatContentAutosave.createAutosaveController({
  markers: {
    EXT_MARKER,
    NEW_SESSION_MARKER,
    LOAD_PAST_MARKER,
    TOP_PIN_SELECT_MARKER,
    AUTO_SEND_TOGGLE_MARKER,
    LOCAL_SIDEBAR_MARKER
  },
  normalizeText,
  providerInfo,
  currentLocalChatTarget,
  isAutoSendEnabled,
  inferSender,
  findMessageContainer,
  isVisibleElement,
  isDisabledControl,
  findComposerContainerNear,
  findComposerContainer,
  findComposerInputFromTarget,
  findSendButtonNear,
  isSendButton,
  textFromComposer,
  visibleMessageContainers,
  providerTurns: () => LocalChatContentDom.providerTurns(),
  providerConversationIdentity: () => globalThis.LocalChatContentProviders.providerConversationIdentity(location),
  providerActionBarSaveTargets,
  extractMessageText,
  extractMessageTextFallback,
  cleanExtractedMessageText,
  shouldSkipExtractedMessageText,
  isCompactionProtocolText,
  isCompactionProtocolContainer: (container, sender) =>
    isCompactionProtocolContainer(container, sender) || freshChatController?.isRestoredTurn(container, sender),
  freshComposerText: (input) => freshChatController?.freshComposerText(input),
  captureFreshSubmission: (text, event) =>
    freshChatController?.captureSubmission(text, event) ||
    (globalThis.LocalChatFreshChatContent?.isHistoricalContinuation(text) ? { skip: true } : null),
  takeFreshSubmission: () => freshChatController?.takeFreshSubmission(),
  captureAutomationScope: () => automationController?.capture(),
  onSavedExchange: (exchange) => automationController?.saved(exchange),
  noteProviderSubmission: (details) => sidebarController?.noteProviderSubmission?.(details),
  assistantContentSignature,
  hasStreamingMarker,
  sendLocalChatMessage,
  showToast,
  removeEmptyChatOnlyButtons,
  sleep
});

runtimeController = LocalChatContentRuntime.createRuntimeController({
  markers: LocalChatContentDom.markers,
  normalizeText,
  providerInfo,
  currentProviderAdapter: LocalChatContentDom.currentProviderAdapter,
  findMessageContainer,
  inferSender,
  isCopyButton,
  isNestedContentCopyButton,
  isProviderActionBarControl,
  providerActionBarForControl,
  providerActionBarSaveTargets,
  buttonLabel,
  findComposerContainer: findVisibleComposerContainer,
  restoreProtocolTurns: () =>
    compactionWorkflow.restoreProtocolTurns(LocalChatContentDom.compactionTurns(LocalChatContentCompaction)),
  shouldHideMessageSaveTarget: (container, sender) =>
    isCompactionProtocolContainer(container, sender) || freshChatController?.isRestoredTurn(container, sender),
  showToast,
  removeLoadPastButtons,
  injectLoadPastButton,
  getSidebarController: () => sidebarController,
  getAutosaveController: () => autosaveController,
  chromeApi: typeof chrome !== 'undefined' ? chrome : null
});

compactionWorkflow = LocalChatContentCompactionWorkflow.createCompactionWorkflow({
  protocol: LocalChatContentCompaction,
  loadPreferences: async () => {
    const response = await sendExtensionRuntimeMessage({ type: 'GET_LOCAL_CHAT_COMPACTION_PREFERENCES' });
    if (!response?.ok) throw new Error(response?.error || 'Could not read compaction preferences.');
    return response.preferences;
  },
  getProviderBudget: () => sidebarController.getContinuationBudget(),
  providerInfo,
  currentLocalChatTarget,
  currentPageIdentity: () => location.href,
  checkComposer: (expected) => requireComposerController().checkCompactionComposer(expected),
  insertPrompt: (...args) => requireComposerController().insertCompactionPrompt(...args),
  acquireManualLease: typeof module === 'undefined' ? (sessionId) => automationController.manualLease(sessionId) : null,
  findComposerContainer: findVisibleComposerContainer,
  messageContainers: () => LocalChatContentDom.providerTurns(),
  findSendButtonNear,
  isDisabledControl,
  visibleMessageContainers,
  inferSender,
  extractMessageTextFallback: (container, sender) =>
    extractMessageTextFallback(container, sender, { ignoreSelection: true }),
  cleanExtractedMessageText,
  shouldSkipExtractedMessageText,
  hasStreamingMarker,
  isTransientAssistantStatusText: LocalChatContentDom.isTransientAssistantStatusText,
  hasVisibleGenerationStopControl: () => Boolean(autosaveController?.hasVisibleGenerationStopControl?.()),
  hasMessageCompletionCopyControl,
  sendRuntimeMessage: sendExtensionRuntimeMessage,
  setActiveSession: (response) => sidebarController.setActiveSessionFromExport(response, response?.sessionId || ''),
  refreshSidebar: (force = true) => sidebarController.scheduleLocalSidebarRefresh(force),
  showToast,
  sleep,
  onStateChange: () => sidebarController?.refreshCompactionUi?.()
});

function startContentScriptRuntime() {
  runtimeController.startContentScriptRuntime();
}

function setContentScriptStateForTest(options = {}) {
  runtimeController.setStateForTest(options);
}

function markAssistantContainerReadyForTest(container) {
  return autosaveController.markAssistantContainerReadyForTest(container);
}

function resetContentScriptStateForTest() {
  runtimeController.resetForTest();
  sidebarController.resetForTest();
  autosaveController.resetForTest();
  composerController?.resetForTest?.();
  compactionWorkflow?.resetForTest?.();
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    markers: {
      EXT_MARKER,
      NEW_SESSION_MARKER,
      LOAD_PAST_MARKER,
      TOP_PIN_SELECT_MARKER,
      AUTO_SEND_TOGGLE_MARKER,
      LOCAL_SIDEBAR_MARKER
    },
    providerInfo,
    normalizeText,
    markdownForElement,
    messageExtractionSource,
    extractMessageTextFallback,
    extractMessageText,
    inferSender,
    findMessageContainer,
    isCopyButton,
    isNestedContentCopyButton,
    isProviderActionBarControl,
    collectMessageSaveTargets,
    createSaveButton,
    saveButtonForCopyButton,
    injectButtons,
    shouldSkipExtractedMessageText,
    buildSaveIdempotencyKey: autosaveController.buildSaveIdempotencyKey,
    isProviderTranscriptText,
    setContentScriptStateForTest,
    markAssistantContainerReadyForTest,
    resetContentScriptStateForTest,
    sidebarController,
    composerController,
    runtimeController,
    messageSaveController,
    compactionWorkflow,
    isCompactionProtocolText
  };
} else {
  freshChatController = globalThis.LocalChatFreshChatContent.createFreshChatController({
    composer: composerController,
    workflow: compactionWorkflow,
    send: sendExtensionRuntimeMessage,
    destinationFor: globalThis.LocalChatContentProviders.freshChatDestination,
    splitRestoredContext: globalThis.LocalChatFreshChatHandoff.splitRestoredContext,
    turns: () => LocalChatContentDom.providerTurns(),
    inferSender,
    extractUserText: (turn) => extractMessageTextFallback(turn, 'me', { ignoreSelection: true }),
    normalizeText,
    activeSessionId: () => sidebarController.getData().activeSessionId,
    updateSession: (...args) => {
      sidebarController.setActiveSessionFromExport(...args);
      sidebarController.scheduleLocalSidebarRefresh(true);
    },
    onFreshChatReady: (result) => {
      sidebarController.noteFreshProviderConversation({
        sessionId: result.sessionId || result.session?.id,
        baselineTokens: result.context?.estimatedTokens || 0
      });
    },
    isGenerating: () => autosaveController.hasVisibleGenerationStopControl(),
    hasLoginForm: () =>
      Array.from(
        document.querySelectorAll('input[type="password"], input[autocomplete="username"], input[autocomplete="email"]')
      ).some(isVisibleElement),
    showToast
  });
  const providerTurns = () => LocalChatContentDom.providerTurns();
  automationController = globalThis.LocalChatContentAutomation.createController({
    identity: () => globalThis.LocalChatContentProviders.providerConversationIdentity(location),
    target: currentLocalChatTarget,
    parentSessionId: () => sidebarController.getActiveLocalSidebarSession()?.parentSessionId,
    turns: providerTurns,
    role: inferSender,
    text: (container, sender) =>
      normalizeText(extractMessageTextFallback(container, sender, { ignoreSelection: true })),
    protocolTurns: () => LocalChatContentDom.compactionTurns(LocalChatContentCompaction),
    protocol: isCompactionProtocolContainer,
    visible: () =>
      document.visibilityState === 'visible' &&
      document.hasFocus() &&
      isVisibleElement(document.querySelector(`[${LOCAL_SIDEBAR_MARKER}]`)),
    protectedDraft: () => freshChatController.hasProtectedDraft(),
    attachments: () => composerController.hasCompactionAttachments(),
    conflict: () =>
      freshChatController.isRunning() ||
      composerController.isLoadInProgress() ||
      Boolean(document.getElementById(LOAD_PAST_MODAL_ID)) ||
      Boolean(document.getElementById('local-chat-context-settings-modal')) ||
      Boolean(document.getElementById('local-chat-compaction-preferences-modal')),
    autosaveEnabled: isAutoSendEnabled,
    saveInProgress: autosaveController.hasSaveInProgress,
    exchangeCurrent: (exchange) => {
      const newest = providerTurns().findLast((turn) => !isCompactionProtocolContainer(turn, inferSender(turn)));
      return (
        exchange.isCurrent() &&
        newest === exchange.container &&
        assistantContentSignature(newest) === exchange.signature &&
        autosaveController.isAssistantMessageReadyForButton(newest)
      );
    },
    generating: compactionWorkflow.hasGeneratingAssistant,
    checkComposer: composerController.checkCompactionComposer,
    workflow: () => compactionWorkflow,
    render: sidebarController.refreshCompactionUi,
    send: sendExtensionRuntimeMessage,
    sleep
  });
  for (const type of ['beforeinput', 'input', 'paste', 'drop', 'change']) {
    document.addEventListener(
      type,
      (event) => {
        if (event.isTrusted && isInsideComposer(event.target)) automationController.noteInput();
      },
      true
    );
  }
  for (const type of ['click', 'keydown', 'submit']) {
    document.addEventListener(
      type,
      (event) => {
        if (!event.isTrusted || !automationController.hasInsertedPrompt()) return;
        const isSubmit =
          type === 'submit' ||
          (type === 'keydown' && event.key === 'Enter' && !event.shiftKey) ||
          (type === 'click' && isSendButton(event.target?.closest?.('button, [role="button"]')));
        if (!isSubmit || (!isInsideComposer(event.target) && type !== 'submit')) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        automationController.noteInput();
      },
      true
    );
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) automationController.cancel();
    else void automationController.settings().catch(() => {});
  });
  window.addEventListener('blur', () => {
    if (!document.getElementById('local-chat-compaction-preferences-modal')) automationController.cancel();
  });
  window.addEventListener('pagehide', () => automationController.cancel());
  window.addEventListener('popstate', () => automationController.cancel());
  window.navigation?.addEventListener('currententrychange', () => automationController.cancel());
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type === 'FRESH_CHAT_VERIFY_HISTORICAL_SOURCE' && sender.id === chrome.runtime.id) {
      freshChatController.verifyHistoricalSource(message.revision).then(sendResponse);
      return true;
    }
    if (message?.type === 'LOCAL_CHAT_AUTOMATION_REVOKED') automationController.disabled(message.payload?.keys);
    if (['LOCAL_CHAT_CONTEXT_SETTINGS_CHANGED', 'LOCAL_CHAT_COMPACTION_PREFERENCES_CHANGED'].includes(message?.type)) {
      void automationController.settings().catch(() => {});
    }
  });
  document.addEventListener('input', (event) => freshChatController.observeComposerInput(event.target), true);
  autosaveController.installOutgoingPromptAutoSave();
  freshChatController.receive().finally(startContentScriptRuntime);
}
