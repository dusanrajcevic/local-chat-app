(function exposeHistoryRetrieval(root) {
  'use strict';

  function open({ dialogUrl, request, inspect, checkCurrent, actionLabel, destination }) {
    return new Promise((resolve, reject) => {
      const opener = document.activeElement;
      const host = document.createElement('dialog');
      host.setAttribute('aria-label', 'Find historical evidence');
      host.style.cssText = 'width:min(44rem,90vw);height:min(48rem,85vh);padding:0';
      const mount = document.createElement('div');
      mount.style.height = '100%';
      const shadow = mount.attachShadow({ mode: 'closed' });
      const frame = document.createElement('iframe');
      frame.title = 'Find historical evidence';
      frame.referrerPolicy = 'no-referrer';
      frame.style.cssText = 'display:block;width:100%;height:100%;border:0';
      const nonce = crypto.randomUUID();
      const url = new URL(dialogUrl);
      url.hash = nonce;
      frame.src = url.href;
      const channel = new MessageChannel();
      let closed = false;
      let preview;
      let tokens;
      let previewSequence = 0;
      const issued = new Set();
      const timeout = setTimeout(() => finish(null, new Error('Could not open historical retrieval.')), 5000);
      const scopeTimer = setInterval(checkScope, 250);
      const cancel = () => finish(null);

      function discard(selections) {
        for (let index = 0; index < selections.length; index += 12) {
          void request('discard', { selections: selections.slice(index, index + 12) }).catch(() => {});
        }
      }

      function finish(value, error) {
        if (closed) return;
        closed = true;
        clearTimeout(timeout);
        clearInterval(scopeTimer);
        window.removeEventListener('pagehide', cancel);
        window.removeEventListener('popstate', checkScope);
        window.navigation?.removeEventListener('currententrychange', checkScope);
        channel.port1.close();
        channel.port2.close();
        host.remove();
        if (opener?.isConnected) opener.focus({ preventScroll: true });
        if (error) reject(error);
        else resolve(value);
        discard([...issued].filter((token) => !value?.selections.includes(token)));
      }

      function checkScope() {
        if (closed) return false;
        try {
          checkCurrent();
          if (!host.isConnected) throw new Error('Historical retrieval closed.');
          return true;
        } catch {
          cancel();
          return false;
        }
      }

      channel.port1.onmessage = async ({ data }) => {
        if (!checkScope()) return;
        const { action, id, payload } = data;
        if (action === 'close') return cancel();
        if (action === 'approve') {
          if (preview?.revision === data.revision && JSON.stringify(tokens) === JSON.stringify(data.selections))
            finish({ preview, selections: tokens });
          return;
        }
        try {
          let result;
          if (action === 'inspect') {
            await inspect(payload);
          } else if (action === 'search') {
            result = await request(action, payload);
            const selections = result.results.map(({ token }) => token);
            if (!checkScope()) return discard(selections);
            for (const token of selections) issued.add(token);
          } else if (action === 'preview') {
            const sequence = ++previewSequence;
            result = await request(action, payload);
            if (sequence !== previewSequence || !checkScope()) return;
            preview = result;
            tokens = payload.selections;
          } else {
            return;
          }
          if (checkScope()) channel.port1.postMessage({ id, result });
        } catch (error) {
          if (checkScope()) channel.port1.postMessage({ id, error: error.message });
        }
      };
      frame.addEventListener(
        'load',
        () => {
          if (!checkScope()) return;
          clearTimeout(timeout);
          frame.contentWindow.postMessage({ nonce, actionLabel, destination }, dialogUrl.replace(/\/[^/]*$/, ''), [
            channel.port2
          ]);
          frame.focus();
        },
        { once: true }
      );
      host.addEventListener('cancel', (event) => {
        event.preventDefault();
        cancel();
      });
      shadow.append(frame);
      host.append(mount);
      document.body.append(host);
      host.showModal();
      window.addEventListener('pagehide', cancel, { once: true });
      window.addEventListener('popstate', checkScope);
      window.navigation?.addEventListener('currententrychange', checkScope);
    });
  }

  root.LocalChatHistoryRetrieval = { open };
})(globalThis);
