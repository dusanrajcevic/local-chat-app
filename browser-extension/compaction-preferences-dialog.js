(function preferencesFrame() {
  'use strict';

  function mount(document, port, { scope, supportsFresh }, shared = globalThis.LocalChatCompactionPreferences) {
    const overlay = document.querySelector('#local-chat-compaction-preferences-modal');
    const find = (selector) => overlay.querySelector(selector);
    const preset = find('#localChatCompactionPreset');
    const summary = find('#localChatSummaryTarget');
    const recent = find('#localChatRecentTarget');
    const focus = find('#localChatCompactionFocus');
    const action = find('#localChatCompactionAction');
    const preview = find('[role="status"]');
    const error = find('[role="alert"]');
    let loaded = false;
    let saving = false;
    let sequence = 0;
    let nextRequest = 0;
    const pending = new Map();

    port.onmessage = ({ data }) => {
      pending.get(data.id)?.(data.response);
      pending.delete(data.id);
    };
    function send(command, payload = {}) {
      return new Promise((resolve) => {
        const id = ++nextRequest;
        pending.set(id, resolve);
        port.postMessage({ id, command, ...payload });
      });
    }

    overlay.dataset.localChatProvider = scope.providerKey;
    if (!supportsFresh) action.querySelector('[value="fresh"]').remove();
    summary.min = shared.MIN_SUMMARY_TOKENS;
    summary.max = shared.MAX_SUMMARY_TOKENS;
    recent.min = 0;
    recent.max = shared.MAX_RETAIN_TOKENS;
    focus.maxLength = shared.MAX_FOCUS_LENGTH;

    for (const [key, item] of Object.entries(shared.PRESETS)) {
      const option = document.createElement('option');
      option.value = key;
      option.textContent = item.label;
      preset.append(option);
    }

    function updateFields(choice) {
      const settings = shared.resolvePreferences(choice);
      preset.value = settings.preset;
      summary.value = settings.summaryTargetTokens;
      recent.value = settings.retainTokens;
      summary.disabled = recent.disabled = settings.preset !== 'custom';
      find('[data-description]').textContent = shared.PRESETS[settings.preset].description;
    }

    function readChoice() {
      return shared.normalizePreferences({
        preset: preset.value,
        summaryTargetTokens: summary.valueAsNumber,
        retainTokens: recent.valueAsNumber
      });
    }

    function close() {
      sequence++;
      focus.value = '';
      preview.textContent = '';
      port.postMessage({ command: 'close' });
    }

    function onKeyDown(event) {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
        close();
      }
      if (event.key !== 'Tab') return;
      const controls = [...overlay.querySelectorAll('button, select, input, textarea')].filter(
        (control) => !control.disabled
      );
      const first = controls[0];
      const last = controls.at(-1);
      if (!overlay.contains(document.activeElement) || document.activeElement === (event.shiftKey ? first : last)) {
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
      }
    }

    function clearPreview() {
      sequence++;
      preview.textContent = '';
      error.textContent = '';
    }

    preset.addEventListener('change', () => updateFields({ preset: preset.value, ...shared.PRESETS[preset.value] }));
    overlay.addEventListener('input', clearPreview);
    overlay.addEventListener('change', clearPreview);
    overlay.addEventListener('click', async (event) => {
      const command = event.target.closest('[data-action]')?.dataset.action;
      if (event.target === overlay || command === 'cancel') return close();
      if (!command || !loaded || saving) return;
      clearPreview();
      const request = sequence;
      try {
        if (command === 'defaults') {
          updateFields();
          focus.value = '';
          action.value = 'compact';
          preview.textContent = 'Balanced defaults selected. Choose Save defaults to apply them to future runs.';
          return;
        }
        const choice = readChoice();
        if (command === 'save') {
          saving = true;
          const response = await send('save', { preferences: choice });
          if (!response?.ok) throw new Error(response?.error || 'Could not save compaction preferences.');
          saving = false;
          if (request !== sequence) return;
          preview.textContent = 'Defaults saved. Any focus text still applies only to this run.';
          return;
        }
        const settings = shared.resolvePreferences({ ...choice, focus: focus.value });
        const rebuild = action.value === 'rebuild';
        if (command === 'run') {
          const fresh = action.value === 'fresh';
          const response = await send('run', { preferences: settings, rebuild, fresh });
          if (!response?.ok) throw new Error(response?.error || 'Could not start compaction.');
          return;
        }

        preview.textContent = 'Calculating a local preview…';
        const response = await send('preview', { preferences: settings, rebuild });
        if (request !== sequence) return;
        if (!response?.ok || !response.plan?.preview || !response.plan?.settings) {
          throw new Error(response?.error || 'Update Local Chat App to preview compaction preferences.');
        }
        preview.textContent = shared.describePreview(response.plan, scope.providerName, scope.sessionTitle);
      } catch (failure) {
        if (request !== sequence) return;
        preview.textContent = '';
        error.textContent = failure.message;
      } finally {
        saving = false;
      }
    });

    document.addEventListener('keydown', onKeyDown);
    find('[data-action="cancel"]').focus();
    send('load')
      .then((response) => {
        if (!response?.ok) throw new Error(response?.error || 'Could not load compaction preferences.');
        updateFields(response.preferences);
        loaded = true;
        preset.disabled = false;
        overlay.querySelectorAll('button[data-action]').forEach((button) => {
          button.disabled = false;
        });
        if (document.activeElement === find('[data-action="cancel"]')) preset.focus();
      })
      .catch((failure) => {
        error.textContent = failure.message;
      });
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { mount };
    return;
  }

  const nonce = location.hash.slice(1);
  function initialize(event) {
    if (!nonce || event.source !== parent || event.data?.nonce !== nonce || event.ports.length !== 1) return;
    window.removeEventListener('message', initialize);
    mount(document, event.ports[0], event.data);
  }
  window.addEventListener('message', initialize);
})();
