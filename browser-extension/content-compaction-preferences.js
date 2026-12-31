(function exposeCompactionPreferencesDialog(root, factory) {
  const shared =
    typeof module !== 'undefined' && module.exports
      ? require('./compaction-preferences')
      : root.LocalChatCompactionPreferences;
  const api = factory(shared);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.LocalChatCompactionPreferencesDialog = api;
})(globalThis, function createCompactionPreferencesDialog(shared) {
  'use strict';

  const ID = 'local-chat-compaction-preferences-modal';

  function open({ send, scope, getScopeKey, getBudget, start, supportsFresh, onSave, focusFallback }) {
    if (document.getElementById(ID)) return;
    const previousFocus = document.activeElement;
    const overlay = document.createElement('div');
    overlay.id = ID;
    overlay.className = 'local-chat-modal-backdrop';
    overlay.dataset.localChatProvider = scope.providerKey;
    overlay.innerHTML = `
      <div class="local-chat-modal-card local-chat-modal-card--compact" role="dialog" aria-modal="true" aria-labelledby="localChatCompactionPreferencesTitle">
        <div class="local-chat-modal-header">
          <div>
            <h2 id="localChatCompactionPreferencesTitle">Compaction settings</h2>
            <p>Saved presets and token targets apply in this browser profile. Focus applies only to this run.</p>
          </div>
          <button type="button" class="local-chat-modal-close" aria-label="Cancel" data-action="cancel">×</button>
        </div>
        <div class="local-chat-modal-form local-chat-context-settings-form">
          <label for="localChatCompactionPreset">Preset</label>
          <select id="localChatCompactionPreset" class="local-chat-modal-input" disabled></select>
          <p data-description></p>
          <label for="localChatSummaryTarget">Summary target (tokens)</label>
          <input id="localChatSummaryTarget" class="local-chat-modal-input" type="number" step="1" min="${shared.MIN_SUMMARY_TOKENS}" max="${shared.MAX_SUMMARY_TOKENS}" disabled>
          <label for="localChatRecentTarget">Recent-history target (tokens)</label>
          <input id="localChatRecentTarget" class="local-chat-modal-input" type="number" step="1" min="0" max="${shared.MAX_RETAIN_TOKENS}" disabled>
          <label for="localChatCompactionFocus">One-run focus (optional)</label>
          <textarea id="localChatCompactionFocus" class="local-chat-modal-input" rows="3" maxlength="${shared.MAX_FOCUS_LENGTH}" autocomplete="off" spellcheck="false"></textarea>
          <label for="localChatCompactionAction">Run action</label>
          <select id="localChatCompactionAction" class="local-chat-modal-input">
            <option value="compact">Compact</option>
            ${supportsFresh ? '<option value="fresh">Compact &amp; Continue</option>' : ''}
            <option value="rebuild">Rebuild from original archive</option>
          </select>
          <p>Changing these settings cannot recover details omitted by earlier summaries. Use Rebuild from original archive to reconsider older messages.</p>
          <div class="local-chat-modal-error" role="alert"></div>
          <div class="local-chat-compaction-preview" role="status" aria-live="polite"></div>
          <div class="local-chat-modal-actions local-chat-compaction-preferences-actions">
            <button type="button" class="local-chat-modal-button" data-action="defaults" disabled>Restore defaults</button>
            <button type="button" class="local-chat-modal-button" data-action="save" disabled>Save defaults</button>
            <button type="button" class="local-chat-modal-button" data-action="preview" disabled>Preview</button>
            <button type="button" class="local-chat-modal-button local-chat-modal-button--primary" data-action="run" disabled>Review &amp; run</button>
          </div>
        </div>
      </div>`;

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
      if (saving || !overlay.isConnected) return;
      sequence++;
      focus.value = '';
      preview.textContent = '';
      overlay.remove();
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('popstate', currentScope);
      window.navigation?.removeEventListener('currententrychange', currentScope);
      (previousFocus?.isConnected ? previousFocus : focusFallback())?.focus();
    }

    function currentScope() {
      if (!overlay.isConnected) return false;
      if (getScopeKey() === scope.key) return true;
      close();
      return false;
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
      if (!command || !loaded || saving || !currentScope()) return;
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
          const response = await send('SET_LOCAL_CHAT_COMPACTION_PREFERENCES', { preferences: choice });
          if (!response?.ok) throw new Error(response?.error || 'Could not save compaction preferences.');
          saving = false;
          if (!currentScope()) return;
          preview.textContent = 'Defaults saved. Any focus text still applies only to this run.';
          onSave();
          return;
        }
        if (!scope.sessionId) throw new Error('Select a local chat before previewing or running compaction.');
        const settings = shared.resolvePreferences({ ...choice, focus: focus.value });
        const rebuild = action.value === 'rebuild';
        if (command === 'run') {
          const fresh = action.value === 'fresh';
          close();
          start({ preferences: settings, review: true, rebuild, fresh });
          return;
        }

        preview.textContent = 'Calculating a local preview…';
        const providerBudget = await getBudget();
        if (request !== sequence || !currentScope()) return;
        const response = await send('PLAN_LOCAL_CHAT_COMPACTION', {
          sessionId: scope.sessionId,
          providerKey: scope.providerKey,
          requestId: 'handoff:req:preferences-preview',
          preferences: settings,
          providerBudget,
          previewOnly: true,
          rebuildFromParent: rebuild
        });
        if (request !== sequence || !currentScope()) return;
        if (!response?.ok || !response.plan?.preview || !response.plan?.settings) {
          throw new Error(response?.error || 'Update Local Chat App to preview compaction preferences.');
        }
        preview.textContent = shared.describePreview(response.plan, scope.providerName, scope.sessionTitle);
      } catch (failure) {
        if (request !== sequence || !currentScope()) return;
        preview.textContent = '';
        error.textContent = failure.message;
      } finally {
        saving = false;
      }
    });

    document.body.append(overlay);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('popstate', currentScope);
    window.navigation?.addEventListener('currententrychange', currentScope);
    find('[data-action="cancel"]').focus();
    send('GET_LOCAL_CHAT_COMPACTION_PREFERENCES')
      .then((response) => {
        if (!overlay.isConnected || !currentScope()) return;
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

    return { checkScope: currentScope, close };
  }

  return { open };
});
