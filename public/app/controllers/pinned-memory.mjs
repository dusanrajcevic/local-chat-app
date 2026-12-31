export function wirePinnedMemory({ doc, state, api, announceStatus, copyText }) {
  const dialog = doc.querySelector('#pinnedMemoryDialog');
  const trigger = doc.querySelector('#pinnedMemoryBtn');
  if (!dialog || !trigger) return;
  const list = dialog.querySelector('[data-pin-list]');
  const usage = dialog.querySelector('[data-pin-usage]');
  const error = dialog.querySelector('[data-pin-error]');
  const form = dialog.querySelector('form');
  const note = form.querySelector('textarea');
  const cancel = form.querySelector('[data-pin-cancel]');
  const submit = form.querySelector('button');
  const label = form.querySelector('label');
  const preview = dialog.querySelector('[data-pin-continuation]');
  const previewText = preview.querySelector('pre');
  const copy = preview.querySelector('button');
  let prepared = null;
  let session = null;
  let memory = null;
  let editing = null;
  let busy = false;

  const url = (target) => `/api/sessions/${encodeURIComponent(target.id)}/pinned-memory`;
  const exportUrl = (target) => `/api/sessions/${encodeURIComponent(target.id)}/export`;
  const read = (target) => api(url(target));
  const write = (target, body) => api(url(target), { method: 'POST', body: JSON.stringify(body) });

  function resetEditor() {
    editing = null;
    form.reset();
    label.textContent = 'New note';
    submit.textContent = 'Add note';
    cancel.hidden = true;
  }

  function button(text, action, pin, index, disabled = false) {
    const control = doc.createElement('button');
    control.type = 'button';
    control.className = 'ghost-btn compact';
    control.textContent = text;
    control.dataset.pinAction = action;
    control.dataset.pinId = pin.id;
    control.setAttribute('aria-label', `${text} pin ${index + 1}`);
    control.disabled = disabled;
    return control;
  }

  function render() {
    const focus = doc.activeElement?.dataset;
    const open = new Set(Array.from(list.querySelectorAll('details[open]'), (node) => node.dataset.pinId));
    list.replaceChildren();
    for (const [index, pin] of memory.pins.entries()) {
      const item = doc.createElement('li');
      const details = doc.createElement('details');
      details.dataset.pinId = pin.id;
      details.open = open.has(pin.id);
      const source = doc.createElement('summary');
      source.textContent =
        pin.type === 'note' ? 'User note' : `Linked message · ${pin.sender === 'me' ? 'Me' : memory.aiName}`;
      const content = doc.createElement('pre');
      content.tabIndex = 0;
      content.textContent = pin.text;
      details.append(source, content);
      item.append(details);
      if (pin.type === 'note') item.append(button('Edit', 'edit', pin, index));
      item.append(
        button('Move up', 'up', pin, index, index === 0),
        button('Move down', 'down', pin, index, index === memory.pins.length - 1),
        button('Remove', 'remove', pin, index)
      );
      list.append(item);
    }
    if (focus?.pinAction) {
      const target = Array.from(list.querySelectorAll('button')).find(
        (control) =>
          control.dataset.pinAction === focus.pinAction && control.dataset.pinId === focus.pinId && !control.disabled
      );
      (target || list.querySelector('summary') || note).focus();
    }
    usage.textContent = memory.pins.length ? `${memory.pins.length} pins` : 'No pins yet. Pin a message or add a note.';
  }

  async function estimate(target) {
    const result = await api(exportUrl(target));
    if (dialog.open && target === session && target === state.currentSession && result.context.pinnedContextCount) {
      usage.textContent = `${memory.pins.length} pins · ~${result.context.pinnedContextEstimatedTokens} additional context tokens`;
      if (!result.context.fitsBudget)
        usage.textContent += '. Continuation exceeds the default budget. Remove pins or adjust the transfer budget.';
    }
  }

  async function run(
    task,
    report = (message) => {
      error.textContent = message;
    }
  ) {
    if (busy) return;
    busy = true;
    error.textContent = '';
    try {
      await task();
    } catch (err) {
      report(err.message);
    } finally {
      busy = false;
    }
  }

  async function refreshEstimate() {
    try {
      await estimate(session);
    } catch {
      usage.textContent += ' · Context estimate unavailable';
    }
  }

  trigger.addEventListener('click', () =>
    run(async () => {
      const target = state.currentSession;
      if (!target || target.trashed) return;
      session = target;
      memory = null;
      list.replaceChildren();
      usage.textContent = 'Loading pins…';
      resetPreview();
      form.hidden = true;
      resetEditor();
      dialog.showModal();
      const current = await read(target);
      if (!dialog.open || target !== state.currentSession) return;
      memory = current;
      form.hidden = false;
      render();
      await refreshEstimate();
    })
  );

  function resetPreview() {
    prepared = null;
    preview.open = false;
    previewText.textContent = '';
    copy.disabled = true;
  }

  preview.addEventListener('toggle', async () => {
    const target = session;
    if (!preview.open || !dialog.open || target !== state.currentSession) return;
    copy.disabled = true;
    previewText.textContent = 'Preparing continuation…';
    try {
      const artifact = await api(`${exportUrl(target)}?preview=true`);
      if (!dialog.open || !preview.open || target !== state.currentSession) return;
      prepared = artifact;
      previewText.textContent = artifact.text;
      copy.disabled = false;
    } catch (err) {
      if (dialog.open && target === state.currentSession) {
        resetPreview();
        error.textContent = err.message;
      }
    }
  });

  copy.addEventListener('click', () =>
    run(async () => {
      if (!prepared || session !== state.currentSession) return;
      try {
        const verified = await api(`${exportUrl(session)}?handoff=${encodeURIComponent(prepared.revision)}`);
        if (!dialog.open || !preview.open || session !== state.currentSession) return;
        await copyText(verified.text);
        announceStatus('Continuation copied to clipboard.');
      } catch (err) {
        resetPreview();
        throw err;
      }
    })
  );

  dialog.querySelector('[data-pin-close]').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => {
    resetPreview();
    if (!trigger.hidden) trigger.focus();
  });
  cancel.addEventListener('click', () => {
    resetEditor();
    note.focus();
  });

  function mutate(body, after) {
    return run(async () => {
      if (session !== state.currentSession) throw new Error('The conversation changed. Reopen pinned memory.');
      try {
        memory = await write(session, { ...body, revision: memory.revision });
      } catch (err) {
        if (err.status === 409) {
          memory = await read(session);
          render();
        }
        throw err;
      }
      if (!dialog.open || session !== state.currentSession) return;
      resetPreview();
      render();
      after?.();
      await refreshEstimate();
    });
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    mutate(editing ? { action: 'edit', id: editing, text: note.value } : { action: 'create', text: note.value }, () => {
      resetEditor();
      note.focus();
    });
  });

  list.addEventListener('click', (event) => {
    const control = event.target.closest('[data-pin-action]');
    if (!control || busy) return;
    const { pinAction: action, pinId: id } = control.dataset;
    if (action === 'edit') {
      editing = id;
      note.value = memory.pins.find((pin) => pin.id === id).text;
      label.textContent = 'Edit note';
      submit.textContent = 'Save note';
      cancel.hidden = false;
      note.focus();
    } else {
      mutate(action === 'remove' ? { action, id } : { action: 'move', id, offset: action === 'up' ? -1 : 1 });
    }
  });

  doc.addEventListener('click', (event) => {
    const control = event.target.closest('[data-pin-message]');
    if (!control) return;
    run(async () => {
      const target = state.currentSession;
      if (!target || target.trashed) return;
      const current = await read(target);
      if (target !== state.currentSession) return;
      const messageId = control.dataset.pinMessage;
      const pinned = current.pins.find((pin) => pin.messageId === messageId);
      await write(
        target,
        pinned ? { action: 'remove', id: pinned.id, revision: current.revision } : { action: 'link', messageId }
      );
      announceStatus(pinned ? 'Message unpinned.' : 'Message pinned.');
    }, announceStatus);
  });
}
