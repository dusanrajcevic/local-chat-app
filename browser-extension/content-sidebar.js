(function exposeLocalChatContentSidebar(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.LocalChatContentSidebar = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createLocalChatContentSidebar() {
  'use strict';

  const LocalChatContextMeter = (() => {
    if (typeof require === 'function') return require('./content-context-meter');
    if (globalThis.LocalChatContextMeter) return globalThis.LocalChatContextMeter;
    throw new Error('LocalChatContextMeter must be loaded before content-sidebar.js');
  })();

  const compactionPreferencesDialog =
    typeof require === 'function'
      ? require('./content-compaction-preferences')
      : globalThis.LocalChatCompactionPreferencesDialog;

  const DEFAULTS = Object.freeze({
    localPinSelectInteractionMs: 2500,
    localSidebarRefreshMs: 5000,
    localSidebarMaxChats: 150,
    pendingLoadDelayMs: 650,
    selectedFolderStorageKey: 'localChatSidebarSelectedFolderId',
    pendingLoadSessionStorageKey: 'localChatPendingSidebarSessionId',
    contextMeterDebounceMs: 350,
    contextSettingsStorageKey: 'localChatContextSettings',
    contextSettingsModalId: 'local-chat-context-settings-modal'
  });

  function createNoopDependency(name) {
    return function missingDependency() {
      throw new Error(`LocalChatContentSidebar dependency is missing: ${name}`);
    };
  }

  function createSidebarController(deps = {}, options = {}) {
    const config = { ...DEFAULTS, ...options };
    const markers = deps.markers || {};
    const LOCAL_SIDEBAR_MARKER = markers.LOCAL_SIDEBAR_MARKER || 'data-local-chat-sidebar';
    const LOCAL_SIDEBAR_NATIVE_HIDDEN_MARKER =
      markers.LOCAL_SIDEBAR_NATIVE_HIDDEN_MARKER || 'data-local-chat-native-sidebar-hidden';
    const LOAD_PAST_MODAL_ID = markers.LOAD_PAST_MODAL_ID || 'local-chat-load-past-modal';

    const LOCAL_PIN_SELECT_INTERACTION_MS = config.localPinSelectInteractionMs;
    const LOCAL_SIDEBAR_STORAGE_KEY = config.selectedFolderStorageKey;
    const LOCAL_SIDEBAR_PENDING_LOAD_SESSION_KEY = config.pendingLoadSessionStorageKey;
    const LOCAL_SIDEBAR_REFRESH_MS = config.localSidebarRefreshMs;
    const LOCAL_SIDEBAR_MAX_CHATS = config.localSidebarMaxChats;

    const providerInfo = deps.providerInfo || (() => ({ name: 'AI Chat', key: 'unknown' }));
    const normalizeText =
      deps.normalizeText ||
      ((value) =>
        String(value || '')
          .trim()
          .replace(/\s+/g, ' '));
    const isVisibleElement = deps.isVisibleElement || (() => true);
    const escapeHtml =
      deps.escapeHtml ||
      ((value) =>
        String(value ?? '').replace(
          /[&<>"']/g,
          (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]
        ));
    const formatLocalDate = deps.formatLocalDate || ((value) => String(value || ''));
    const hasVisibleComposer = deps.hasVisibleComposer || (() => true);
    const isAutoSendEnabled = deps.isAutoSendEnabled || (() => true);
    const ensureTemporaryChatUrlForLocalMode = deps.ensureTemporaryChatUrlForLocalMode || (() => false);
    const isLocalChatAppConnectionError = deps.isLocalChatAppConnectionError || (() => false);
    const setLocalChatAppAvailability = deps.setLocalChatAppAvailability || (() => {});
    const replaceComposerWithText = deps.replaceComposerWithText || createNoopDependency('replaceComposerWithText');
    const loadContinuation = deps.loadContinuation || createNoopDependency('loadContinuation');
    const updateLoadPastControls = deps.updateLoadPastControls || (() => {});
    const showToast = deps.showToast || (() => {});
    const startCompaction = deps.startCompaction || createNoopDependency('startCompaction');
    const startFreshChat = deps.startFreshChat || (() => {});
    const supportsFreshChat = deps.supportsFreshChat || (() => false);
    const isFreshChatRunning = deps.isFreshChatRunning || (() => false);
    const cancelCompaction = deps.cancelCompaction || (() => false);
    const clearCompactionStatus = deps.clearCompactionStatus || (() => false);
    const getCompactionState =
      deps.getCompactionState || (() => ({ phase: 'idle', running: false, cancellable: false, error: '' }));
    const isCompactionRunning = deps.isCompactionRunning || (() => false);
    const getProviderModel = deps.getProviderModel || (() => '');
    const automationSettings = (command, details) =>
      deps.automationSettings?.(command, { ...details, model: getProviderModel(providerInfo()) });

    const getProviderConversationIdentity = deps.providerConversationIdentity || null;
    const chromeApi = deps.chromeApi || (typeof chrome !== 'undefined' ? chrome : null);

    const CONTEXT_METER_DEBOUNCE_MS = config.contextMeterDebounceMs;
    const CONTEXT_SETTINGS_MODAL_ID = config.contextSettingsModalId;
    const NEW_CHAT_SUBMISSION_EVIDENCE_MS = 2 * 60 * 1000;
    const contextSuggestionTracker = LocalChatContextMeter.createSuggestionTracker();

    let localSidebarSelectedFolderId = null;
    let localSidebarLastFetchAt = 0;
    let localSidebarRefreshPromise = null;
    let localSidebarData = { folders: [], sessions: [], activeSessionId: null };
    let localSidebarError = '';
    let localSidebarPendingSessionId = '';
    let pendingLoadTimer = null;
    let localPinSelectInteractionUntil = 0;
    let contextSettings = LocalChatContextMeter.normalizeContextSettings();
    let preferencesDialog;
    let contextSettingsLoaded = false;
    let contextSettingsLoadPromise = null;
    let contextEstimateState = {
      status: 'idle',
      sessionId: '',
      providerKey: '',
      conversationFacet: '',
      estimate: null,
      observedTokens: null,
      observedSource: '',
      usage: null,
      level: 'none',
      suggestionLevel: null,
      error: '',
      anchorMessageId: ''
    };
    let contextEstimateTimer = null;
    let contextEstimateSeq = 0;
    let contextEstimateCacheKey = '';
    let lastContextActiveSessionId = '';
    let lastProviderIdentity = null;
    let pendingNewChatTransition = null;
    let pendingNewChatSubmission = null;
    let contextDetailsExpanded = false;

    function isChatGptProvider() {
      return providerInfo().key === 'chatgpt';
    }

    function isDeepSeekProvider() {
      return providerInfo().key === 'deepseek';
    }

    function isTopLevelChatGptPage() {
      try {
        if (window.top !== window.self) return false;
      } catch {
        return false;
      }

      const host = location.hostname.toLowerCase();
      return host.includes('chatgpt.com') || host.includes('chat.openai.com');
    }

    function isTemporaryChatUrl() {
      try {
        return new URL(location.href).searchParams.get('temporary-chat') === 'true';
      } catch {
        return false;
      }
    }

    function storePendingLocalSidebarLoad(sessionId) {
      if (!sessionId) return false;
      try {
        const url = new URL(location.href);
        url.searchParams.set('temporary-chat', 'true');
        sessionStorage.setItem(
          LOCAL_SIDEBAR_PENDING_LOAD_SESSION_KEY,
          JSON.stringify({
            sessionId,
            url: url.href,
            active: getData().activeSessionId,
            createdAt: Date.now()
          })
        );
        return true;
      } catch {
        return false;
      }
    }

    function consumePendingLocalSidebarLoad() {
      if (!isTopLevelChatGptPage() || !isTemporaryChatUrl()) return;

      let pending;
      try {
        const stored = sessionStorage.getItem(LOCAL_SIDEBAR_PENDING_LOAD_SESSION_KEY);
        if (!stored) return;
        sessionStorage.removeItem(LOCAL_SIDEBAR_PENDING_LOAD_SESSION_KEY);
        pending = JSON.parse(stored);
      } catch {
        return;
      }
      if (!pending?.sessionId || pending.url !== location.href) return;
      pendingLoadTimer = setTimeout(() => {
        if (
          pending.url === location.href &&
          Date.now() - pending.createdAt < 30000 &&
          pending.active === getData().activeSessionId
        )
          selectLocalSidebarSession(pending.sessionId);
      }, config.pendingLoadDelayMs);
    }

    function cancelPendingSidebarLoad() {
      clearTimeout(pendingLoadTimer);
      pendingLoadTimer = null;
    }

    function currentLocalChatTarget() {
      const activeSession = getActiveLocalSidebarSession?.();
      if (!activeSession?.id) return null;
      return { sessionId: activeSession.id, sessionTitle: activeSession.title || 'selected session' };
    }

    function supportsLocalSidebarReplacement() {
      return ['chatgpt', 'claude', 'deepseek', 'gemini'].includes(providerInfo().key);
    }

    function shouldShowLocalSidebarReplacement() {
      return isAutoSendEnabled() && supportsLocalSidebarReplacement();
    }

    function sidebarProviderHints() {
      const key = providerInfo().key;

      const commonLabels = [
        'chats',
        'chat history',
        'recent',
        'recents',
        'recent chats',
        'history',
        'today',
        'yesterday',
        'previous 7 days',
        'last 7 days',
        'previous 30 days',
        'older',
        'pinned'
      ];

      if (key === 'chatgpt') {
        return {
          labels: ['projects', 'chats', ...commonLabels],
          rootWords: ['new chat', 'projects', 'chats', 'chat history']
        };
      }

      if (key === 'claude') {
        return {
          labels: ['projects', 'chats', 'recent', 'recents', ...commonLabels],
          rootWords: ['new chat', 'chats', 'projects', 'recents', 'recent']
        };
      }

      if (key === 'deepseek') {
        return {
          labels: ['chats', 'history', 'recent', ...commonLabels],
          rootWords: ['new chat', 'chat history', 'history', 'today', 'yesterday']
        };
      }

      if (key === 'gemini') {
        return {
          labels: ['recent', 'gemini apps', 'chats', ...commonLabels],
          rootWords: ['new chat', 'recent', 'gemini apps', 'activity']
        };
      }

      return { labels: commonLabels, rootWords: ['new chat', 'chats', 'history', 'recent'] };
    }

    function directTextOf(element) {
      if (!element || element.nodeType !== Node.ELEMENT_NODE) return '';
      return normalizeText(
        Array.from(element.childNodes || [])
          .filter((node) => node.nodeType === Node.TEXT_NODE)
          .map((node) => node.textContent || '')
          .join(' ')
      );
    }

    function elementIdentityText(element) {
      return [
        element?.tagName || '',
        element?.id || '',
        element?.className || '',
        element?.getAttribute?.('aria-label') || '',
        element?.getAttribute?.('data-testid') || '',
        element?.getAttribute?.('role') || ''
      ]
        .join(' ')
        .toLowerCase();
    }

    function isLikelyLeftSidebarShape(element) {
      if (!element || !isVisibleElement(element)) return false;
      if (element === document.body || element === document.documentElement) return false;
      if (
        element.closest?.(
          `[${LOCAL_SIDEBAR_MARKER}], #${LOAD_PAST_MODAL_ID}, #local-chat-context-budget-modal, #${CONTEXT_SETTINGS_MODAL_ID}, #local-chat-compaction-preferences-modal`
        )
      )
        return false;
      if (element.querySelector?.('textarea, [contenteditable="true"]')) return false;

      const rect = element.getBoundingClientRect?.();
      const viewportWidth = window.innerWidth || document.documentElement.clientWidth || 0;
      const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 0;
      if (!rect || !viewportWidth || !viewportHeight) return false;

      const maxWidth = Math.min(460, viewportWidth * 0.48);
      const minHeight = Math.max(260, viewportHeight * 0.52);
      if (rect.left > 56 || rect.top > 140) return false;
      if (rect.width < 96 || rect.width > maxWidth) return false;
      if (rect.height < minHeight || rect.bottom < viewportHeight * 0.55) return false;

      return true;
    }

    function findLikelyLeftSidebarCandidates() {
      return Array.from(document.querySelectorAll('aside, nav, [role="navigation"], div')).filter(
        isLikelyLeftSidebarShape
      );
    }

    function findProviderSidebarRoot() {
      if (!supportsLocalSidebarReplacement()) return null;

      // ChatGPT's 2026 app shell split the narrow app rail from the conversation
      // sidebar. Target the conversation navigation explicitly when it is present;
      // the generic heuristics below remain as fallbacks for older layouts/providers.
      if (isChatGptProvider()) {
        const scrollHost = document.querySelector('[data-app-action-sidebar-scroll]');
        const conversationSidebar =
          scrollHost?.closest?.('nav[role="navigation"], .sidebar-navigation, aside') ||
          document.querySelector('#app-shell-sidebar .sidebar-navigation');
        if (conversationSidebar && isVisibleElement(conversationSidebar)) return conversationSidebar;
      }

      const candidates = [
        document.querySelector('nav[aria-label*="chat" i]'),
        document.querySelector('nav[aria-label*="history" i]'),
        document.querySelector('nav[aria-label*="recent" i]'),
        document.querySelector('aside[aria-label*="chat" i]'),
        document.querySelector('aside[aria-label*="history" i]'),
        document.querySelector('aside[aria-label*="recent" i]'),
        document.querySelector('aside')
      ].filter(Boolean);

      candidates.push(
        ...Array.from(
          document.querySelectorAll(
            [
              'nav',
              'aside',
              'mat-sidenav',
              'bard-sidenav',
              'side-navigation',
              '[role="navigation"]',
              '[data-testid*="sidebar" i]',
              '[data-testid*="side" i]',
              '[data-testid*="history" i]',
              '[data-testid*="conversation" i]',
              '[class*="sidebar" i]',
              '[class*="side-bar" i]',
              '[class*="sidenav" i]',
              '[class*="side-nav" i]',
              '[class*="history" i]',
              '[id*="sidebar" i]',
              '[id*="sidenav" i]',
              '[id*="history" i]'
            ].join(',')
          )
        )
      );

      if (isDeepSeekProvider()) {
        candidates.push(...findLikelyLeftSidebarCandidates());
      }

      const hints = sidebarProviderHints();
      const unique = [...new Set(candidates)].filter((element) => {
        if (!element || !isVisibleElement(element)) return false;
        if (
          element.closest?.(
            `[${LOCAL_SIDEBAR_MARKER}], #${LOAD_PAST_MODAL_ID}, #local-chat-context-budget-modal, #${CONTEXT_SETTINGS_MODAL_ID}, #local-chat-compaction-preferences-modal`
          )
        )
          return false;
        if (element.querySelector?.('textarea, [contenteditable="true"]')) return false;

        const rect = element.getBoundingClientRect?.();
        const minWidth = isDeepSeekProvider() ? 96 : 120;
        if (!rect || rect.height < 220 || rect.width < minWidth || rect.width > Math.min(520, window.innerWidth * 0.62))
          return false;
        if (rect.left > Math.max(520, window.innerWidth * 0.5)) return false;

        const text = normalizeText(element.innerText || element.textContent || '').toLowerCase();
        const identity = elementIdentityText(element);
        const hasRootWord = hints.rootWords.some((word) => text.includes(word));
        const looksLikeSidebar =
          /sidebar|side-bar|sidenav|side-nav|sider|history|conversation|navigation|nav|aside/.test(identity);
        const hasMultipleChatLinks =
          Array.from(element.querySelectorAll?.('a, button, [role="button"]') || [])
            .filter(isVisibleElement)
            .filter((child) => normalizeText(child.innerText || child.textContent || '').length >= 2).length >= 3;
        const deepSeekLeftSidebar =
          isDeepSeekProvider() &&
          isLikelyLeftSidebarShape(element) &&
          (hasRootWord ||
            hasMultipleChatLinks ||
            /new chat|chat|history|today|yesterday|探索|对话|聊天/.test(text) ||
            looksLikeSidebar);

        return hasRootWord || (looksLikeSidebar && hasMultipleChatLinks) || deepSeekLeftSidebar;
      });

      unique.sort((a, b) => {
        const score = (element) => {
          const rect = element.getBoundingClientRect();
          const text = normalizeText(element.innerText || '').toLowerCase();
          const identity = elementIdentityText(element);
          let value = 0;
          if (element.tagName?.toLowerCase() === 'nav' || element.tagName?.toLowerCase() === 'aside') value += 6;
          if (/sidebar|side-bar|sidenav|side-nav|sider|history/.test(identity)) value += 5;
          if (isDeepSeekProvider() && isLikelyLeftSidebarShape(element)) value += 7;
          if (text.includes('new chat')) value += 3;
          if (text.includes('projects')) value += 2;
          if (text.includes('chats')) value += 2;
          if (text.includes('history')) value += 2;
          if (text.includes('recent')) value += 2;
          value += Math.max(0, 5 - Math.abs(rect.left));
          value += Math.min(4, rect.height / 180);
          value -= Math.max(0, rect.width - 380) / 120;
          return value;
        };
        return score(b) - score(a);
      });

      return unique[0] || null;
    }

    function sidebarLabelMatches(element, label) {
      const text = normalizeText(directTextOf(element) || element.textContent || '').toLowerCase();
      if (!text || text.length > 80) return false;
      return text === label || text === `${label}:`;
    }

    function findNativeSidebarSectionForLabel(labelElement, root) {
      if (!labelElement || !root) return null;
      const rootRect = root.getBoundingClientRect?.();
      let node = labelElement.parentElement;
      let fallback = labelElement;

      for (let depth = 0; node && node !== root && node !== document.body && depth < 7; depth += 1) {
        if (node.hasAttribute?.(LOCAL_SIDEBAR_MARKER)) return null;

        const rect = node.getBoundingClientRect?.();
        const text = normalizeText(node.innerText || node.textContent || '');
        const actions = node.querySelectorAll?.('a, button, [role="button"]')?.length || 0;
        const children = Array.from(node.children || []).filter(isVisibleElement).length;
        const heightOk = !rootRect || !rect || rect.height < rootRect.height * 0.94;
        const widthOk = !rootRect || !rect || rect.width >= rootRect.width * 0.35;

        if (text && heightOk && widthOk) fallback = node;
        if (
          text &&
          heightOk &&
          widthOk &&
          (actions >= 1 || children >= 2 || text.length > normalizeText(labelElement.textContent || '').length + 8)
        ) {
          return node;
        }

        node = node.parentElement;
      }

      return fallback === labelElement ? labelElement.parentElement : fallback;
    }

    function isNativeSidebarControl(element) {
      if (!element || element.nodeType !== Node.ELEMENT_NODE) return false;
      const text = normalizeText(element.innerText || element.textContent || '').toLowerCase();
      const label = elementIdentityText(element);

      if (element.matches?.('textarea, input, [contenteditable="true"]')) return true;
      if (element.querySelector?.('textarea, input[type="text"], [contenteditable="true"]')) return true;
      if (text.length < 80 && /new chat|compose|settings|upgrade|profile|menu|collapse|expand|help/.test(text))
        return true;
      if (/settings|profile|account|user|menu|collapse|expand/.test(label)) return true;

      return false;
    }

    function sidebarSectionScore(element, root) {
      if (!element || !root || !isVisibleElement(element)) return -1;
      if (element === root || element.hasAttribute?.(LOCAL_SIDEBAR_MARKER)) return -1;
      if (
        element.closest?.(
          `[${LOCAL_SIDEBAR_MARKER}], #${LOAD_PAST_MODAL_ID}, #local-chat-context-budget-modal, #${CONTEXT_SETTINGS_MODAL_ID}, #local-chat-compaction-preferences-modal`
        )
      )
        return -1;
      if (isNativeSidebarControl(element)) return -1;

      const rootRect = root.getBoundingClientRect?.();
      const rect = element.getBoundingClientRect?.();
      if (!rect || rect.height < 40 || rect.width < 80) return -1;
      if (rootRect && (rect.width < rootRect.width * 0.32 || rect.height > rootRect.height * 0.98)) return -1;

      const text = normalizeText(element.innerText || element.textContent || '').toLowerCase();
      if (!text || text.length < 6) return -1;

      const identity = elementIdentityText(element);
      const buttons = Array.from(element.querySelectorAll?.('a, button, [role="button"]') || [])
        .filter(isVisibleElement)
        .filter((item) => !isNativeSidebarControl(item));
      const meaningfulButtons = buttons.filter(
        (item) => normalizeText(item.innerText || item.textContent || '').length >= 2
      );

      let score = 0;
      if (/history|conversation|chat-list|chatlist|recent|thread|session|list/.test(identity)) score += 8;
      if (
        /chats|chat history|history|recent|recents|today|yesterday|previous 7 days|last 7 days|previous 30 days|older|pinned|projects|gemini apps/.test(
          text
        )
      )
        score += 6;
      if (meaningfulButtons.length >= 2) score += Math.min(8, meaningfulButtons.length * 2);
      if (element.matches?.('[role="list"], ul, ol')) score += 3;
      if (/(new chat|settings|profile|upgrade)/.test(text) && text.length < 120) score -= 5;
      if (rect.height > 110) score += 2;

      return score;
    }

    function findNativeProviderSidebarSections(root) {
      if (!root) return [];
      const hints = sidebarProviderHints();
      const labels = hints.labels;

      const labelCandidates = Array.from(root.querySelectorAll('h1,h2,h3,h4,h5,h6,div,span,p'))
        .filter((element) => !element.closest?.(`[${LOCAL_SIDEBAR_MARKER}]`))
        .filter((element) => isVisibleElement(element))
        .filter((element) => labels.some((label) => sidebarLabelMatches(element, label)));

      const sections = labelCandidates
        .map((element) => findNativeSidebarSectionForLabel(element, root))
        .filter((section) => section && section !== root && root.contains(section));

      const structuredCandidates = Array.from(
        root.querySelectorAll(
          [
            '[role="list"]',
            'ul',
            'ol',
            '[aria-label*="chat" i]',
            '[aria-label*="history" i]',
            '[aria-label*="recent" i]',
            '[data-testid*="history" i]',
            '[data-testid*="conversation" i]',
            '[data-testid*="chat" i]',
            '[class*="history" i]',
            '[class*="conversation" i]',
            '[class*="chat-list" i]',
            '[class*="chatlist" i]',
            '[class*="recent" i]'
          ].join(',')
        )
      ).filter((element) => sidebarSectionScore(element, root) >= 7);

      sections.push(...structuredCandidates);

      // If a provider does not expose labeled history groups, replace the largest
      // likely history/list child so the Local Chat panel still appears in the left sidebar.
      if (!sections.length && !isChatGptProvider()) {
        const candidates = Array.from(root.querySelectorAll(':scope > *, :scope > * > *, :scope > * > * > *'))
          .filter((element) => sidebarSectionScore(element, root) >= 5)
          .sort((a, b) => sidebarSectionScore(b, root) - sidebarSectionScore(a, root));

        if (candidates[0]) sections.push(candidates[0]);
      }

      // Last-resort provider fallback: if the root is clearly a left sidebar but its
      // history is not structured, replace most visible content while preserving tiny
      // top/bottom controls where possible.
      if (!sections.length && !isChatGptProvider()) {
        const rootRect = root.getBoundingClientRect?.();
        const visibleChildren = Array.from(root.children || [])
          .filter((child) => isVisibleElement(child))
          .filter((child) => !child.hasAttribute?.(LOCAL_SIDEBAR_MARKER))
          .filter((child) => !isNativeSidebarControl(child));

        const largeChildren = visibleChildren.filter((child) => {
          const rect = child.getBoundingClientRect?.();
          if (!rect || !rootRect) return false;
          return (
            rect.height >= Math.min(90, rootRect.height * 0.18) ||
            normalizeText(child.innerText || child.textContent || '').length > 120
          );
        });

        sections.push(...(largeChildren.length ? largeChildren : visibleChildren));
      }

      const unique = [...new Set(sections)].filter((section) => section && section !== root && root.contains(section));

      return unique.filter((section) => !unique.some((other) => other !== section && other.contains(section)));
    }

    function hideNativeProviderSidebarSections(root) {
      if (!root) return [];
      const sections = findNativeProviderSidebarSections(root);

      for (const section of sections) {
        section.setAttribute(LOCAL_SIDEBAR_NATIVE_HIDDEN_MARKER, 'true');
        section.style.setProperty('display', 'none', 'important');
      }

      return sections;
    }

    function restoreNativeProviderSidebarSections() {
      document.querySelectorAll?.(`[${LOCAL_SIDEBAR_NATIVE_HIDDEN_MARKER}]`).forEach((element) => {
        element.style.removeProperty('display');
        element.removeAttribute(LOCAL_SIDEBAR_NATIVE_HIDDEN_MARKER);
      });
    }

    function folderLabelForLocalSidebar(folderId, folders) {
      if (!folderId) return 'All conversations';
      if (folderId === 'unfiled') return 'Unfiled';
      return folders.find((folder) => folder.id === folderId)?.name || 'Local folder';
    }

    function folderCountsForLocalSidebar(sessions) {
      const counts = { all: sessions.length, unfiled: 0 };
      for (const session of sessions) {
        const folderId = session.pinnedFolderId || null;
        if (!folderId) counts.unfiled += 1;
        else counts[folderId] = (counts[folderId] || 0) + 1;
      }
      return counts;
    }

    function sessionsForLocalSidebarFolder(folderId, sessions) {
      if (!folderId) return sessions;
      if (folderId === 'unfiled') return sessions.filter((session) => !session.pinnedFolderId);
      return sessions.filter((session) => session.pinnedFolderId === folderId);
    }

    function localSidebarFolderActions(folderId) {
      if (!folderId || folderId === 'unfiled') return '';

      return `
    <span class="local-chat-sidebar-actions" aria-label="Folder actions">
      <button type="button" class="local-chat-sidebar-action" data-local-sidebar-rename-folder="${escapeHtml(folderId)}" title="Rename local folder" aria-label="Rename local folder">✎</button>
      <button type="button" class="local-chat-sidebar-action danger" data-local-sidebar-delete-folder="${escapeHtml(folderId)}" title="Delete local folder" aria-label="Delete local folder">×</button>
    </span>
  `;
    }

    function localSidebarChatActions(sessionId) {
      if (!sessionId) return '';

      return `
    <span class="local-chat-sidebar-actions" aria-label="Chat actions">
      <button type="button" class="local-chat-sidebar-action" data-local-sidebar-rename-session="${escapeHtml(sessionId)}" title="Rename local chat" aria-label="Rename local chat">✎</button>
      <button type="button" class="local-chat-sidebar-action danger" data-local-sidebar-delete-session="${escapeHtml(sessionId)}" title="Delete local chat" aria-label="Delete local chat">×</button>
    </span>
  `;
    }

    function localSidebarFolderButton(folderId, title, meta, count, isActive) {
      const actions = localSidebarFolderActions(folderId);
      const encodedFolderId = escapeHtml(folderId || '');
      return `
    <div class="local-chat-sidebar-managed-row local-chat-sidebar-folder-row${actions ? ' has-actions' : ''}${isActive ? ' active-row' : ''}" data-local-sidebar-folder-id="${encodedFolderId}">
      <button type="button" class="local-chat-sidebar-item local-chat-sidebar-folder${isActive ? ' active' : ''}" data-local-sidebar-folder-id="${encodedFolderId}">
        <span class="local-chat-sidebar-item-main">
          <span class="local-chat-sidebar-title">${escapeHtml(title)}</span>
          <span class="local-chat-sidebar-meta">${escapeHtml(meta)}</span>
        </span>
        <span class="local-chat-sidebar-count">${Number(count || 0)}</span>
      </button>
      ${actions}
    </div>
  `;
    }

    function getActiveLocalSidebarSession() {
      const sessions = Array.isArray(localSidebarData.sessions) ? localSidebarData.sessions : [];
      const activeSessionId = localSidebarData.activeSessionId || localSidebarData.activeSession?.id || null;
      if (!activeSessionId) return null;

      return sessions.find((session) => session.id === activeSessionId) || localSidebarData.activeSession || null;
    }

    function markLocalPinSelectInteraction() {
      localPinSelectInteractionUntil = Date.now() + LOCAL_PIN_SELECT_INTERACTION_MS;
    }

    function isLocalPinSelectElement(element) {
      return Boolean(element?.closest?.('[data-local-sidebar-pin-select]'));
    }

    function isLocalPinSelectInteracting(container = document) {
      const active = document.activeElement;
      if (
        active &&
        isLocalPinSelectElement(active) &&
        (!container || container === document || container.contains?.(active))
      ) {
        return true;
      }

      return Date.now() < localPinSelectInteractionUntil;
    }

    function handleLocalPinSelectInteractionEvent(event) {
      if (!isLocalPinSelectElement(event.target)) return;

      markLocalPinSelectInteraction();
      event.stopPropagation();
    }

    function renderLocalSidebarChatFolderSelect(session, folders) {
      if (!session?.id) return '';

      const currentFolderId = session.pinnedFolderId || '';
      const selectId = `local-chat-sidebar-pin-select-${String(session.id).replace(/[^a-z0-9_-]/gi, '-')}`;
      const folderOptions = folders
        .map(
          (folder) => `
    <option value="${escapeHtml(folder.id)}"${folder.id === currentFolderId ? ' selected' : ''}>${escapeHtml(folder.name || 'Untitled folder')}</option>
  `
        )
        .join('');

      return `
    <div class="local-chat-sidebar-inline-pin">
      <label class="local-chat-sidebar-pin-label" for="${escapeHtml(selectId)}">Folder</label>
      <select id="${escapeHtml(selectId)}" class="local-chat-sidebar-pin-select" data-local-sidebar-pin-select data-local-sidebar-session-id="${escapeHtml(session.id)}">
        <option value=""${currentFolderId ? '' : ' selected'}>No pinned folder</option>
        ${folderOptions}
      </select>
    </div>
  `;
    }

    function compactionPresentation() {
      const state = getCompactionState() || {};
      const phase = String(state.phase || 'idle');
      const providerName = providerInfo().name || 'provider';
      const common = {
        phase,
        running: Boolean(state.running),
        cancellable: Boolean(state.cancellable),
        error: String(state.error || '')
      };

      if (phase === 'loading-source') {
        return {
          ...common,
          tone: 'progress',
          buttonLabel: 'Loading…',
          title: 'Planning compaction',
          detail: 'Checking which older exchanges are eligible.'
        };
      }
      if (phase === 'sending-request') {
        return {
          ...common,
          tone: 'progress',
          buttonLabel: 'Sending…',
          title: 'Sending compaction request',
          detail: state.detail || `${state.progress} · Sending to ${providerName}.`
        };
      }
      if (phase === 'waiting-response') {
        return {
          ...common,
          tone: 'progress',
          buttonLabel: 'Waiting…',
          title: `Waiting for ${providerName}`,
          detail: `${state.progress || ''} Keep this provider conversation open.`
        };
      }
      if (phase === 'validating') {
        return {
          ...common,
          tone: 'progress',
          buttonLabel: 'Checking…',
          title: 'Validating memory',
          detail: state.progress
        };
      }
      if (phase === 'cancelling') {
        return {
          ...common,
          tone: 'progress',
          buttonLabel: 'Cancelling…',
          title: 'Cancelling compaction',
          detail: 'Stopping before compacted context is saved.'
        };
      }
      if (phase === 'persisting') {
        return {
          ...common,
          tone: 'progress',
          buttonLabel: 'Saving…',
          title: 'Saving compacted context',
          detail: 'The provider response is valid. Local Chat is saving the continuation context.'
        };
      }
      if (phase === 'activating') {
        return {
          ...common,
          tone: 'progress',
          buttonLabel: 'Opening…',
          title: 'Opening compacted chat',
          detail: 'Switching Local Chat to the compacted continuation.'
        };
      }
      if (phase === 'complete') {
        return {
          ...common,
          tone: 'success',
          buttonLabel: 'Compact',
          title: 'Compaction complete',
          detail: state.detail || 'Local context updated. Provider history is unchanged.'
        };
      }
      if (phase === 'cancelled') {
        return {
          ...common,
          tone: 'neutral',
          buttonLabel: 'Compact',
          title: 'Compaction cancelled',
          detail: 'No compacted session was created.'
        };
      }
      if (phase === 'error') {
        return {
          ...common,
          tone: 'error',
          buttonLabel: 'Retry compact',
          title: 'Compaction failed',
          detail: common.error || 'Could not compact this conversation.'
        };
      }

      return {
        ...common,
        tone: 'idle',
        buttonLabel: 'Compact',
        title: '',
        detail: ''
      };
    }

    function renderCompactionStatus(presentation) {
      if (!presentation || presentation.phase === 'idle') return '';

      const action = presentation.cancellable
        ? '<button type="button" class="local-chat-compaction-status-action" data-local-sidebar-cancel-compaction>Cancel</button>'
        : presentation.running
          ? ''
          : '<button type="button" class="local-chat-compaction-status-action" data-local-sidebar-dismiss-compaction>Dismiss</button>';
      const role = presentation.tone === 'error' ? 'alert' : 'status';
      const live = presentation.tone === 'error' ? 'assertive' : 'polite';
      const spinner = presentation.running
        ? '<span class="local-chat-compaction-status-spinner" aria-hidden="true"></span>'
        : '';

      return `
      <div class="local-chat-compaction-status ${escapeHtml(presentation.tone)}" role="${role}" aria-live="${live}" data-local-compaction-phase="${escapeHtml(presentation.phase)}">
        ${spinner}
        <span class="local-chat-compaction-status-copy">
          <strong>${escapeHtml(presentation.title)}</strong>
          <span>${escapeHtml(presentation.detail)}</span>
        </span>
        ${action}
      </div>
    `;
    }

    function contextBackgroundMessage(type, payload = {}) {
      if (!chromeApi?.runtime?.sendMessage) return Promise.resolve(null);
      return chromeApi.runtime.sendMessage({ type, payload });
    }

    async function loadObservedRecord(providerKey, conversationFacet, sessionId) {
      try {
        const response = await contextBackgroundMessage('GET_LOCAL_CHAT_CONTEXT_OBSERVED_STATE', {
          providerKey,
          conversationFacet,
          sessionId
        });
        if (!response?.ok) return null;
        return LocalChatContextMeter.normalizeObservedRecord(response.record) || null;
      } catch {
        return null;
      }
    }

    async function saveObservedRecord(providerKey, conversationFacet, sessionId, record) {
      const normalized = LocalChatContextMeter.normalizeObservedRecord(record);
      if (!normalized) return false;
      try {
        const response = await contextBackgroundMessage('SET_LOCAL_CHAT_CONTEXT_OBSERVED_STATE', {
          providerKey,
          conversationFacet,
          sessionId,
          record: normalized
        });
        return Boolean(response?.ok);
      } catch {
        return false;
      }
    }

    async function migrateObservedRecord(payload) {
      try {
        const response = await contextBackgroundMessage('MIGRATE_LOCAL_CHAT_CONTEXT_OBSERVED_STATE', payload);
        return Boolean(response?.ok && response.migrated);
      } catch {
        return false;
      }
    }

    async function loadContextSettings() {
      if (contextSettingsLoaded) return contextSettings;
      if (contextSettingsLoadPromise) return contextSettingsLoadPromise;
      contextSettingsLoadPromise = (async () => {
        try {
          const response = await contextBackgroundMessage('GET_LOCAL_CHAT_CONTEXT_SETTINGS');
          if (response && !response.ok) throw new Error(response.error || 'Could not load context settings.');
          contextSettings = LocalChatContextMeter.parseStoredContextSettings(response?.settings ?? null);
        } catch {
          contextSettings = LocalChatContextMeter.normalizeContextSettings();
        }
        contextSettingsLoaded = true;
        contextSettingsLoadPromise = null;
        return contextSettings;
      })();
      return contextSettingsLoadPromise;
    }

    function applyContextSettingsUpdate(settings) {
      try {
        contextSettings = LocalChatContextMeter.normalizeContextSettings(settings);
      } catch {
        return false;
      }
      contextSettingsLoaded = true;
      contextSettingsLoadPromise = null;
      contextEstimateCacheKey = '';
      contextEstimateSeq++;
      scheduleContextEstimateRefresh();
      applyContextEvaluation();
      refreshContextUi();
      return true;
    }

    function activeContextSessionId() {
      return localSidebarData.activeSessionId || localSidebarData.activeSession?.id || '';
    }

    function contextConversationKey(providerKey, conversationFacet, sessionId) {
      return `${providerKey || 'unknown'}:${conversationFacet || 'unknown'}:${sessionId || ''}`;
    }

    function currentProviderConversation() {
      let identity;
      if (getProviderConversationIdentity) {
        try {
          identity = getProviderConversationIdentity();
        } catch {
          identity = null;
        }
      } else {
        try {
          const providers =
            typeof require === 'function' ? require('./content-providers') : globalThis.LocalChatContentProviders;
          const locationLike = typeof location !== 'undefined' ? location : globalThis.location;
          identity = providers?.providerConversationIdentity?.(locationLike) || null;
        } catch {
          identity = null;
        }
      }
      const facet = LocalChatContextMeter.conversationIdentityFacet(identity);
      if (!identity || typeof identity.key !== 'string' || !identity.key) {
        return { key: 'unknown', kind: 'unknown', facet, known: false };
      }
      return { key: identity.key, kind: identity.kind || 'unknown', facet, known: true };
    }

    function isNewChatIdentity(identity) {
      return identity.known && (identity.kind === 'new' || identity.kind === 'temporary-new');
    }

    function isConcreteConversationIdentity(identity) {
      return identity.known && (identity.kind === 'conversation' || identity.kind === 'temporary');
    }

    function migrateContextSuggestion(fromKey, toKey) {
      if (!fromKey || !toKey || fromKey === toKey) return;
      const previousDismissal = contextSuggestionTracker.get(fromKey);
      if (!previousDismissal) return;
      const keepTarget = Boolean(contextSuggestionTracker.get(toKey));
      contextSuggestionTracker.clear(fromKey);
      if (!keepTarget) contextSuggestionTracker.dismiss(toKey, previousDismissal);
    }

    function noteProviderSubmission(details = {}) {
      const providerKey = providerInfo().key || 'unknown';
      const identity = currentProviderConversation();
      if (!isNewChatIdentity(identity)) return false;
      const evidence = {
        providerKey,
        key: identity.key,
        facet: identity.facet,
        at: Date.now(),
        confirmed: !details.confirmation
      };
      evidence.confirmation = details.confirmation?.then((confirmed) => {
        evidence.confirmed = confirmed;
        evidence.confirmation = null;
      });
      pendingNewChatSubmission = evidence;
      return true;
    }

    function consumeNewChatSubmissionEvidence(providerKey, previousIdentity) {
      const evidence = pendingNewChatSubmission;
      pendingNewChatSubmission = null;
      if (!evidence) return false;
      if (
        evidence.providerKey !== providerKey ||
        evidence.key !== previousIdentity.key ||
        evidence.facet !== previousIdentity.facet
      ) {
        return false;
      }
      if (!Number.isFinite(evidence.at) || Date.now() - evidence.at > NEW_CHAT_SUBMISSION_EVIDENCE_MS) {
        return false;
      }
      return evidence.confirmed;
    }

    function isCurrentContextConversation(providerKey, sessionId, identity) {
      if (!sessionId || activeContextSessionId() !== sessionId) return false;
      if ((providerInfo().key || 'unknown') !== providerKey) return false;
      const current = currentProviderConversation();
      return current.key === identity.key && current.facet === identity.facet;
    }

    async function discardNewChatBaseline(providerKey, conversationFacet, sessionId) {
      contextSuggestionTracker.clear(contextConversationKey(providerKey, conversationFacet, sessionId));
      await saveObservedRecord(providerKey, conversationFacet, sessionId, {
        baselineTokens: 0,
        anchorMessageId: null,
        awaitingAnchor: true
      });
    }

    async function completePendingNewChatTransition(providerKey, sessionId, identity) {
      if (!pendingNewChatTransition) return false;
      if (
        pendingNewChatTransition.sessionId !== sessionId ||
        pendingNewChatTransition.toFacet !== identity.facet ||
        (pendingNewChatTransition.providerKey && pendingNewChatTransition.providerKey !== providerKey) ||
        !isConcreteConversationIdentity(identity)
      ) {
        return false;
      }
      const transition = pendingNewChatTransition;
      pendingNewChatTransition = null;
      const current = () => isCurrentContextConversation(providerKey, sessionId, identity);
      const existing = await loadObservedRecord(providerKey, identity.facet, sessionId);
      if (!current()) return false;
      if (existing) {
        contextEstimateCacheKey = '';
        await discardNewChatBaseline(providerKey, transition.fromFacet, sessionId);
        return true;
      }
      const migrated = await migrateObservedRecord({
        providerKey,
        fromConversationFacet: transition.fromFacet,
        toConversationFacet: identity.facet,
        fromSessionId: sessionId,
        toSessionId: sessionId
      });
      if (!current()) return false;
      contextEstimateCacheKey = '';
      if (migrated) {
        migrateContextSuggestion(
          contextConversationKey(providerKey, transition.fromFacet, sessionId),
          contextConversationKey(providerKey, identity.facet, sessionId)
        );
      } else {
        contextSuggestionTracker.clear(contextConversationKey(providerKey, transition.fromFacet, sessionId));
      }
      return true;
    }

    async function syncContextConversationState() {
      const providerKey = providerInfo().key || 'unknown';
      const sessionId = activeContextSessionId();
      if (!sessionId) {
        lastContextActiveSessionId = '';
        pendingNewChatTransition = null;
        pendingNewChatSubmission = null;
        return;
      }

      const identity = currentProviderConversation();
      const conversationKey = contextConversationKey(providerKey, identity.facet, sessionId);
      const current = () => isCurrentContextConversation(providerKey, sessionId, identity);
      const previous = lastProviderIdentity;

      if (lastContextActiveSessionId && lastContextActiveSessionId !== sessionId) {
        const previousSessionId = lastContextActiveSessionId;
        lastContextActiveSessionId = sessionId;
        const active = getActiveLocalSidebarSession();
        const isCompactedChild = active?.kind === 'compacted' && active?.parentSessionId === previousSessionId;
        if (isCompactedChild) {
          migrateContextSuggestion(
            contextConversationKey(providerKey, identity.facet, previousSessionId),
            conversationKey
          );
          await migrateObservedRecord({
            providerKey,
            fromConversationFacet: identity.facet,
            toConversationFacet: identity.facet,
            fromSessionId: previousSessionId,
            toSessionId: sessionId
          });
          if (!current()) return;
          contextEstimateCacheKey = '';
        }
      } else {
        lastContextActiveSessionId = sessionId;
      }
      if (pendingNewChatTransition && pendingNewChatTransition.sessionId !== sessionId) {
        pendingNewChatTransition = null;
      }
      if (!current()) return;
      lastProviderIdentity = identity;

      if (!previous) {
        if (isNewChatIdentity(identity)) {
          pendingNewChatSubmission = null;
          const existing = await loadObservedRecord(providerKey, identity.facet, sessionId);
          if (!current()) return;
          if (!existing) {
            await saveObservedRecord(providerKey, identity.facet, sessionId, {
              baselineTokens: 0,
              anchorMessageId: null,
              awaitingAnchor: true
            });
            if (!current()) return;
            contextSuggestionTracker.clear(conversationKey);
            contextEstimateCacheKey = '';
          }
        }
      } else if (previous.key !== identity.key || previous.facet !== identity.facet) {
        if (isNewChatIdentity(previous) && isConcreteConversationIdentity(identity)) {
          const verifiedFirstSubmission = consumeNewChatSubmissionEvidence(providerKey, previous);
          if (verifiedFirstSubmission) {
            pendingNewChatTransition = {
              providerKey,
              fromFacet: previous.facet,
              toFacet: identity.facet,
              sessionId
            };
            await completePendingNewChatTransition(providerKey, sessionId, identity);
          } else {
            pendingNewChatTransition = null;
            await discardNewChatBaseline(providerKey, previous.facet, sessionId);
            if (!current()) return;
            contextEstimateCacheKey = '';
          }
        } else if (isNewChatIdentity(identity)) {
          pendingNewChatTransition = null;
          pendingNewChatSubmission = null;
          await saveObservedRecord(providerKey, identity.facet, sessionId, {
            baselineTokens: 0,
            anchorMessageId: null,
            awaitingAnchor: true
          });
          if (!current()) return;
          contextSuggestionTracker.clear(conversationKey);
          contextEstimateCacheKey = '';
        } else if (isConcreteConversationIdentity(identity)) {
          pendingNewChatTransition = null;
          pendingNewChatSubmission = null;
          contextEstimateCacheKey = '';
        } else {
          pendingNewChatTransition = null;
          pendingNewChatSubmission = null;
          contextEstimateCacheKey = '';
        }
      } else if (isConcreteConversationIdentity(identity)) {
        await completePendingNewChatTransition(providerKey, sessionId, identity);
      }
    }

    function applyContextEvaluation() {
      const providerKey = contextEstimateState.providerKey || providerInfo().key || 'unknown';
      const sessionId = contextEstimateState.sessionId || activeContextSessionId();
      const conversationFacet = contextEstimateState.conversationFacet || currentProviderConversation().facet;
      const model = String(getProviderModel(providerInfo()) || '');
      const resolved = LocalChatContextMeter.resolveContextWindow(contextSettings, providerKey, model);
      const observedSource = contextEstimateState.observedSource;
      const observedActive = observedSource === 'observed' && Number.isFinite(contextEstimateState.observedTokens);
      const usage = observedActive
        ? LocalChatContextMeter.evaluateContextUsage({
            usageTokens: contextEstimateState.observedTokens,
            windowTokens: resolved.window,
            thresholds: contextSettings.thresholds
          })
        : {
            available: false,
            usageTokens:
              observedSource === 'partial' && Number.isFinite(contextEstimateState.observedTokens)
                ? Math.round(contextEstimateState.observedTokens)
                : null,
            windowTokens: resolved.window,
            percentage: null,
            percentDisplay: null,
            level: 'none',
            remainingTokens: null,
            reserveTokens: null,
            thresholds: contextSettings.thresholds,
            reason: observedSource === 'partial' ? 'partial' : 'unobserved'
          };
      contextEstimateState.usage = usage;
      contextEstimateState.level = observedActive ? usage.level : 'none';
      contextEstimateState.suggestionLevel =
        observedActive && sessionId
          ? contextSuggestionTracker.evaluate(
              contextConversationKey(providerKey, conversationFacet, sessionId),
              usage.level
            )
          : null;
    }

    function contextLevelLabel(level) {
      if (level === 'warn') return 'Warning';
      if (level === 'suggest') return 'Suggestion';
      return 'Estimated';
    }

    function renderContextSuggestion(level) {
      if (!level) return '';
      const compactionRunning = isCompactionRunning() || Boolean(compactionPresentation().running);
      const busy = compactionRunning || isFreshChatRunning();
      const warning = level === 'warn';
      const detail = warning ? 'Context nearly full.' : 'Compact older turns.';
      return `
      <div class="local-chat-context-suggestion ${warning ? 'warn' : 'suggest'}" role="status" aria-live="polite" data-local-context-suggestion="${warning ? 'warn' : 'suggest'}">
        <div class="local-chat-context-suggestion-line">
          <span class="local-chat-context-suggestion-badge">${warning ? 'Warning' : 'Suggestion'}</span>
          <span class="local-chat-context-suggestion-detail">${escapeHtml(detail)}</span>
          <button type="button" class="local-chat-context-details-toggle" data-local-sidebar-context-suggestion-dismiss aria-label="Dismiss compaction suggestion">Dismiss</button>
        </div>
        <div class="local-chat-context-suggestion-actions">
          <button type="button" class="local-chat-sidebar-new" data-local-sidebar-context-suggestion-compact aria-label="Compact older exchanges into local working context"${busy || !activeContextSessionId() ? ' disabled' : ''}>Compact</button>
          ${supportsFreshChat() ? `<button type="button" class="local-chat-sidebar-new" data-local-sidebar-context-suggestion-fresh aria-label="Compact and continue in a fresh provider chat"${busy || !activeContextSessionId() ? ' disabled' : ''}>Compact &amp; Continue</button>` : ''}
        </div>
      </div>
    `;
    }

    function renderContextMeter() {
      const providerKey = providerInfo().key || 'unknown';
      const sessionId = activeContextSessionId();
      const resolved = LocalChatContextMeter.resolveContextWindow(
        contextSettings,
        providerKey,
        String(getProviderModel(providerInfo()) || '')
      );
      const state = contextEstimateState;
      const hasEstimate = state.status === 'ready' && state.estimate && state.sessionId === sessionId;
      const usage =
        state.usage || LocalChatContextMeter.evaluateContextUsage({ usageTokens: null, windowTokens: resolved.window });
      const fmt = LocalChatContextMeter.formatEstimatedTokens;

      if (!sessionId) return '';

      const settingsButton = `<button type="button" class="local-chat-sidebar-icon local-chat-context-settings" data-local-sidebar-context-settings aria-label="Context window settings" title="Context window settings">⚙</button>`;
      const header = (statusText) => `
      <div class="local-chat-context-header">
        <div class="local-chat-context-heading"><span class="local-chat-context-label">Context</span><span class="local-chat-context-status">· ${escapeHtml(statusText)}</span></div>
        ${settingsButton}
      </div>
    `;

      if (!hasEstimate) {
        const message = state.status === 'error' ? 'Context estimate unavailable.' : 'Estimating context…';
        return `
        <div class="local-chat-context-meter" data-local-context-meter data-local-context-level="none" aria-label="Context estimate">
          ${header(state.status === 'error' ? 'unavailable' : 'estimating')}
          <div class="local-chat-context-note"${state.status === 'error' ? ' role="status"' : ''}>${escapeHtml(message)}</div>
        </div>
      `;
      }

      const estimate = state.estimate;
      const working = estimate.workingContext;
      const archived = estimate.archived;
      const compactionInfo = estimate.compaction;
      const observedTokens = state.observedTokens;
      const windowTokens = resolved.window;
      const level = state.level || 'none';
      const compact = LocalChatContextMeter.formatCompactTokens;
      let progress;
      let usageLine;
      let statusText;
      const observedSource = state.observedSource;
      if (observedSource === 'observed' && usage.available && windowTokens) {
        const percent = usage.percentDisplay;
        const clampedPercent = Math.min(100, Math.max(0, percent));
        const levelText = level === 'none' ? '' : ` · ${contextLevelLabel(level)}`;
        statusText = `${percent}% estimated${levelText}`;
        usageLine = `~${compact(observedTokens)} / ${compact(windowTokens)} est. tokens`;
        progress = `
          <div class="local-chat-context-barlevel ${escapeHtml(level)}" role="progressbar" aria-label="Estimated provider conversation usage" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${clampedPercent}" aria-valuetext="Estimated ${percent}% of the configured context window, about ${fmt(observedTokens)} of ${fmt(windowTokens)} tokens">
            <span style="width:${clampedPercent}%"></span>
          </div>
        `;
      } else if (observedSource === 'observed') {
        statusText = 'window unknown';
        usageLine = `~${compact(observedTokens)} est. tokens`;
        progress = `
          <div class="local-chat-context-barlevel unknown" role="img" aria-label="Context window unknown. Estimated provider chat usage is about ${fmt(observedTokens)} tokens.">
            <span style="width:0%"></span>
          </div>
        `;
      } else if (observedSource === 'partial') {
        statusText = 'partially observed';
        usageLine = `~${compact(observedTokens)}+ est. tokens`;
        progress = `
          <div class="local-chat-context-barlevel unknown" role="img" aria-label="Provider activity is partially observed. At least about ${fmt(observedTokens)} estimated tokens are known.">
            <span style="width:0%"></span>
          </div>
        `;
      } else {
        statusText = 'not observed';
        usageLine = 'Not observed';
        progress = `
          <div class="local-chat-context-barlevel unknown" role="img" aria-label="Provider activity is not observed.">
            <span style="width:0%"></span>
          </div>
        `;
      }

      const partialLine = estimate.partialHistory
        ? `Compacted working context (partial history: ${Number(working?.coveredMessageCount || 0)} covered, ${Number(working?.retainedMessageCount ?? estimate.messageCount ?? 0)} retained messages).`
        : 'Full archive history.';
      const workingLine = working?.available
        ? `Working context ~${fmt(working.estimatedTokens)} est. · Archived chat ~${fmt(archived?.estimatedTokens)} est.`
        : `Working context unavailable · Archived chat ~${fmt(archived?.estimatedTokens)} est.`;

      let compactionLine = '';
      if (compactionInfo?.available) {
        const retained = Number(compactionInfo.retainedMessages || 0);
        if (compactionInfo.status === 'ready') {
          const reductionPercent =
            compactionInfo.beforeTokens > 0
              ? Math.round((compactionInfo.reductionTokens / compactionInfo.beforeTokens) * 100)
              : 0;
          compactionLine = `Compaction estimate: ~${fmt(compactionInfo.beforeTokens)} → ~${fmt(compactionInfo.afterTokens)} est. tokens (saves ~${fmt(compactionInfo.reductionTokens)} est., ${reductionPercent}% reduction) · retains ${retained} messages.${compactionInfo.rebuildRequired ? ' Rebuild required.' : ''}${compactionInfo.overflow ? ' Continuation may exceed the context budget.' : ''}`;
        } else if (compactionInfo.reason === 'no_eligible_messages') {
          compactionLine = `Compaction estimate: no older exchanges eligible · retains ${retained} messages.`;
        } else if (compactionInfo.warning) {
          compactionLine = `Compaction estimate: ${escapeHtml(compactionInfo.warning.code === 'required_exchange_too_large' ? 'next exchange is too large for the input budget' : 'no summary output space in the input budget')} · retains ${retained} messages.`;
        } else {
          compactionLine = `Compaction estimate: ${escapeHtml(compactionInfo.reason || 'unavailable')} · retains ${retained} messages.`;
        }
      } else if (compactionInfo) {
        compactionLine = `Compaction estimate unavailable (${escapeHtml(compactionInfo.reason || 'unavailable')}).`;
      }

      const reservePercent = contextSettings.thresholds.reservePercent;
      const reserveLine =
        Number.isFinite(windowTokens) && windowTokens
          ? `${reservePercent}% (~${fmt(Math.floor((windowTokens * reservePercent) / 100))} est. tokens)`
          : `${reservePercent}% of configured window`;
      const sourceLine =
        observedSource === 'observed'
          ? 'Observed from a verified provider baseline plus local archive appends.'
          : observedSource === 'partial'
            ? 'Partially observed: the local archive anchor is missing.'
            : 'Provider activity is not observed. Archived history and working context are local estimates, not provider usage.';
      const detailsId = 'local-chat-context-details';
      const detailsHidden = contextDetailsExpanded ? '' : ' hidden';

      return `
      <div class="local-chat-context-meter" data-local-context-meter data-local-context-level="${escapeHtml(level)}" aria-label="Context estimate">
        ${header(statusText)}
        ${progress}
        <div class="local-chat-context-summary">
          <div class="local-chat-context-usage">${escapeHtml(usageLine)}</div>
          <button type="button" class="local-chat-context-details-toggle" data-local-sidebar-context-details aria-expanded="${contextDetailsExpanded ? 'true' : 'false'}" aria-controls="${detailsId}">${contextDetailsExpanded ? 'Hide details' : 'Details'}</button>
        </div>
        ${state.suggestionLevel ? renderContextSuggestion(state.suggestionLevel) : ''}
        <div class="local-chat-context-details" id="${detailsId}"${detailsHidden}>
          <div class="local-chat-context-breakdown">${escapeHtml(workingLine)}</div>
          ${working?.pinnedContextEstimatedTokens ? `<div class="local-chat-context-breakdown">Pins: ~${fmt(working.pinnedContextEstimatedTokens)} additional est. tokens</div>` : ''}
          <div class="local-chat-context-breakdown">${escapeHtml(partialLine)}</div>
          ${compactionLine ? `<div class="local-chat-context-breakdown">${compactionLine}</div>` : ''}
          <div class="local-chat-context-breakdown">Reply reserve: ${escapeHtml(reserveLine)}</div>
          <div class="local-chat-context-note">${escapeHtml(sourceLine)} Counts are UTF-8 byte-based estimates; local estimates only and hidden provider context is unknown.</div>
        </div>
      </div>
    `;
    }

    function refreshContextUi() {
      return refreshCompactionUi();
    }

    function contextMetadataKeyFor(sessionId, providerKey, conversationFacet) {
      const active = getActiveLocalSidebarSession();
      const summary =
        (Array.isArray(localSidebarData.sessions) ? localSidebarData.sessions : []).find(
          (session) => session.id === sessionId
        ) || active;
      return [
        sessionId,
        providerKey,
        conversationFacet || 'unknown',
        summary?.messageCount ?? '',
        summary?.updatedAt ?? '',
        summary?.pinRevision ?? 0,
        String(getProviderModel(providerInfo()) || '')
      ].join('|');
    }

    function contextCacheKeyFor(sessionId, providerKey, conversationFacet, anchorMessageId) {
      return `${contextMetadataKeyFor(sessionId, providerKey, conversationFacet)}|${anchorMessageId || ''}`;
    }

    function contextRequestMetadataMatches(sessionId, providerKey, conversationFacet, expectedMetadataKey) {
      return contextMetadataKeyFor(sessionId, providerKey, conversationFacet) === expectedMetadataKey;
    }

    async function getContinuationBudget() {
      await loadContextSettings();
      const provider = providerInfo();
      const { window } = LocalChatContextMeter.resolveContextWindow(
        contextSettings,
        provider.key,
        getProviderModel(provider)
      );
      return window
        ? Math.max(1, Math.floor((window * (100 - contextSettings.thresholds.reservePercent)) / 100))
        : null;
    }

    function compactionScopeKey() {
      const provider = providerInfo();
      return JSON.stringify([
        provider.key,
        currentProviderConversation().facet,
        location.href,
        currentLocalChatTarget()?.sessionId,
        getProviderModel(provider),
        contextSettings.providers[provider.key]?.activeModel
      ]);
    }

    async function openCompactionPreferences() {
      const target = currentLocalChatTarget();
      const page = location.href;
      await loadContextSettings();
      if (page !== location.href || target?.sessionId !== currentLocalChatTarget()?.sessionId) return;
      const provider = providerInfo();
      preferencesDialog =
        compactionPreferencesDialog.open({
          send: contextBackgroundMessage,
          dialogUrl: chromeApi?.runtime?.getURL?.('compaction-preferences-dialog.html'),
          scope: { ...target, key: compactionScopeKey(), providerKey: provider.key, providerName: provider.name },
          getScopeKey: compactionScopeKey,
          getBudget: getContinuationBudget,
          automationSettings,
          supportsFresh: supportsFreshChat(),
          start: (options) => {
            if (isCompactionRunning() || isFreshChatRunning()) {
              showToast('A compaction is already in progress.', true);
              return;
            }
            Promise.resolve(options.fresh ? startFreshChat(options) : startCompaction(options)).catch(() => {});
          },
          onSave: () => refreshContextEstimate({ force: true }).catch(() => {}),
          onError: (message) => showToast(message, true),
          focusFallback: () => document.querySelector('[data-local-sidebar-compaction-preferences]')
        }) || preferencesDialog;
    }

    async function refreshContextEstimate({ force = false } = {}) {
      preferencesDialog?.checkScope();
      const seq = ++contextEstimateSeq;
      if (!activeContextSessionId()) {
        contextEstimateState = {
          status: 'idle',
          sessionId: '',
          providerKey: '',
          conversationFacet: '',
          estimate: null,
          observedTokens: null,
          observedSource: '',
          usage: null,
          level: 'none',
          suggestionLevel: null,
          error: '',
          anchorMessageId: ''
        };
        contextEstimateCacheKey = '';
        refreshContextUi();
        return contextEstimateState;
      }

      await loadContextSettings();
      // An SPA can assign its conversation URL before the send check finishes.
      // Wait before synchronizing identity so that transition can use the result.
      if (pendingNewChatSubmission?.confirmation) await pendingNewChatSubmission.confirmation;
      if (seq !== contextEstimateSeq) return contextEstimateState;
      const providerKey = providerInfo().key || 'unknown';
      const sessionId = activeContextSessionId();
      if (!sessionId) {
        contextEstimateState = {
          status: 'idle',
          sessionId: '',
          providerKey: '',
          conversationFacet: '',
          estimate: null,
          observedTokens: null,
          observedSource: '',
          usage: null,
          level: 'none',
          suggestionLevel: null,
          error: '',
          anchorMessageId: ''
        };
        contextEstimateCacheKey = '';
        refreshContextUi();
        return contextEstimateState;
      }
      const identityBeforeSync = currentProviderConversation();
      await syncContextConversationState();
      if (seq !== contextEstimateSeq) return contextEstimateState;
      if (!isCurrentContextConversation(providerKey, sessionId, identityBeforeSync)) {
        scheduleContextEstimateRefresh();
        return contextEstimateState;
      }
      const identity = currentProviderConversation();

      const record = await loadObservedRecord(providerKey, identity.facet, sessionId);
      if (seq !== contextEstimateSeq) return contextEstimateState;
      if (!isCurrentContextConversation(providerKey, sessionId, identity)) {
        scheduleContextEstimateRefresh();
        return contextEstimateState;
      }
      const anchorMessageId = record && !record.awaitingAnchor ? record.anchorMessageId || '' : '';
      const requestMetadataKey = contextMetadataKeyFor(sessionId, providerKey, identity.facet);
      const cacheKey = contextCacheKeyFor(sessionId, providerKey, identity.facet, anchorMessageId);
      if (
        !force &&
        contextEstimateState.status === 'ready' &&
        contextEstimateState.sessionId === sessionId &&
        contextEstimateState.providerKey === providerKey &&
        contextEstimateState.conversationFacet === identity.facet &&
        contextEstimateCacheKey === cacheKey
      ) {
        return contextEstimateState;
      }

      const switchingConversation =
        contextEstimateState.sessionId !== sessionId ||
        contextEstimateState.providerKey !== providerKey ||
        contextEstimateState.conversationFacet !== identity.facet;
      contextEstimateState = {
        ...(switchingConversation
          ? { estimate: null, observedTokens: null, observedSource: '', usage: null, suggestionLevel: null }
          : {}),
        status: 'loading',
        sessionId,
        providerKey,
        conversationFacet: identity.facet,
        error: '',
        anchorMessageId
      };
      if (switchingConversation) refreshContextUi();

      try {
        if (!chromeApi?.runtime?.sendMessage) throw new Error('Browser extension APIs are unavailable.');
        const providerBudget = await getContinuationBudget();
        if (seq !== contextEstimateSeq || !isCurrentContextConversation(providerKey, sessionId, identity))
          return contextEstimateState;
        const response = await chromeApi.runtime.sendMessage({
          type: 'GET_LOCAL_CHAT_CONTEXT_ESTIMATE',
          payload: {
            sessionId,
            ...(anchorMessageId ? { anchorMessageId } : {}),
            useCompactionPreferences: true,
            providerBudget
          }
        });
        if (seq !== contextEstimateSeq) return contextEstimateState;
        if (!isCurrentContextConversation(providerKey, sessionId, identity)) {
          scheduleContextEstimateRefresh();
          return contextEstimateState;
        }
        if (!contextRequestMetadataMatches(sessionId, providerKey, identity.facet, requestMetadataKey)) {
          scheduleContextEstimateRefresh();
          return contextEstimateState;
        }
        if (!response?.ok) throw new Error(response?.error || 'Could not estimate context.');
        const estimate = response.estimate;
        if (!estimate || estimate.sessionId !== sessionId) throw new Error('Context estimate response is invalid.');

        const wasAwaitingAnchor = Boolean(record?.awaitingAnchor);
        let currentRecord = record;
        if (currentRecord?.awaitingAnchor) {
          currentRecord = {
            baselineTokens: currentRecord.baselineTokens,
            anchorMessageId: estimate.contextBoundaryMessageId || null,
            awaitingAnchor: false
          };
          await saveObservedRecord(providerKey, identity.facet, sessionId, currentRecord);
          if (seq !== contextEstimateSeq) return contextEstimateState;
          if (
            !isCurrentContextConversation(providerKey, sessionId, identity) ||
            !contextRequestMetadataMatches(sessionId, providerKey, identity.facet, requestMetadataKey)
          ) {
            scheduleContextEstimateRefresh();
            return contextEstimateState;
          }
        }
        const observed = LocalChatContextMeter.estimateObservedUsage({ record: currentRecord, estimate });
        let observedTokens = observed.tokens;
        let observedSource = observed.source;
        if (wasAwaitingAnchor && currentRecord && !currentRecord.awaitingAnchor) {
          // The anchor is established now; messages appended after it start on the next estimate.
          observedTokens = currentRecord.baselineTokens;
          observedSource = 'observed';
        }
        const resolvedAnchor =
          currentRecord && !currentRecord.awaitingAnchor ? currentRecord.anchorMessageId || '' : '';
        contextEstimateState = {
          status: 'ready',
          sessionId,
          providerKey,
          conversationFacet: identity.facet,
          estimate,
          observedTokens,
          observedSource,
          usage: null,
          level: 'none',
          suggestionLevel: null,
          error: '',
          anchorMessageId: resolvedAnchor
        };
        contextEstimateCacheKey = contextCacheKeyFor(sessionId, providerKey, identity.facet, resolvedAnchor);
        applyContextEvaluation();
        refreshContextUi();
        return contextEstimateState;
      } catch (error) {
        if (seq !== contextEstimateSeq) return contextEstimateState;
        if (!isCurrentContextConversation(providerKey, sessionId, identity)) return contextEstimateState;
        if (!contextRequestMetadataMatches(sessionId, providerKey, identity.facet, requestMetadataKey)) {
          scheduleContextEstimateRefresh();
          return contextEstimateState;
        }
        contextEstimateState = {
          ...contextEstimateState,
          status: 'error',
          error: error?.message || 'Could not estimate context.'
        };
        refreshContextUi();
        return contextEstimateState;
      }
    }

    function scheduleContextEstimateRefresh({ force = false, delay = CONTEXT_METER_DEBOUNCE_MS } = {}) {
      clearTimeout(contextEstimateTimer);
      const wait = Number.isFinite(delay) ? Math.max(0, delay) : CONTEXT_METER_DEBOUNCE_MS;
      contextEstimateTimer = setTimeout(() => {
        contextEstimateTimer = null;
        refreshContextEstimate({ force }).catch(() => {});
      }, wait);
      return contextEstimateTimer;
    }

    async function noteFreshProviderConversation({ sessionId, baselineTokens } = {}) {
      const providerKey = providerInfo().key || 'unknown';
      const safeSessionId = String(sessionId || activeContextSessionId() || '');
      if (!safeSessionId) return false;
      const identity = currentProviderConversation();
      const saved = await saveObservedRecord(providerKey, identity.facet, safeSessionId, {
        baselineTokens: Math.max(0, Math.round(Number(baselineTokens) || 0)),
        anchorMessageId: null,
        awaitingAnchor: true
      });
      const activeSessionNow = activeContextSessionId();
      if (!isCurrentContextConversation(providerKey, safeSessionId, identity) && activeSessionNow) {
        return saved;
      }
      if ((providerInfo().key || 'unknown') !== providerKey) return saved;
      if (currentProviderConversation().key !== identity.key) return saved;
      contextSuggestionTracker.clear(contextConversationKey(providerKey, identity.facet, safeSessionId));
      contextEstimateCacheKey = '';
      lastContextActiveSessionId = safeSessionId;
      lastProviderIdentity = identity;
      pendingNewChatTransition = null;
      pendingNewChatSubmission = null;
      scheduleContextEstimateRefresh({ force: true });
      return true;
    }

    function dismissContextSuggestion() {
      const providerKey = contextEstimateState.providerKey || providerInfo().key || 'unknown';
      const sessionId = contextEstimateState.sessionId || activeContextSessionId();
      const conversationFacet = contextEstimateState.conversationFacet || currentProviderConversation().facet;
      if (!sessionId) return false;
      contextSuggestionTracker.dismiss(
        contextConversationKey(providerKey, conversationFacet, sessionId),
        contextEstimateState.level
      );
      contextEstimateState.suggestionLevel = null;
      refreshContextUi();
      return true;
    }

    function openContextSettingsDialog() {
      return new Promise((resolve) => {
        if (typeof document === 'undefined' || !document.body) {
          resolve(null);
          return;
        }
        const providerKey = providerInfo().key || 'unknown';
        const providerName = providerInfo().name || 'provider';
        const settings = LocalChatContextMeter.ensureProvider(contextSettings, providerKey);
        const provider = settings.providers[providerKey];
        const activeModel = provider.activeModel || '';
        const modelWindow = activeModel ? provider.models[activeModel] : null;
        const previousFocus = document.activeElement;
        const overlay = document.createElement('div');
        overlay.id = CONTEXT_SETTINGS_MODAL_ID;
        overlay.className = 'local-chat-modal-backdrop';
        overlay.dataset.localChatProvider = providerKey;
        overlay.innerHTML = `
      <div class="local-chat-modal-card local-chat-modal-card--compact" role="dialog" aria-modal="true" aria-labelledby="localChatContextSettingsTitle">
        <div class="local-chat-modal-header">
          <div>
            <div class="local-chat-modal-eyebrow">Local Chat</div>
            <h2 id="localChatContextSettingsTitle">Context window settings</h2>
            <p>${escapeHtml(providerName)} window and compaction thresholds. Counts are local estimates only.</p>
          </div>
          <button type="button" class="local-chat-modal-close" aria-label="Close">×</button>
        </div>
        <div class="local-chat-modal-form local-chat-context-settings-form">
          <label for="localChatContextProviderWindow">Provider context window (tokens, blank = unknown)</label>
          <input id="localChatContextProviderWindow" class="local-chat-modal-input" type="number" min="${LocalChatContextMeter.MIN_WINDOW_TOKENS}" max="${LocalChatContextMeter.MAX_WINDOW_TOKENS}" step="1000" inputmode="numeric" value="${provider.window ?? ''}" />
          <label for="localChatContextModelName">Model override name (optional)</label>
          <input id="localChatContextModelName" class="local-chat-modal-input" type="text" maxlength="80" autocomplete="off" value="${escapeHtml(activeModel)}" />
          <label for="localChatContextModelWindow">Model context window (tokens)</label>
          <input id="localChatContextModelWindow" class="local-chat-modal-input" type="number" min="${LocalChatContextMeter.MIN_WINDOW_TOKENS}" max="${LocalChatContextMeter.MAX_WINDOW_TOKENS}" step="1000" inputmode="numeric" value="${modelWindow ?? ''}" />
          <div class="local-chat-context-settings-row">
            <div>
              <label for="localChatContextSuggestPercent">Suggest at %</label>
              <input id="localChatContextSuggestPercent" class="local-chat-modal-input" type="number" min="1" max="99" step="1" inputmode="numeric" value="${settings.thresholds.suggestPercent}" />
            </div>
            <div>
              <label for="localChatContextWarnPercent">Warn at %</label>
              <input id="localChatContextWarnPercent" class="local-chat-modal-input" type="number" min="1" max="100" step="1" inputmode="numeric" value="${settings.thresholds.warnPercent}" />
            </div>
            <div>
              <label for="localChatContextReservePercent">Reserve %</label>
              <input id="localChatContextReservePercent" class="local-chat-modal-input" type="number" min="0" max="50" step="1" inputmode="numeric" value="${settings.thresholds.reservePercent}" />
            </div>
          </div>
          <label for="localChatAutomationPercent">Automatic Compact at % (requires opt-in)</label>
          <input id="localChatAutomationPercent" class="local-chat-modal-input" type="number" min="1" max="99" step="1" inputmode="numeric" value="${LocalChatContextMeter.getAutomationPercent(settings)}" />
          <div class="local-chat-modal-error" data-local-chat-context-settings-error role="alert"></div>
          <div class="local-chat-modal-actions">
            <button type="button" class="local-chat-modal-button" data-local-chat-dialog-cancel>Cancel</button>
            <button type="button" class="local-chat-modal-button local-chat-modal-button--primary" data-local-chat-dialog-submit>Save</button>
          </div>
        </div>
      </div>
    `;

        const errorEl = overlay.querySelector('[data-local-chat-context-settings-error]');
        let settled = false;
        const cleanup = (value) => {
          if (settled) return;
          settled = true;
          document.removeEventListener('keydown', onKeyDown, true);
          overlay.remove();
          if (previousFocus?.focus && document.documentElement.contains(previousFocus)) {
            try {
              previousFocus.focus();
            } catch {}
          }
          resolve(value);
        };
        const readOptionalNumber = (id) => {
          const raw = String(overlay.querySelector(`#${id}`).value || '').trim();
          if (!raw) return null;
          const value = Number(raw);
          if (!Number.isFinite(value)) throw new Error('Enter whole numbers for context settings.');
          return value;
        };
        const submit = async () => {
          try {
            const providerWindow = readOptionalNumber('localChatContextProviderWindow');
            const modelName = String(overlay.querySelector('#localChatContextModelName').value || '').trim();
            const modelWindow = readOptionalNumber('localChatContextModelWindow');
            if (modelName && modelWindow === null) throw new Error('Enter a model window or clear the model name.');
            if (!modelName && modelWindow !== null) throw new Error('Enter a model name for the model window.');
            const next = LocalChatContextMeter.ensureProvider(contextSettings, providerKey);
            const nextProvider = next.providers[providerKey];
            nextProvider.window = providerWindow;
            if (modelName) {
              nextProvider.models = { ...nextProvider.models, [modelName]: modelWindow };
              nextProvider.activeModel = modelName;
            } else {
              nextProvider.activeModel = '';
            }
            next.thresholds = {
              suggestPercent: readOptionalNumber('localChatContextSuggestPercent'),
              warnPercent: readOptionalNumber('localChatContextWarnPercent'),
              reservePercent: readOptionalNumber('localChatContextReservePercent')
            };
            next.automationPercent = readOptionalNumber('localChatAutomationPercent') ?? undefined;
            const validated = LocalChatContextMeter.normalizeContextSettings(next);
            const response = await contextBackgroundMessage('SET_LOCAL_CHAT_CONTEXT_SETTINGS', {
              settings: validated
            });
            if (!response?.ok) throw new Error(response?.error || 'Could not save context settings.');
            contextSettings = validated;
            contextSettingsLoaded = true;
            contextEstimateCacheKey = '';
            cleanup(validated);
            applyContextEvaluation();
            refreshContextUi();
            refreshContextEstimate({ force: true }).catch(() => {});
          } catch (error) {
            errorEl.textContent = error.message || 'Context settings are invalid.';
          }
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
        document.addEventListener('keydown', onKeyDown, true);
        document.body.appendChild(overlay);
        const firstInput = overlay.querySelector('#localChatContextProviderWindow');
        firstInput?.focus();
        firstInput?.select?.();
      });
    }

    function updateAutomationUi(panel) {
      const mount = panel.querySelector?.('[data-local-sidebar-automation]');
      if (!mount) return;
      const state = deps.automationStatus?.() || {};
      const provider = providerInfo().name;
      const progress = getCompactionState();
      const countdown = state.status === 'countdown';
      const running = countdown || state.status === 'running';
      const labels = {
        waiting: 'Automatic Compact · Waiting for threshold',
        running:
          progress.phase === 'waiting-response'
            ? `Automatic Compact · Waiting for ${provider}`
            : progress.phase === 'validating'
              ? 'Automatic Compact · Validating memory'
              : 'Automatic Compact · Compacting',
        paused: 'Automatic Compact paused. Review this conversation and use manual Compact to recover.',
        cancelled: 'Automatic Compact cancelled before sending.',
        'disable-failed': 'Automatic Compact stopped in this tab. Retry Disable to save it across tabs.',
        complete: 'Automatic Compact completed. Local memory saved.'
      };
      let label =
        state.enabled || (state.status === 'paused' && state.pausedAutomatic) ? labels[state.status] || '' : '';
      if (state.settingsChanged && !state.enabled)
        label = 'Automatic Compact is off. Review changed settings to enable it again.';
      if (state.status === 'disable-failed') label = labels[state.status];
      if (state.pauseReason === 'automatic_capacity' && state.status === 'paused' && !state.settingsChanged) {
        label =
          'Automatic Compact paused. Estimated provider space cannot fit the full run. Review a manual plan or use Load past in a fresh chat.';
      }
      if (
        state.enabled &&
        state.currentConfig !== state.config &&
        !running &&
        !['paused', 'disable-failed'].includes(state.status)
      ) {
        label = 'Automatic Compact paused. Review updated defaults in Compaction settings.';
      }
      if (countdown) {
        const preset = state.preferences?.preset || state.preset;
        const percent = Math.floor((state.used / state.window) * 100);
        label = `Automatic Compact to ${provider} in 10 seconds · ~${percent}% of window, ${state.threshold}% trigger · ${preset} · messages ${state.start}–${state.end} · ~${state.estimate} requests`;
      }
      if (state.dispatched && (running || state.status === 'paused'))
        label += ' A dispatched request may finish and remain in the provider chat.';
      mount.hidden = !label;
      const announcement = mount.querySelector('[role="status"]');
      if (announcement.textContent !== label) announcement.textContent = label;
      mount.querySelector('[data-automation-seconds]').textContent = countdown ? `${state.seconds}s` : '';
      mount.querySelector('[data-local-sidebar-automation-cancel]').hidden = !running || !state.runId;
      mount.querySelector('[data-local-sidebar-automation-disable]').hidden =
        !state.enabled && state.status !== 'disable-failed';
    }

    function focusRestorePlan(element) {
      if (!element?.matches) return null;
      if (element.matches('[data-local-sidebar-automation-cancel], [data-local-sidebar-automation-disable]')) {
        return [
          `[${element.hasAttribute('data-local-sidebar-automation-cancel') ? 'data-local-sidebar-automation-cancel' : 'data-local-sidebar-automation-disable'}]:not([hidden])`,
          '[data-local-sidebar-compaction-preferences]'
        ];
      }
      if (element.matches('[data-local-sidebar-cancel-compaction]'))
        return ['[data-local-sidebar-cancel-compaction]', '[data-local-sidebar-refresh]'];
      if (element.matches('[data-local-sidebar-dismiss-compaction]'))
        return ['[data-local-sidebar-dismiss-compaction]', '[data-local-sidebar-compact]:enabled'];
      if (element.matches('[data-local-sidebar-rebuild]'))
        return [
          '[data-local-sidebar-cancel-compaction]',
          '[data-local-sidebar-rebuild]:enabled',
          '[data-local-sidebar-refresh]'
        ];
      if (element.matches('[data-local-sidebar-compact]'))
        return [
          '[data-local-sidebar-cancel-compaction]',
          '[data-local-sidebar-compact]:enabled',
          '[data-local-sidebar-refresh]'
        ];
      if (element.matches('[data-local-sidebar-fresh-chat]'))
        return [
          '[data-local-sidebar-cancel-compaction]',
          '[data-local-sidebar-fresh-chat]:enabled',
          '[data-local-sidebar-compact]:enabled',
          '[data-local-sidebar-refresh]'
        ];
      if (element.matches('[data-local-sidebar-context-suggestion-dismiss]'))
        return ['[data-local-sidebar-context-suggestion-dismiss]', '[data-local-sidebar-context-settings]'];
      if (element.matches('[data-local-sidebar-context-suggestion-compact]'))
        return [
          '[data-local-sidebar-cancel-compaction]',
          '[data-local-sidebar-context-suggestion-compact]:enabled',
          '[data-local-sidebar-compact]:enabled',
          '[data-local-sidebar-context-settings]'
        ];
      if (element.matches('[data-local-sidebar-context-suggestion-fresh]'))
        return [
          '[data-local-sidebar-cancel-compaction]',
          '[data-local-sidebar-context-suggestion-fresh]:enabled',
          '[data-local-sidebar-fresh-chat]:enabled',
          '[data-local-sidebar-context-settings]'
        ];
      if (element.matches('[data-local-sidebar-context-details]')) return ['[data-local-sidebar-context-details]'];
      if (element.matches('[data-local-sidebar-context-settings]')) return ['[data-local-sidebar-context-settings]'];
      if (element.matches('[data-local-sidebar-compaction-preferences]'))
        return ['[data-local-sidebar-compaction-preferences]'];
      if (element.matches('[data-local-sidebar-refresh]')) return ['[data-local-sidebar-refresh]'];
      if (element.matches('[data-local-sidebar-pin-select]')) {
        const sessionId = element.getAttribute('data-local-sidebar-session-id') || '';
        return [`[data-local-sidebar-pin-select][data-local-sidebar-session-id="${sessionId.replace(/"/g, '\\"')}"]`];
      }
      if (element.matches('.local-chat-sidebar-chat[data-local-sidebar-session-id]')) {
        const sessionId = element.getAttribute('data-local-sidebar-session-id') || '';
        return [`.local-chat-sidebar-chat[data-local-sidebar-session-id="${sessionId.replace(/"/g, '\\"')}"]`];
      }
      if (element.matches('.local-chat-sidebar-folder[data-local-sidebar-folder-id]')) {
        const folderId = element.getAttribute('data-local-sidebar-folder-id') || '';
        return [`.local-chat-sidebar-folder[data-local-sidebar-folder-id="${folderId.replace(/"/g, '\\"')}"]`];
      }
      if (element.matches('[data-local-sidebar-new-folder]')) return ['[data-local-sidebar-new-folder]'];
      if (element.matches('[data-local-sidebar-new]')) return ['[data-local-sidebar-new]'];
      return null;
    }

    function renderLocalSidebarPanel(panel) {
      const folders = Array.isArray(localSidebarData.folders) ? localSidebarData.folders : [];
      const compaction = compactionPresentation();
      const sessions = Array.isArray(localSidebarData.sessions) ? localSidebarData.sessions : [];
      const counts = folderCountsForLocalSidebar(sessions);
      const selectedFolderId = localSidebarSelectedFolderId || null;
      const selectedFolderExists =
        !selectedFolderId || selectedFolderId === 'unfiled' || folders.some((folder) => folder.id === selectedFolderId);

      if (!selectedFolderExists) localSidebarSelectedFolderId = null;

      const folderButtons = [
        localSidebarFolderButton(
          '',
          'All conversations',
          'Everything local',
          counts.all,
          !localSidebarSelectedFolderId
        ),
        localSidebarFolderButton(
          'unfiled',
          'Unfiled',
          'No local folder',
          counts.unfiled,
          localSidebarSelectedFolderId === 'unfiled'
        ),
        '<div class="local-chat-sidebar-folder-separator" aria-hidden="true"></div>',
        ...folders.map((folder) =>
          localSidebarFolderButton(
            folder.id,
            folder.name || 'Untitled folder',
            'Local folder',
            counts[folder.id] || 0,
            localSidebarSelectedFolderId === folder.id
          )
        )
      ].join('');

      const filtered = sessionsForLocalSidebarFolder(localSidebarSelectedFolderId, sessions).slice(
        0,
        LOCAL_SIDEBAR_MAX_CHATS
      );
      const chatButtons = filtered.length
        ? filtered
            .map((session) => {
              const active = localSidebarData.activeSessionId === session.id;
              const pending = localSidebarPendingSessionId === session.id;
              const actions = localSidebarChatActions(session.id);
              return `
      <div class="local-chat-sidebar-chat-entry${active ? ' active-entry' : ''}" data-local-sidebar-session-id="${escapeHtml(session.id)}">
        <div class="local-chat-sidebar-managed-row local-chat-sidebar-chat-row has-actions${active ? ' active-row' : ''}${pending ? ' loading-row' : ''}" data-local-sidebar-session-id="${escapeHtml(session.id)}">
          <button type="button" class="local-chat-sidebar-item local-chat-sidebar-chat${active ? ' active' : ''}${pending ? ' loading' : ''}" data-local-sidebar-session-id="${escapeHtml(session.id)}" ${pending ? 'disabled' : ''}>
            <span class="local-chat-sidebar-item-main">
              <span class="local-chat-sidebar-title">${escapeHtml(session.title || 'Untitled chat')}</span>
              <span class="local-chat-sidebar-meta">${escapeHtml(session.dateFolder || '')}${session.messageCount !== undefined ? ` · ${Number(session.messageCount || 0)} messages` : ''}${session.kind === 'compacted' ? ' · Compacted' : ''}${session.updatedAt ? ` · ${escapeHtml(formatLocalDate(session.updatedAt))}` : ''}</span>
            </span>
          </button>
          ${actions}
        </div>
        ${active ? renderLocalSidebarChatFolderSelect(session, folders) : ''}
      </div>
    `;
            })
            .join('')
        : `
    <div class="local-chat-sidebar-empty">No local chats in ${escapeHtml(folderLabelForLocalSidebar(localSidebarSelectedFolderId, folders))}.</div>
  `;

      // Read immediately before replacing the list so scrolling during a fetch is preserved.
      const activeControl = panel.ownerDocument?.activeElement;
      const focusPlan = activeControl && panel.contains?.(activeControl) ? focusRestorePlan(activeControl) : null;
      const panelScrollTop = panel.scrollTop;
      const previousList = panel.querySelector?.('.local-chat-sidebar-chat-list');
      const folderKey = localSidebarSelectedFolderId || '';
      const scrollTop = previousList?.dataset.folderKey === folderKey ? previousList.scrollTop : 0;
      const hasActiveContextSuggestion =
        Boolean(contextEstimateState.suggestionLevel) &&
        contextEstimateState.sessionId === (localSidebarData.activeSessionId || localSidebarData.active?.id || '');

      const automationMount = panel.querySelector?.('[data-local-sidebar-automation]');
      panel.innerHTML = `
    <div class="local-chat-sidebar-header">
      <div>
        <div class="local-chat-sidebar-eyebrow">Local Chat</div>
        <div class="local-chat-sidebar-heading">Folders & chats</div>
      </div>
      <div class="local-chat-sidebar-section-actions">
        <button type="button" class="local-chat-sidebar-icon" data-local-sidebar-compaction-preferences aria-label="Compaction settings" title="Compaction settings">⚙</button>
        <button type="button" class="local-chat-sidebar-icon" data-local-sidebar-refresh title="Refresh local folders and chats">↻</button>
      </div>
    </div>
    ${localSidebarError ? `<div class="local-chat-sidebar-error">${escapeHtml(localSidebarError)}</div>` : ''}
    ${renderContextMeter()}
    <div class="local-chat-sidebar-subtitle" data-local-sidebar-automation hidden>
      <span role="status" aria-live="polite"></span> <span data-automation-seconds aria-hidden="true"></span>
      <button type="button" class="local-chat-sidebar-new" data-local-sidebar-automation-cancel hidden>Cancel automatic Compact</button>
      <button type="button" class="local-chat-sidebar-new" data-local-sidebar-automation-disable hidden>Disable automatic Compact</button>
    </div>
    <div class="local-chat-sidebar-section">
      <div class="local-chat-sidebar-section-row">
        <div class="local-chat-sidebar-section-title">Local folders</div>
        <button type="button" class="local-chat-sidebar-new" data-local-sidebar-new-folder title="Create a new local folder">New folder</button>
      </div>
      <div class="local-chat-sidebar-list">${folderButtons}</div>
    </div>
    <div class="local-chat-sidebar-section local-chat-sidebar-chats-section">
      <div class="local-chat-sidebar-section-row">
        <div class="local-chat-sidebar-section-title">Local chats</div>
        <div class="local-chat-sidebar-section-actions">
          ${
            hasActiveContextSuggestion
              ? ''
              : `<button type="button" class="local-chat-sidebar-new" data-local-sidebar-compact title="Compact the active local chat into continuation context"${localSidebarData.activeSessionId && !compaction.running && !isFreshChatRunning() ? '' : ' disabled'}>${escapeHtml(compaction.buttonLabel)}</button>
          ${supportsFreshChat() ? `<button type="button" class="local-chat-sidebar-new" data-local-sidebar-fresh-chat${localSidebarData.activeSessionId && !compaction.running && !isFreshChatRunning() ? '' : ' disabled'}>Compact &amp; Continue</button>` : ''}`
          }
          <button type="button" class="local-chat-sidebar-new" data-local-sidebar-rebuild${localSidebarData.activeSessionId && !compaction.running && !isFreshChatRunning() ? '' : ' disabled'}>Rebuild from original archive</button>
          <button type="button" class="local-chat-sidebar-new" data-local-sidebar-new title="Create a new local chat session">New chat</button>
        </div>
      </div>
      ${renderCompactionStatus(compaction)}
      <div class="local-chat-sidebar-subtitle">${escapeHtml(folderLabelForLocalSidebar(localSidebarSelectedFolderId, folders))}</div>
      <div class="local-chat-sidebar-list local-chat-sidebar-chat-list" data-folder-key="${escapeHtml(folderKey)}">${chatButtons}</div>
    </div>
  `;
      if (automationMount) panel.querySelector?.('[data-local-sidebar-automation]').replaceWith(automationMount);
      updateAutomationUi(panel);
      if (scrollTop) panel.querySelector('.local-chat-sidebar-chat-list').scrollTop = scrollTop;
      if (panelScrollTop) panel.scrollTop = panelScrollTop;
      if (focusPlan) {
        let restore = null;
        for (const selector of focusPlan) {
          restore = panel.querySelector(selector);
          if (restore) break;
        }
        restore?.focus({ preventScroll: true });
      }
    }

    function refreshCompactionUi() {
      if (typeof document === 'undefined') return false;
      const panel = document.querySelector(`[${LOCAL_SIDEBAR_MARKER}]`);
      if (!panel) return false;
      renderLocalSidebarPanel(panel);
      return true;
    }

    async function requestLocalSidebarData(force = false) {
      if (!shouldShowLocalSidebarReplacement()) return localSidebarData;
      const now = Date.now();
      if (!force && localSidebarRefreshPromise) return localSidebarRefreshPromise;
      if (!force && now - localSidebarLastFetchAt < LOCAL_SIDEBAR_REFRESH_MS) return localSidebarData;

      const request = chromeApi.runtime
        .sendMessage({
          type: 'LIST_LOCAL_SIDEBAR',
          payload: { limit: 500 }
        })
        .then((response) => {
          if (request !== localSidebarRefreshPromise) return localSidebarData;
          if (!response?.ok) throw new Error(response?.error || 'Could not load local sidebar.');
          localSidebarData = {
            folders: Array.isArray(response.folders) ? response.folders : [],
            sessions: Array.isArray(response.sessions) ? response.sessions : [],
            activeSessionId: response.activeSessionId || response.active?.sessionId || null,
            activeSession: response.active?.session || null
          };
          localSidebarError = '';
          localSidebarLastFetchAt = Date.now();
          void Promise.resolve(automationSettings('status')).catch(() => {});
          return localSidebarData;
        })
        .catch((error) => {
          if (request !== localSidebarRefreshPromise) return localSidebarData;
          localSidebarError = error.message || 'Could not load local folders and chats.';
          if (isLocalChatAppConnectionError(error?.message)) {
            setLocalChatAppAvailability(false, localSidebarError);
          }
          throw error;
        })
        .finally(() => {
          if (request === localSidebarRefreshPromise) localSidebarRefreshPromise = null;
        });

      localSidebarRefreshPromise = request;
      return request;
    }

    function invalidateLocalSidebarCache() {
      localSidebarLastFetchAt = 0;
      if (shouldShowLocalSidebarReplacement()) {
        requestLocalSidebarData(true)
          .then(() => {
            renderLocalSidebarReplacement();
            scheduleContextEstimateRefresh();
          })
          .catch(() => renderLocalSidebarReplacement());
      }
    }

    function getOrCreateLocalSidebarPanel(root) {
      let panel = document.querySelector(`[${LOCAL_SIDEBAR_MARKER}]`);
      if (!panel) {
        panel = document.createElement('div');
        panel.className = 'local-chat-sidebar-panel';
        if (['claude', 'gemini', 'deepseek'].includes(providerInfo().key)) {
          panel.classList.add('local-chat-sidebar-scrollable');
          panel.tabIndex = 0;
          panel.setAttribute('role', 'region');
          panel.setAttribute('aria-label', 'Local folders and chats');
        }
        panel.setAttribute(LOCAL_SIDEBAR_MARKER, 'true');
        panel.addEventListener('pointerdown', handleLocalPinSelectInteractionEvent, true);
        panel.addEventListener('mousedown', handleLocalPinSelectInteractionEvent, true);
        panel.addEventListener('click', handleLocalSidebarClick);
        panel.addEventListener('focusin', handleLocalPinSelectInteractionEvent, true);
        panel.addEventListener('change', handleLocalSidebarChange);
      }

      panel.__localChatSidebarRoot = root;
      return panel;
    }

    function placeLocalSidebarPanel(root, panel, hiddenSections = []) {
      if (!root || !panel) return;

      if (isChatGptProvider()) {
        // In the current ChatGPT app shell, only children of this scrolling host are
        // visible as conversation content. Appending to the outer left-panel shell
        // leaves the Local Chat panel in the DOM but outside the visible chat list.
        const scrollHost =
          (root.matches?.('[data-app-action-sidebar-scroll]') ? root : null) ||
          root.querySelector?.('[data-app-action-sidebar-scroll]') ||
          document.querySelector?.('[data-app-action-sidebar-scroll]');

        if (scrollHost) {
          if (panel.parentElement !== scrollHost) scrollHost.prepend(panel);
          return;
        }
      }

      const insertionTarget =
        hiddenSections.find((section) => section.parentElement === root) || hiddenSections[0] || null;

      if (insertionTarget?.parentElement) {
        if (panel.nextSibling !== insertionTarget) insertionTarget.parentElement.insertBefore(panel, insertionTarget);
      } else if (panel.parentElement !== root) {
        root.appendChild(panel);
      }
    }

    function fitScrollableSidebar(panel) {
      if (!panel.classList.contains('local-chat-sidebar-scrollable')) return;

      // Claude, Gemini and DeepSeek can clip the history area below their own navigation.
      // Fit the panel inside the viewport and any smaller clipping ancestors.
      const rect = panel.getBoundingClientRect();
      let bottom = window.innerHeight;
      for (let node = panel.parentElement; node && node !== document.body; node = node.parentElement) {
        if (window.getComputedStyle(node).overflowY !== 'visible' && node.clientHeight) {
          bottom = Math.min(bottom, node.getBoundingClientRect().top + node.clientTop + node.clientHeight);
        }
      }

      // Leave room for provider controls following the history in normal flow.
      let footerHeight = 0;
      for (let next = panel.nextElementSibling; next; next = next.nextElementSibling) {
        const sibling = next.getBoundingClientRect();
        if (
          sibling.height &&
          sibling.top >= rect.bottom &&
          !['absolute', 'fixed'].includes(window.getComputedStyle(next).position)
        ) {
          footerHeight = Math.max(footerHeight, sibling.bottom - rect.bottom);
        }
      }
      const reserved = Math.ceil(window.innerHeight - bottom + Math.max(0, rect.top) + footerHeight + 8);
      if (reserved < window.innerHeight) panel.style.maxHeight = `calc(100dvh - ${reserved}px)`;
    }

    function renderLocalSidebarReplacement() {
      const panel = document.querySelector(`[${LOCAL_SIDEBAR_MARKER}]`);
      if (panel) renderLocalSidebarPanel(panel);
    }

    async function refreshLocalSidebarReplacement(force = false) {
      if (!shouldShowLocalSidebarReplacement() || (isChatGptProvider() && !hasVisibleComposer())) {
        removeLocalSidebarReplacement();
        return;
      }

      const root = findProviderSidebarRoot();
      if (!root) return;

      const hiddenSections = hideNativeProviderSidebarSections(root);
      const panel = getOrCreateLocalSidebarPanel(root);
      placeLocalSidebarPanel(root, panel, hiddenSections);

      const hasRenderedContent = Boolean(panel.innerHTML.trim());
      const cacheIsFresh =
        localSidebarLastFetchAt > 0 && Date.now() - localSidebarLastFetchAt < LOCAL_SIDEBAR_REFRESH_MS;

      if (!force && hasRenderedContent && cacheIsFresh && !localSidebarError) {
        fitScrollableSidebar(panel);
        return;
      }

      if (!hasRenderedContent) {
        panel.innerHTML = '<div class="local-chat-sidebar-loading">Loading local folders and chats…</div>';
      }

      try {
        await requestLocalSidebarData(force);
      } catch {}

      renderLocalSidebarPanel(panel);
      fitScrollableSidebar(panel);
      updateLoadPastControls();
      scheduleContextEstimateRefresh();
    }

    function removeLocalSidebarReplacement() {
      document.querySelectorAll?.(`[${LOCAL_SIDEBAR_MARKER}]`).forEach((panel) => panel.remove());
      restoreNativeProviderSidebarSections();
    }

    function scheduleLocalSidebarRefresh(force = false) {
      if (!shouldShowLocalSidebarReplacement()) {
        removeLocalSidebarReplacement();
        return;
      }

      refreshLocalSidebarReplacement(force).catch(() => renderLocalSidebarReplacement());
    }

    async function setLocalSidebarFolder(folderId) {
      localSidebarSelectedFolderId = folderId || null;
      renderLocalSidebarReplacement();
      try {
        await (chromeApi.storage.sync || chromeApi.storage.local).set({
          [LOCAL_SIDEBAR_STORAGE_KEY]: localSidebarSelectedFolderId || ''
        });
      } catch {}
    }

    async function selectLocalSidebarSession(sessionId) {
      cancelPendingSidebarLoad();
      if (!sessionId) return;

      if (ensureTemporaryChatUrlForLocalMode({ force: true, pendingSessionId: sessionId })) return;

      localSidebarPendingSessionId = sessionId;
      renderLocalSidebarReplacement();

      const sidebarSession = (Array.isArray(localSidebarData.sessions) ? localSidebarData.sessions : []).find(
        (session) => session.id === sessionId
      );
      const fallbackTitle = sidebarSession?.title || 'selected conversation';

      try {
        const response = await loadContinuation(sessionId);
        if (!response) return;
        const title = response.session?.title || response.sessionTitle || fallbackTitle;
        showToast(`Loaded local chat → ${title}. Future saves go there.`);
        scheduleLocalSidebarRefresh(true);
      } catch (error) {
        showToast(error.message || 'Could not select local chat.', true);
      } finally {
        if (localSidebarPendingSessionId === sessionId) localSidebarPendingSessionId = '';
        renderLocalSidebarReplacement();
      }
    }

    function openLocalChatTextDialog({ title, label = 'Name', defaultValue = '', submitText = 'Save' } = {}) {
      return new Promise((resolve) => {
        const overlay = document.createElement('div');
        overlay.className = 'local-chat-modal-backdrop';
        overlay.dataset.localChatProvider = providerInfo().key || 'unknown';
        overlay.innerHTML = `
      <div class="local-chat-modal-card local-chat-modal-card--compact" role="dialog" aria-modal="true" aria-label="${escapeHtml(title || 'Local Chat input')}">
        <div class="local-chat-modal-header">
          <div>
            <div class="local-chat-modal-eyebrow">Local Chat</div>
            <h2>${escapeHtml(title || 'Enter a value')}</h2>
            <p>${escapeHtml(label)}</p>
          </div>
          <button type="button" class="local-chat-modal-close" aria-label="Close">×</button>
        </div>
        <div class="local-chat-modal-form">
          <input class="local-chat-modal-input" type="text" autocomplete="off" aria-label="${escapeHtml(label)}" />
          <div class="local-chat-modal-actions">
            <button type="button" class="local-chat-modal-button" data-local-chat-dialog-cancel>Cancel</button>
            <button type="button" class="local-chat-modal-button local-chat-modal-button--primary" data-local-chat-dialog-submit>${escapeHtml(submitText)}</button>
          </div>
        </div>
      </div>
    `;

        const input = overlay.querySelector('input');
        const cleanup = (value) => {
          document.removeEventListener('keydown', onKeyDown, true);
          overlay.remove();
          resolve(value);
        };
        const onKeyDown = (event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            cleanup(null);
          }
          if (event.key === 'Enter') {
            event.preventDefault();
            cleanup(input.value);
          }
        };

        overlay.addEventListener('click', (event) => {
          if (
            event.target === overlay ||
            event.target.closest?.('[data-local-chat-dialog-cancel], .local-chat-modal-header .local-chat-modal-close')
          )
            cleanup(null);
          if (event.target.closest?.('[data-local-chat-dialog-submit]')) cleanup(input.value);
        });

        document.addEventListener('keydown', onKeyDown, true);
        document.documentElement.appendChild(overlay);
        input.value = defaultValue || '';
        requestAnimationFrame(() => {
          input.focus();
          input.select();
        });
      });
    }

    function openLocalChatConfirmDialog({ title, message, confirmText = 'Delete' } = {}) {
      return new Promise((resolve) => {
        const overlay = document.createElement('div');
        overlay.className = 'local-chat-modal-backdrop';
        overlay.dataset.localChatProvider = providerInfo().key || 'unknown';
        overlay.innerHTML = `
      <div class="local-chat-modal-card local-chat-modal-card--compact" role="dialog" aria-modal="true" aria-label="${escapeHtml(title || 'Confirm action')}">
        <div class="local-chat-modal-header">
          <div>
            <div class="local-chat-modal-eyebrow">Local Chat</div>
            <h2>${escapeHtml(title || 'Confirm action')}</h2>
            <p>${escapeHtml(message || '')}</p>
          </div>
          <button type="button" class="local-chat-modal-close" aria-label="Close">×</button>
        </div>
        <div class="local-chat-modal-footer">
          <button type="button" class="local-chat-modal-button" data-local-chat-dialog-cancel>Cancel</button>
          <button type="button" class="local-chat-modal-button local-chat-modal-button--danger" data-local-chat-dialog-submit>${escapeHtml(confirmText)}</button>
        </div>
      </div>
    `;

        const cleanup = (value) => {
          document.removeEventListener('keydown', onKeyDown, true);
          overlay.remove();
          resolve(value);
        };
        const onKeyDown = (event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            cleanup(false);
          }
          if (event.key === 'Enter') {
            event.preventDefault();
            cleanup(true);
          }
        };

        overlay.addEventListener('click', (event) => {
          if (
            event.target === overlay ||
            event.target.closest?.('[data-local-chat-dialog-cancel], .local-chat-modal-header .local-chat-modal-close')
          )
            cleanup(false);
          if (event.target.closest?.('[data-local-chat-dialog-submit]')) cleanup(true);
        });

        document.addEventListener('keydown', onKeyDown, true);
        document.documentElement.appendChild(overlay);
      });
    }

    async function createLocalSessionFromSidebar() {
      const { name, key } = providerInfo();
      const title = await openLocalChatTextDialog({
        title: 'Name the new local chat',
        label: 'Session name',
        submitText: 'Create'
      });
      if (title === null) return;

      const trimmedTitle = title.trim();
      if (!trimmedTitle) {
        showToast('Session name cannot be empty.', true);
        return;
      }

      const pinnedFolderId =
        localSidebarSelectedFolderId && localSidebarSelectedFolderId !== 'unfiled'
          ? localSidebarSelectedFolderId
          : null;

      try {
        const response = await chromeApi.runtime.sendMessage({
          type: 'CREATE_LOCAL_CHAT_SESSION',
          payload: {
            title: trimmedTitle,
            provider: name,
            providerKey: key,
            pinnedFolderId
          }
        });

        if (!response?.ok) throw new Error(response?.error || 'Could not create session.');
        localSidebarData.activeSessionId = response.sessionId || null;
        showToast(`New local chat active → ${response.sessionTitle || trimmedTitle}`);
        scheduleLocalSidebarRefresh(true);
      } catch (error) {
        showToast(error.message || 'Could not create local session.', true);
      }
    }

    async function createLocalFolderFromSidebar() {
      const title = await openLocalChatTextDialog({
        title: 'Name the new local folder',
        label: 'Folder name',
        submitText: 'Create'
      });
      if (title === null) return;

      const trimmedTitle = title.trim();
      if (!trimmedTitle) {
        showToast('Folder name cannot be empty.', true);
        return;
      }

      try {
        const response = await chromeApi.runtime.sendMessage({
          type: 'CREATE_LOCAL_CHAT_FOLDER',
          payload: { name: trimmedTitle }
        });

        if (!response?.ok) throw new Error(response?.error || 'Could not create folder.');
        localSidebarSelectedFolderId = response.folder?.id || null;
        try {
          await (chromeApi.storage.sync || chromeApi.storage.local).set({
            [LOCAL_SIDEBAR_STORAGE_KEY]: localSidebarSelectedFolderId || ''
          });
        } catch {}
        showToast(`New local folder created → ${response.folder?.name || trimmedTitle}`);
        scheduleLocalSidebarRefresh(true);
      } catch (error) {
        showToast(error.message || 'Could not create local folder.', true);
      }
    }

    async function updateLocalSidebarSessionFolder(sessionId, pinnedFolderId) {
      if (!sessionId) return;

      try {
        const response = await chromeApi.runtime.sendMessage({
          type: 'UPDATE_LOCAL_CHAT_SESSION_FOLDER',
          payload: { sessionId, pinnedFolderId: pinnedFolderId || null }
        });

        if (!response?.ok) throw new Error(response?.error || 'Could not update folder.');

        const updatedSession = response.session || null;
        const sessions = Array.isArray(localSidebarData.sessions) ? localSidebarData.sessions : [];
        localSidebarData.sessions = sessions.map((session) =>
          session.id === sessionId
            ? {
                ...session,
                ...(updatedSession || {}),
                pinnedFolderId: updatedSession?.pinnedFolderId || pinnedFolderId || null
              }
            : session
        );

        if (localSidebarData.activeSessionId === sessionId || localSidebarData.activeSession?.id === sessionId) {
          localSidebarData.activeSession = {
            ...(localSidebarData.activeSession || {}),
            ...(updatedSession || {}),
            id: sessionId,
            pinnedFolderId: updatedSession?.pinnedFolderId || pinnedFolderId || null
          };
        }

        const folderName = pinnedFolderId
          ? (localSidebarData.folders || []).find((folder) => folder.id === pinnedFolderId)?.name || 'selected folder'
          : 'No pinned folder';
        updateLoadPastControls({ force: true });
        showToast(`Updated selected chat folder → ${folderName}`);
        scheduleLocalSidebarRefresh(true);
      } catch (error) {
        showToast(error.message || 'Could not update selected chat folder.', true);
        scheduleLocalSidebarRefresh(true);
      }
    }

    function localSidebarSessionById(sessionId) {
      return (
        (Array.isArray(localSidebarData.sessions) ? localSidebarData.sessions : []).find(
          (session) => session.id === sessionId
        ) || null
      );
    }

    function localSidebarFolderById(folderId) {
      return (
        (Array.isArray(localSidebarData.folders) ? localSidebarData.folders : []).find(
          (folder) => folder.id === folderId
        ) || null
      );
    }

    async function renameLocalSidebarSession(sessionId) {
      if (!sessionId) return;

      const session =
        localSidebarSessionById(sessionId) ||
        (getActiveLocalSidebarSession()?.id === sessionId ? getActiveLocalSidebarSession() : null);
      const currentTitle = session?.title || 'Untitled chat';
      const title = await openLocalChatTextDialog({
        title: 'Rename local chat',
        label: 'Session name',
        defaultValue: currentTitle,
        submitText: 'Rename'
      });
      if (title === null) return;

      const trimmedTitle = title.trim();
      if (!trimmedTitle) {
        showToast('Chat title cannot be empty.', true);
        return;
      }

      try {
        const response = await chromeApi.runtime.sendMessage({
          type: 'UPDATE_LOCAL_CHAT_SESSION_TITLE',
          payload: { sessionId, title: trimmedTitle }
        });

        if (!response?.ok) throw new Error(response?.error || 'Could not rename local chat.');

        const updatedSession = response.session || { id: sessionId, title: trimmedTitle };
        const sessions = Array.isArray(localSidebarData.sessions) ? localSidebarData.sessions : [];
        localSidebarData.sessions = sessions.map((item) =>
          item.id === sessionId ? { ...item, ...updatedSession, title: updatedSession.title || trimmedTitle } : item
        );

        if (localSidebarData.activeSessionId === sessionId || localSidebarData.activeSession?.id === sessionId) {
          localSidebarData.activeSession = {
            ...(localSidebarData.activeSession || {}),
            ...updatedSession,
            id: sessionId,
            title: updatedSession.title || trimmedTitle
          };
        }

        showToast(`Renamed local chat → ${updatedSession.title || trimmedTitle}`);
        scheduleLocalSidebarRefresh(true);
      } catch (error) {
        showToast(error.message || 'Could not rename local chat.', true);
        scheduleLocalSidebarRefresh(true);
      }
    }

    async function deleteLocalSidebarSession(sessionId) {
      if (!sessionId) return;

      const session =
        localSidebarSessionById(sessionId) ||
        (getActiveLocalSidebarSession()?.id === sessionId ? getActiveLocalSidebarSession() : null);
      const title = session?.title || 'Untitled chat';
      const confirmed = await openLocalChatConfirmDialog({
        title: 'Delete local chat?',
        message: `"${title}" will be moved to Trash in the local web app.`,
        confirmText: 'Move to Trash'
      });
      if (!confirmed) return;

      localSidebarPendingSessionId = sessionId;
      renderLocalSidebarReplacement();

      try {
        const response = await chromeApi.runtime.sendMessage({
          type: 'DELETE_LOCAL_CHAT_SESSION',
          payload: { sessionId }
        });

        if (!response?.ok) throw new Error(response?.error || 'Could not delete local chat.');

        localSidebarData.sessions = (Array.isArray(localSidebarData.sessions) ? localSidebarData.sessions : []).filter(
          (item) => item.id !== sessionId
        );

        const wasActive =
          localSidebarData.activeSessionId === sessionId || localSidebarData.activeSession?.id === sessionId;
        if (wasActive) {
          localSidebarData.activeSessionId = null;
          localSidebarData.activeSession = null;
          try {
            await replaceComposerWithText('');
          } catch {}
        }

        showToast(`Deleted local chat → ${title}`);
        scheduleLocalSidebarRefresh(true);
      } catch (error) {
        showToast(error.message || 'Could not delete local chat.', true);
        scheduleLocalSidebarRefresh(true);
      } finally {
        localSidebarPendingSessionId = '';
        renderLocalSidebarReplacement();
      }
    }

    async function renameLocalSidebarFolder(folderId) {
      if (!folderId || folderId === 'unfiled') return;

      const folder = localSidebarFolderById(folderId);
      const currentName = folder?.name || 'Untitled folder';
      const name = await openLocalChatTextDialog({
        title: 'Rename local folder',
        label: 'Folder name',
        defaultValue: currentName,
        submitText: 'Rename'
      });
      if (name === null) return;

      const trimmedName = name.trim();
      if (!trimmedName) {
        showToast('Folder name cannot be empty.', true);
        return;
      }

      try {
        const response = await chromeApi.runtime.sendMessage({
          type: 'UPDATE_LOCAL_CHAT_FOLDER_NAME',
          payload: { folderId, name: trimmedName }
        });

        if (!response?.ok) throw new Error(response?.error || 'Could not rename local folder.');

        const updatedFolder = response.folder || { id: folderId, name: trimmedName };
        localSidebarData.folders = (Array.isArray(localSidebarData.folders) ? localSidebarData.folders : []).map(
          (item) =>
            item.id === folderId ? { ...item, ...updatedFolder, name: updatedFolder.name || trimmedName } : item
        );

        showToast(`Renamed local folder → ${updatedFolder.name || trimmedName}`);
        scheduleLocalSidebarRefresh(true);
      } catch (error) {
        showToast(error.message || 'Could not rename local folder.', true);
        scheduleLocalSidebarRefresh(true);
      }
    }

    async function deleteLocalSidebarFolder(folderId) {
      if (!folderId || folderId === 'unfiled') return;

      const folder = localSidebarFolderById(folderId);
      const name = folder?.name || 'Untitled folder';
      const count = (Array.isArray(localSidebarData.sessions) ? localSidebarData.sessions : []).filter(
        (session) => session.pinnedFolderId === folderId
      ).length;
      const confirmed = await openLocalChatConfirmDialog({
        title: 'Delete local folder?',
        message: `"${name}" will be deleted. ${count} chat${count === 1 ? '' : 's'} in this folder will be kept and moved to No pinned folder.`,
        confirmText: 'Delete folder'
      });
      if (!confirmed) return;

      try {
        const response = await chromeApi.runtime.sendMessage({
          type: 'DELETE_LOCAL_CHAT_FOLDER',
          payload: { folderId }
        });

        if (!response?.ok) throw new Error(response?.error || 'Could not delete local folder.');

        localSidebarData.folders = (Array.isArray(localSidebarData.folders) ? localSidebarData.folders : []).filter(
          (item) => item.id !== folderId
        );
        localSidebarData.sessions = (Array.isArray(localSidebarData.sessions) ? localSidebarData.sessions : []).map(
          (session) => (session.pinnedFolderId === folderId ? { ...session, pinnedFolderId: null } : session)
        );

        if (localSidebarData.activeSession?.pinnedFolderId === folderId) {
          localSidebarData.activeSession = { ...localSidebarData.activeSession, pinnedFolderId: null };
        }

        if (localSidebarSelectedFolderId === folderId) {
          localSidebarSelectedFolderId = null;
          try {
            await (chromeApi.storage.sync || chromeApi.storage.local).set({ [LOCAL_SIDEBAR_STORAGE_KEY]: '' });
          } catch {}
        }

        showToast(`Deleted local folder → ${name}`);
        scheduleLocalSidebarRefresh(true);
      } catch (error) {
        showToast(error.message || 'Could not delete local folder.', true);
        scheduleLocalSidebarRefresh(true);
      }
    }

    function handleLocalSidebarClick(event) {
      if (
        deps.automationSettings &&
        !event.isTrusted &&
        event.target?.closest?.(
          '[data-local-sidebar-compact], [data-local-sidebar-fresh-chat], [data-local-sidebar-rebuild], ' +
            '[data-local-sidebar-context-suggestion-compact], [data-local-sidebar-context-suggestion-fresh]'
        )
      )
        return;
      const automationControl = event.target?.closest?.(
        '[data-local-sidebar-automation-cancel], [data-local-sidebar-automation-disable]'
      );
      if (automationControl) {
        event.preventDefault();
        event.stopPropagation();
        if (!event.isTrusted || !automationControl.closest(`[${LOCAL_SIDEBAR_MARKER}]`)) return;
        if (automationControl.hasAttribute('data-local-sidebar-automation-cancel')) deps.cancelAutomation?.();
        else
          Promise.resolve(automationSettings('disable'))
            .then((result) => {
              if (!result?.ok)
                showToast(result?.error || 'Could not save Disable. Retry from Compaction settings.', true);
            })
            .catch(() => showToast('Could not disable automatic Compact.', true));
        return;
      }

      const renameFolderButton = event.target?.closest?.('[data-local-sidebar-rename-folder]');
      if (renameFolderButton) {
        event.preventDefault();
        event.stopPropagation();
        renameLocalSidebarFolder(renameFolderButton.getAttribute('data-local-sidebar-rename-folder'));
        return;
      }

      const deleteFolderButton = event.target?.closest?.('[data-local-sidebar-delete-folder]');
      if (deleteFolderButton) {
        event.preventDefault();
        event.stopPropagation();
        deleteLocalSidebarFolder(deleteFolderButton.getAttribute('data-local-sidebar-delete-folder'));
        return;
      }

      const renameSessionButton = event.target?.closest?.('[data-local-sidebar-rename-session]');
      if (renameSessionButton) {
        event.preventDefault();
        event.stopPropagation();
        renameLocalSidebarSession(renameSessionButton.getAttribute('data-local-sidebar-rename-session'));
        return;
      }

      const deleteSessionButton = event.target?.closest?.('[data-local-sidebar-delete-session]');
      if (deleteSessionButton) {
        event.preventDefault();
        event.stopPropagation();
        deleteLocalSidebarSession(deleteSessionButton.getAttribute('data-local-sidebar-delete-session'));
        return;
      }

      const refreshButton = event.target?.closest?.('[data-local-sidebar-refresh]');
      if (refreshButton) {
        event.preventDefault();
        event.stopPropagation();
        scheduleLocalSidebarRefresh(true);
        return;
      }

      const newFolderButton = event.target?.closest?.('[data-local-sidebar-new-folder]');
      if (newFolderButton) {
        event.preventDefault();
        event.stopPropagation();
        createLocalFolderFromSidebar();
        return;
      }

      const cancelCompactionButton = event.target?.closest?.('[data-local-sidebar-cancel-compaction]');
      if (cancelCompactionButton) {
        event.preventDefault();
        event.stopPropagation();
        if (cancelCompaction()) refreshCompactionUi();
        return;
      }

      const dismissCompactionButton = event.target?.closest?.('[data-local-sidebar-dismiss-compaction]');
      if (dismissCompactionButton) {
        event.preventDefault();
        event.stopPropagation();
        if (clearCompactionStatus()) refreshCompactionUi();
        return;
      }

      const contextDetailsToggle = event.target?.closest?.('[data-local-sidebar-context-details]');
      if (contextDetailsToggle) {
        event.preventDefault();
        event.stopPropagation();
        contextDetailsExpanded = !contextDetailsExpanded;
        refreshContextUi();
        return;
      }

      if (event.target?.closest?.('[data-local-sidebar-compaction-preferences]')) {
        event.preventDefault();
        event.stopPropagation();
        openCompactionPreferences();
        return;
      }

      const contextSettingsButton = event.target?.closest?.('[data-local-sidebar-context-settings]');
      if (contextSettingsButton) {
        event.preventDefault();
        event.stopPropagation();
        openContextSettingsDialog();
        return;
      }

      const contextSuggestionDismiss = event.target?.closest?.('[data-local-sidebar-context-suggestion-dismiss]');
      if (contextSuggestionDismiss) {
        event.preventDefault();
        event.stopPropagation();
        dismissContextSuggestion();
        return;
      }

      const contextSuggestionFresh = event.target?.closest?.('[data-local-sidebar-context-suggestion-fresh]');
      if (contextSuggestionFresh) {
        event.preventDefault();
        event.stopPropagation();
        if (contextSuggestionFresh.disabled || isCompactionRunning() || isFreshChatRunning()) return;
        contextSuggestionFresh.disabled = true;
        Promise.resolve(startFreshChat()).finally(() => scheduleLocalSidebarRefresh(true));
        return;
      }

      const contextSuggestionCompact = event.target?.closest?.('[data-local-sidebar-context-suggestion-compact]');
      if (contextSuggestionCompact) {
        event.preventDefault();
        event.stopPropagation();
        if (contextSuggestionCompact.disabled || isCompactionRunning() || isFreshChatRunning()) return;
        contextSuggestionCompact.disabled = true;
        Promise.resolve(startCompaction())
          .catch(() => {})
          .finally(() => scheduleLocalSidebarRefresh(true));
        return;
      }

      const freshButton = event.target?.closest?.('[data-local-sidebar-fresh-chat]');
      if (freshButton) {
        event.preventDefault();
        event.stopPropagation();
        if (freshButton.disabled || isCompactionRunning() || isFreshChatRunning()) return;
        freshButton.disabled = true;
        Promise.resolve(startFreshChat()).finally(() => scheduleLocalSidebarRefresh(true));
        return;
      }

      const compactButton = event.target?.closest?.('[data-local-sidebar-compact], [data-local-sidebar-rebuild]');
      if (compactButton) {
        event.preventDefault();
        event.stopPropagation();
        if (compactButton.disabled || isCompactionRunning() || isFreshChatRunning()) return;
        compactButton.disabled = true;
        Promise.resolve(
          startCompaction(compactButton.hasAttribute('data-local-sidebar-rebuild') ? { rebuild: true } : undefined)
        )
          .catch(() => {})
          .finally(() => scheduleLocalSidebarRefresh(true));
        return;
      }

      const newButton = event.target?.closest?.('[data-local-sidebar-new]');
      if (newButton) {
        event.preventDefault();
        event.stopPropagation();
        createLocalSessionFromSidebar();
        return;
      }

      const folderButton = event.target?.closest?.('[data-local-sidebar-folder-id]');
      if (folderButton) {
        event.preventDefault();
        event.stopPropagation();
        setLocalSidebarFolder(folderButton.getAttribute('data-local-sidebar-folder-id') || null);
        return;
      }

      const chatRow = event.target?.closest?.('[data-local-sidebar-session-id]');
      if (chatRow && !event.target?.closest?.('[data-local-sidebar-pin-select]')) {
        const sessionId = chatRow.getAttribute('data-local-sidebar-session-id');
        const disabledButton = chatRow.matches?.('button:disabled')
          ? chatRow
          : chatRow.querySelector?.('.local-chat-sidebar-chat:disabled');
        if (sessionId && !disabledButton) {
          event.preventDefault();
          event.stopPropagation();
          selectLocalSidebarSession(sessionId);
        }
      }
    }

    function handleLocalSidebarChange(event) {
      const select = event.target?.closest?.('[data-local-sidebar-pin-select]');
      if (!select) return;

      markLocalPinSelectInteraction();
      event.stopPropagation();
      updateLocalSidebarSessionFolder(select.getAttribute('data-local-sidebar-session-id'), select.value || null);
    }

    async function loadLocalSidebarPreference() {
      try {
        const data = await (chromeApi.storage.sync || chromeApi.storage.local).get({ [LOCAL_SIDEBAR_STORAGE_KEY]: '' });
        localSidebarSelectedFolderId = data[LOCAL_SIDEBAR_STORAGE_KEY] || null;
      } catch {
        localSidebarSelectedFolderId = null;
      }
    }

    function setActiveSessionFromExport(response = {}, fallbackSessionId = '') {
      localSidebarRefreshPromise = null;
      localSidebarData.activeSessionId = response.sessionId || fallbackSessionId || null;
      localSidebarData.activeSession = response.session || null;
      localSidebarLastFetchAt = 0;
      scheduleContextEstimateRefresh({ force: true });
    }

    function getData() {
      return {
        folders: Array.isArray(localSidebarData.folders) ? localSidebarData.folders : [],
        sessions: Array.isArray(localSidebarData.sessions) ? localSidebarData.sessions : [],
        activeSessionId: localSidebarData.activeSessionId || localSidebarData.activeSession?.id || null,
        activeSession: localSidebarData.activeSession || null,
        selectedFolderId: localSidebarSelectedFolderId || null,
        error: localSidebarError || '',
        pendingSessionId: localSidebarPendingSessionId || ''
      };
    }

    function setStateForTest(options = {}) {
      if (Object.prototype.hasOwnProperty.call(options, 'selectedFolderId'))
        localSidebarSelectedFolderId = options.selectedFolderId || null;
      if (Object.prototype.hasOwnProperty.call(options, 'data'))
        localSidebarData = { folders: [], sessions: [], activeSessionId: null, ...(options.data || {}) };
      if (Object.prototype.hasOwnProperty.call(options, 'error')) localSidebarError = options.error || '';
      if (Object.prototype.hasOwnProperty.call(options, 'pendingSessionId'))
        localSidebarPendingSessionId = options.pendingSessionId || '';
      if (Object.prototype.hasOwnProperty.call(options, 'lastFetchAt'))
        localSidebarLastFetchAt = Number(options.lastFetchAt || 0);
    }

    function resetForTest() {
      preferencesDialog?.close();
      preferencesDialog = null;
      localSidebarSelectedFolderId = null;
      localSidebarLastFetchAt = 0;
      localSidebarRefreshPromise = null;
      localSidebarData = { folders: [], sessions: [], activeSessionId: null };
      localSidebarError = '';
      localSidebarPendingSessionId = '';
      localPinSelectInteractionUntil = 0;
      clearTimeout(contextEstimateTimer);
      contextEstimateTimer = null;
      contextEstimateSeq += 1;
      contextEstimateCacheKey = '';
      contextEstimateState = {
        status: 'idle',
        sessionId: '',
        providerKey: '',
        conversationFacet: '',
        estimate: null,
        observedTokens: null,
        observedSource: '',
        usage: null,
        level: 'none',
        suggestionLevel: null,
        error: '',
        anchorMessageId: ''
      };
      contextSettings = LocalChatContextMeter.normalizeContextSettings();
      contextSettingsLoaded = false;
      contextSettingsLoadPromise = null;
      contextSuggestionTracker.reset();
      lastContextActiveSessionId = '';
      lastProviderIdentity = null;
      pendingNewChatTransition = null;
      pendingNewChatSubmission = null;
      contextDetailsExpanded = false;
    }

    const contextSettingsMessageListener = (message) => {
      if (message?.type === 'LOCAL_CHAT_CONTEXT_SETTINGS_CHANGED') {
        applyContextSettingsUpdate(message.payload?.settings);
      }
      if (message?.type === 'LOCAL_CHAT_COMPACTION_PREFERENCES_CHANGED') {
        refreshContextEstimate({ force: true }).catch(() => {});
      }
      return false;
    };
    if (chromeApi?.runtime?.onMessage?.addListener) {
      chromeApi.runtime.onMessage.addListener(contextSettingsMessageListener);
    }

    return {
      constants: {
        LOCAL_SIDEBAR_STORAGE_KEY,
        LOCAL_SIDEBAR_PENDING_LOAD_SESSION_KEY,
        LOCAL_SIDEBAR_REFRESH_MS,
        LOCAL_SIDEBAR_MAX_CHATS
      },
      supportsLocalSidebarReplacement,
      shouldShowLocalSidebarReplacement,
      sidebarProviderHints,
      findProviderSidebarRoot,
      findNativeProviderSidebarSections,
      hideNativeProviderSidebarSections,
      restoreNativeProviderSidebarSections,
      folderCountsForLocalSidebar,
      sessionsForLocalSidebarFolder,
      folderLabelForLocalSidebar,
      renderLocalSidebarPanel,
      compactionPresentation,
      renderCompactionStatus,
      refreshCompactionUi,
      requestLocalSidebarData,
      invalidateLocalSidebarCache,
      renderLocalSidebarReplacement,
      refreshLocalSidebarReplacement,
      removeLocalSidebarReplacement,
      scheduleLocalSidebarRefresh,
      setLocalSidebarFolder,
      selectLocalSidebarSession,
      updateLocalSidebarSessionFolder,
      handleLocalSidebarClick,
      handleLocalSidebarChange,
      loadLocalSidebarPreference,
      getActiveLocalSidebarSession,
      currentLocalChatTarget,
      markLocalPinSelectInteraction,
      isLocalPinSelectElement,
      isLocalPinSelectInteracting,
      handleLocalPinSelectInteractionEvent,
      consumePendingLocalSidebarLoad,
      cancelPendingSidebarLoad,
      storePendingLocalSidebarLoad,
      setActiveSessionFromExport,
      renderContextMeter,
      refreshContextEstimate,
      scheduleContextEstimateRefresh,
      noteFreshProviderConversation,
      noteProviderSubmission,
      dismissContextSuggestion,
      openContextSettingsDialog,
      loadContextSettings,
      getContextSettings: () => contextSettings,
      openCompactionPreferences,
      getContinuationBudget,
      getContextEstimateState: () => ({ ...contextEstimateState }),
      getData,
      setStateForTest,
      resetForTest
    };
  }

  return {
    DEFAULTS,
    createSidebarController
  };
});
