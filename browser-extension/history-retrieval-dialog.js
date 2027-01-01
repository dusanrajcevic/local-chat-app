'use strict';

(function connectHistoryDialog() {
  const nonce = location.hash.slice(1);
  function initialize(event) {
    if (!nonce || event.source !== parent || event.data?.nonce !== nonce || event.ports.length !== 1) return;
    window.removeEventListener('message', initialize);
    const port = event.ports[0];
    const pending = new Map();
    let sequence = 0;
    port.onmessage = ({ data }) => {
      const callback = pending.get(data.id);
      if (!callback) return;
      pending.delete(data.id);
      if (data.error) callback.reject(new Error(data.error));
      else callback.resolve(data.result);
    };
    function request(action, payload) {
      const id = ++sequence;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        port.postMessage({ action, id, payload });
      });
    }
    const dismiss = () => port.postMessage({ action: 'close' });
    const main = document.createElement('main');
    main.className = 'history-retrieval';
    document.body.append(main);
    globalThis.LocalChatHistoryRetrievalUi.mount(main, {
      request,
      dismiss,
      inspect: (parentSessionId, messageId) => request('inspect', { parentSessionId, messageId }),
      approve: (preview, selections) => port.postMessage({ action: 'approve', selections, revision: preview.revision }),
      actionLabel: event.data.actionLabel,
      destination: event.data.destination
    });
    document.addEventListener('keydown', (keyEvent) => {
      if (keyEvent.key === 'Escape') dismiss();
    });
  }
  window.addEventListener('message', initialize);
})();
