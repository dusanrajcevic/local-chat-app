function createInitialState({ storage } = {}) {
  const store = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
  return {
    sessions: [],
    folders: [],
    trash: [],
    currentSession: null,
    historySourceSessionId: null,
    nextSenderOverride: null,
    selectedFolderId: null,
    trashOpen: false,
    editingMessageId: null,
    activePromptResolve: null,
    sidebarCollapsed: store?.getItem('sidebarCollapsed') === 'true'
  };
}

function queryElements(doc = document) {
  return {
    appShell: doc.querySelector('#appShell'),
    sidebarToggleBtn: doc.querySelector('#sidebarToggleBtn'),
    newChatBtn: doc.querySelector('#newChatBtn'),
    newFolderBtn: doc.querySelector('#newFolderBtn'),
    pairExtensionBtn: doc.querySelector('#pairExtensionBtn'),
    searchChatsBtn: doc.querySelector('#searchChatsBtn'),
    folderList: doc.querySelector('#folderList'),
    sessionList: doc.querySelector('#sessionList'),
    trashList: doc.querySelector('#trashList'),
    toggleTrashBtn: doc.querySelector('#toggleTrashBtn'),
    chatEyebrow: doc.querySelector('#chatEyebrow'),
    chatTitle: doc.querySelector('#chatTitle'),
    pinSelect: doc.querySelector('#pinSelect'),
    renameBotBtn: doc.querySelector('#renameBotBtn'),
    renameSessionBtn: doc.querySelector('#renameSessionBtn'),
    pinnedMemoryBtn: doc.querySelector('#pinnedMemoryBtn'),
    historyRetrievalBtn: doc.querySelector('#historyRetrievalBtn'),
    checkpointHistoryBtn: doc.querySelector('#checkpointHistoryBtn'),
    copyChatBtn: doc.querySelector('#copyChatBtn'),
    messages: doc.querySelector('#messages'),
    messageNavigator: doc.querySelector('#messageNavigator'),
    isMeCheckbox: doc.querySelector('#isMeCheckbox'),
    messageInput: doc.querySelector('#messageInput'),
    sendBtn: doc.querySelector('#sendBtn'),
    chatSearchModal: doc.querySelector('#chatSearchModal'),
    chatSearchInput: doc.querySelector('#chatSearchInput'),
    clearChatSearchBtn: doc.querySelector('#clearChatSearchBtn'),
    chatSearchToolbarDivider: doc.querySelector('#chatSearchToolbarDivider'),
    closeChatSearchBtn: doc.querySelector('#closeChatSearchBtn'),
    chatSearchHeading: doc.querySelector('#chatSearchHeading'),
    chatSearchResults: doc.querySelector('#chatSearchResults'),
    editMessageModal: doc.querySelector('#editMessageModal'),
    editMessageTextarea: doc.querySelector('#editMessageTextarea'),
    cancelEditMessageBtn: doc.querySelector('#cancelEditMessageBtn'),
    saveEditMessageBtn: doc.querySelector('#saveEditMessageBtn'),
    appPromptModal: doc.querySelector('#appPromptModal'),
    appPromptEyebrow: doc.querySelector('#appPromptEyebrow'),
    appPromptTitle: doc.querySelector('#appPromptTitle'),
    appPromptLabel: doc.querySelector('#appPromptLabel'),
    appPromptInput: doc.querySelector('#appPromptInput'),
    cancelAppPromptBtn: doc.querySelector('#cancelAppPromptBtn'),
    saveAppPromptBtn: doc.querySelector('#saveAppPromptBtn'),
    extensionPairingModal: doc.querySelector('#extensionPairingModal'),
    extensionPairingCode: doc.querySelector('#extensionPairingCode'),
    extensionPairingExpires: doc.querySelector('#extensionPairingExpires'),
    copyExtensionPairingCodeBtn: doc.querySelector('#copyExtensionPairingCodeBtn'),
    closeExtensionPairingModalBtn: doc.querySelector('#closeExtensionPairingModalBtn'),
    appStatus: doc.querySelector('#appStatus')
  };
}

function formatDate(value) {
  return new Date(value).toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}

function getBotName(session) {
  const name = String(session?.aiName || '').trim();
  return name || 'AI Bot';
}

function nextMessageSender(session) {
  const messages = session?.messages || [];
  const lastSender = messages.at(-1)?.sender;

  if (lastSender === 'me') return 'bot';
  if (lastSender === 'bot') return 'me';
  return 'me';
}

export { createInitialState, queryElements, formatDate, getBotName, nextMessageSender };
