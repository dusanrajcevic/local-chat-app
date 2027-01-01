export function wireCheckpointHistory({ doc, state, api, openSession, announceStatus }) {
  const get = (id) => doc.getElementById(id);
  const opener = get('checkpointHistoryBtn');
  const dialog = get('checkpointHistoryDialog');
  if (!opener || !dialog) return;
  const close = get('closeCheckpointHistoryBtn');
  const list = get('checkpointRevisionList');
  const status = get('checkpointStatus');
  const retention = get('checkpointRetention');
  const preview = get('checkpointPreview');
  const previewText = get('checkpointPreviewText');
  const confirm = get('restoreCheckpointBtn');
  let sequence = 0;
  let selection = null;
  let sessionId;
  let saving = false;

  function active(ticket) {
    return ticket === sequence && dialog.open && state.currentSession?.id === sessionId;
  }

  function clearPreview() {
    preview.hidden = true;
    previewText.textContent = '';
    selection = null;
  }

  async function showPreview(url, revision) {
    if (saving) return;
    const ticket = ++sequence;
    clearPreview();
    status.textContent = 'Loading memory preview…';
    try {
      const data = await api(url);
      if (!active(ticket)) return;
      selection = { url, data, requestId: `handoff:req:${doc.defaultView.crypto.randomUUID()}` };
      previewText.textContent = data.text;
      get('checkpointCoverage').textContent =
        `${revision.coveredMessageCount} messages covered · ${data.retainedMessageCount} later messages retained`;
      status.textContent = data.overBudget
        ? `Estimated context of ${data.estimatedTokens.toLocaleString()} tokens exceeds the ${data.budgetTokens.toLocaleString()} token budget. Confirm to restore it anyway.`
        : '';
      preview.hidden = false;
      get('checkpointPreviewTitle').focus();
    } catch (error) {
      if (active(ticket)) status.textContent = error.message;
    }
  }

  opener.addEventListener('click', async () => {
    sessionId = state.currentSession?.id;
    if (!sessionId || state.currentSession.trashed || dialog.open) return;
    const ticket = ++sequence;
    const url = `/api/sessions/${encodeURIComponent(sessionId)}/compaction/history`;
    status.textContent = 'Loading memory history…';
    dialog.showModal();
    close.focus();
    try {
      const data = await api(url);
      if (!active(ticket)) return;
      retention.textContent = data.retentionNotice;
      status.textContent = data.revisions.length ? '' : 'No previous memory revisions are available.';
      for (const revision of data.revisions) {
        const item = doc.createElement('li');
        const button = doc.createElement('button');
        button.type = 'button';
        const timestamp = new Date(revision.createdAt).toLocaleString();
        button.textContent = `Preview ${timestamp} · ${revision.coveredMessageCount} messages${revision.providerKey ? ` · ${revision.providerKey}` : ''}${revision.available ? '' : ' · Unavailable'}`;
        button.disabled = !revision.available;
        button.addEventListener('click', () => showPreview(`${url}/${encodeURIComponent(revision.id)}`, revision));
        item.append(button);
        list.append(item);
      }
    } catch (error) {
      if (active(ticket)) status.textContent = error.message;
    }
  });

  confirm.addEventListener('click', async () => {
    const ticket = sequence;
    if (!selection || saving || !active(ticket)) return;
    const { url, data, requestId } = selection;
    const target = sessionId;
    saving = true;
    confirm.disabled = true;
    close.disabled = true;
    status.textContent = 'Restoring memory…';
    try {
      await api(url, {
        method: 'POST',
        body: JSON.stringify({
          requestId,
          expectedRevision: data.currentRevision,
          acceptOverBudget: data.overBudget
        })
      });
      if (!active(ticket)) return;
      await openSession(target, { markActive: false });
      if (active(ticket)) dialog.close();
      announceStatus('Memory revision restored.');
    } catch (error) {
      if (active(ticket)) {
        if (error.status === 409) {
          clearPreview();
          close.disabled = false;
          close.focus();
        }
        status.textContent = error.message;
      }
    } finally {
      saving = false;
      confirm.disabled = false;
      close.disabled = false;
    }
  });

  close.addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', (event) => {
    if (saving) event.preventDefault();
  });
  dialog.addEventListener('close', () => {
    sequence += 1;
    clearPreview();
    list.replaceChildren();
    retention.textContent = '';
    status.textContent = '';
    if (!opener.hidden) opener.focus();
  });
}
