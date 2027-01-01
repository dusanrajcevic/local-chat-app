(function exposeCompactionPreferencesDialog(root, factory) {
  const deps =
    typeof module !== 'undefined' && module.exports
      ? { shared: require('./compaction-preferences'), protocol: require('./content-compaction') }
      : { shared: root.LocalChatCompactionPreferences, protocol: root.LocalChatContentCompaction };
  const api = factory(deps);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.LocalChatCompactionPreferencesDialog = api;
})(globalThis, function createCompactionPreferencesDialog(deps) {
  'use strict';

  const { shared, protocol } = deps;

  const ID = 'local-chat-compaction-preferences-modal';

  function open({
    send,
    scope,
    getScopeKey,
    getBudget,
    automationSettings,
    start,
    supportsFresh,
    onSave,
    onError,
    focusFallback,
    dialogUrl
  }) {
    if (!dialogUrl || document.getElementById(ID)) return;
    const previousFocus = document.activeElement;
    const host = document.createElement('dialog');
    host.id = ID;
    host.setAttribute('aria-label', 'Compaction settings');
    const mount = document.createElement('div');
    mount.style.height = '100%';
    const shadow = mount.attachShadow({ mode: 'closed' });
    host.append(mount);
    const frame = document.createElement('iframe');
    frame.title = 'Compaction settings';
    frame.referrerPolicy = 'no-referrer';
    frame.style.cssText = 'display:block;width:100%;height:100%;border:0;color-scheme:normal';
    const frameUrl = new URL(dialogUrl);
    const nonce = crypto.randomUUID();
    frameUrl.hash = nonce;
    frame.src = frameUrl.href;
    const requestId = protocol.createCompactionRequestId();
    const channel = new MessageChannel();
    let closed = false;
    const loadTimeout = setTimeout(() => {
      close();
      onError?.('Could not open compaction settings in this tab.');
    }, 5000);

    function close() {
      if (closed) return;
      closed = true;
      clearTimeout(loadTimeout);
      document.removeEventListener('keydown', cancelFromPage);
      channel.port1.close();
      channel.port2.close();
      host.close?.();
      host.remove();
      window.removeEventListener('popstate', checkScope);
      window.removeEventListener('pagehide', close);
      window.navigation?.removeEventListener('currententrychange', checkScope);
      // Sidebar refreshes can replace the opener while the dialog is active.
      (focusFallback() || (previousFocus?.isConnected ? previousFocus : null))?.focus({ preventScroll: true });
    }

    function cancelFromPage(event) {
      if (event.key === 'Escape') close();
    }

    function checkScope() {
      if (host.isConnected && getScopeKey() === scope.key) return true;
      close();
      return false;
    }

    channel.port1.onmessage = async ({ data }) => {
      if (!checkScope()) return;
      clearTimeout(loadTimeout);
      const { command, id } = data;
      try {
        if (command === 'close') return close();
        let response;
        if (command === 'load') response = await send('GET_LOCAL_CHAT_COMPACTION_PREFERENCES');
        else if (
          ['automation-status', 'automation-enable', 'automation-disable', 'automation-recover'].includes(command)
        ) {
          response = (await automationSettings?.(command.slice('automation-'.length), { config: data.config })) || {
            ok: false
          };
        } else if (command === 'save') {
          const preferences = shared.normalizePreferences(data.preferences);
          response = await send('SET_LOCAL_CHAT_COMPACTION_PREFERENCES', { preferences });
          if (response?.ok && checkScope()) onSave();
        } else if (command === 'preview' || command === 'run') {
          if (!scope.sessionId) throw new Error('Select a local chat before previewing or running compaction.');
          const preferences = shared.resolvePreferences(data.preferences);
          const rebuild = data.rebuild === true;
          if (command === 'run') {
            close();
            return start({
              preferences,
              requestId,
              review: true,
              rebuild,
              fresh: supportsFresh && data.fresh === true,
              ...(supportsFresh && data.fresh && data.history ? { history: true } : {})
            });
          }

          const providerBudget = await getBudget();
          if (!checkScope()) return;
          response = await send('PLAN_LOCAL_CHAT_COMPACTION', {
            sessionId: scope.sessionId,
            providerKey: scope.providerKey,
            requestId,
            preferences,
            providerBudget,
            previewOnly: true,
            rebuildFromParent: rebuild
          });
        }
        if (checkScope()) channel.port1.postMessage({ id, response });
      } catch (error) {
        if (checkScope()) channel.port1.postMessage({ id, response: { ok: false, error: error.message } });
      }
    };

    frame.addEventListener(
      'load',
      () => {
        if (!checkScope()) return;
        frame.contentWindow.postMessage(
          {
            nonce,
            scope: {
              providerKey: scope.providerKey,
              providerName: scope.providerName,
              sessionTitle: scope.sessionTitle
            },
            supportsFresh
          },
          dialogUrl.replace(/\/[^/]*$/, ''),
          [channel.port2]
        );
        frame.focus();
      },
      { once: true }
    );
    shadow.append(frame);
    host.addEventListener('cancel', (event) => {
      event.preventDefault();
      close();
    });
    document.body.append(host);
    host.showModal?.();
    document.addEventListener('keydown', cancelFromPage);
    window.addEventListener('popstate', checkScope);
    window.addEventListener('pagehide', close, { once: true });
    window.navigation?.addEventListener('currententrychange', checkScope);

    return { checkScope, close };
  }

  return { open };
});
