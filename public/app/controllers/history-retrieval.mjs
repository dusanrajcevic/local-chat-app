const SESSION_ID = /^chat_\d+_[a-f0-9]{8}$/u;
const MESSAGE_ID = /^msg_\d+_[a-f0-9]{8}$/u;

export async function openHistorySource({ doc, win, openSession, announceStatus = () => {} }) {
  const link = new URLSearchParams(win.location.hash.slice(1));
  const archive = link.get('archive');
  const messageId = link.get('message');
  if (!SESSION_ID.test(archive || '') || !MESSAGE_ID.test(messageId || '')) return false;
  await openSession(archive, { markActive: false, inspectArchive: true });
  const message = doc.querySelector(`[data-message-id="${messageId}"]`);
  if (message) {
    message.tabIndex = -1;
    message.scrollIntoView?.({ block: 'center' });
    message.focus({ preventScroll: true });
  } else {
    announceStatus('The original message is no longer available.');
  }
  return true;
}

export function wireHistoryRetrieval({ doc, win, state, api, copyText, announceStatus, openSession }) {
  const opener = doc.getElementById('historyRetrievalBtn');
  const dialog = doc.getElementById('historyRetrievalDialog');
  const ui = win.LocalChatHistoryRetrievalUi;
  if (!opener || !dialog || !ui) return;

  opener.addEventListener('click', () => {
    const session = state.currentSession;
    if (!session || session.trashed || dialog.open) return;
    const scopeId = win.crypto.randomUUID();
    const path = `/api/sessions/${session.id}/history-retrieval`;
    const issued = new Set();
    let closed = false;
    const timer = win.setInterval(() => {
      if (state.currentSession?.id !== session.id) dismiss();
    }, 250);
    const request = (action, payload) =>
      api(path, {
        method: 'POST',
        body: JSON.stringify({ scopeId, transfer: 'local-copy', action, ...payload })
      });
    function discard(tokens) {
      for (let index = 0; index < tokens.length; index += 12)
        void request('discard', { selections: tokens.slice(index, index + 12) }).catch(() => {});
    }
    function dismiss() {
      if (closed) return;
      closed = true;
      win.clearInterval(timer);
      win.removeEventListener('pagehide', dismiss);
      dialog.removeEventListener('cancel', onCancel);
      dialog.close();
      dialog.replaceChildren();
      discard([...issued]);
      if (opener.isConnected) opener.focus({ preventScroll: true });
    }
    function onCancel(event) {
      event.preventDefault();
      dismiss();
    }
    function checkCurrent() {
      if (closed || session.id !== state.currentSession?.id) throw new Error('The selected conversation changed.');
    }
    dialog.addEventListener('cancel', onCancel);
    win.addEventListener('pagehide', dismiss, { once: true });
    dialog.showModal();
    ui.mount(dialog, {
      destination: 'Review the exact continuation before copying it to the clipboard.',
      actionLabel: 'Copy to clipboard',
      dismiss,
      async request(action, payload) {
        checkCurrent();
        const response = await request(action, payload);
        const tokens = response.results?.map(({ token }) => token) || [];
        if (closed) discard(tokens);
        else tokens.forEach((token) => issued.add(token));
        checkCurrent();
        return response;
      },
      async inspect(parentId, messageId) {
        dismiss();
        const url = new URL(win.location.href);
        url.hash = new URLSearchParams({ archive: parentId, message: messageId }).toString();
        win.history.replaceState(null, '', url);
        try {
          await openHistorySource({ doc, win, openSession, announceStatus });
        } catch (error) {
          announceStatus(error.message);
        }
      },
      async approve(preview, selections) {
        try {
          checkCurrent();
          const current = await request('validate', { selections, handoff: preview.revision });
          checkCurrent();
          await copyText(current.text);
          dismiss();
          announceStatus('Continuation context copied.');
        } catch (error) {
          dismiss();
          announceStatus(error.message);
        }
      }
    });
  });
}
