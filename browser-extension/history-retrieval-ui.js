(function exposeHistoryRetrievalUi(root) {
  'use strict';

  function mount(container, { request, dismiss, approve, inspect, actionLabel, destination }) {
    const doc = container.ownerDocument;
    const make = (tag, text) => {
      const node = doc.createElement(tag);
      if (text) node.textContent = text;
      return node;
    };
    const button = (label, handler) => {
      const node = make('button', label);
      node.type = 'button';
      node.addEventListener('click', handler);
      return node;
    };
    const selected = new Map();
    let sequence = 0;
    let results = [];
    let preview;
    let parentSessionId;
    let busy = false;
    const title = make('h2', 'Find historical evidence');
    const hint = make(
      'p',
      `Search the verified older messages locally. Selected excerpts are quoted separately from persistent pins, generated memory, and recent history. Older statements may have been corrected or superseded. ${destination}`
    );
    const form = make('form');
    const label = make('label', 'Search original messages');
    const input = make('input');
    input.type = 'search';
    input.maxLength = 240;
    input.autocomplete = 'off';
    input.spellcheck = false;
    label.append(' ', input);
    const search = make('button', 'Search');
    form.append(label, ' ', search);
    const status = make('p');
    status.setAttribute('role', 'status');
    const resultsList = make('section');
    resultsList.setAttribute('aria-label', 'Ranked results');
    const selectionList = make('ul');
    const selectionStatus = make('p');
    selectionStatus.setAttribute('aria-live', 'polite');
    const clear = button('Clear selections', () => {
      selected.clear();
      updateSelection();
      input.focus();
    });
    const review = button('Preview continuation', reviewSelection);
    const previewStatus = make('p');
    previewStatus.setAttribute('role', 'status');
    const previewText = make('pre');
    previewText.tabIndex = 0;
    previewText.setAttribute('aria-label', 'Exact continuation');
    const confirm = button(actionLabel, () => {
      if (!preview || busy) return;
      busy = true;
      confirm.disabled = true;
      approve(
        preview,
        [...selected.values()].map(({ token }) => token)
      );
    });
    const cancel = button('Cancel', dismiss);
    container.append(
      title,
      hint,
      form,
      status,
      resultsList,
      make('h3', 'Selected excerpts'),
      selectionStatus,
      selectionList,
      clear,
      ' ',
      review,
      previewStatus,
      previewText,
      confirm,
      ' ',
      cancel
    );

    function resetPreview() {
      preview = null;
      previewStatus.textContent = '';
      previewText.textContent = '';
      previewText.hidden = true;
      confirm.hidden = true;
    }

    function updateSelection(focusId) {
      sequence += 1;
      resetPreview();
      selectionStatus.textContent = `${selected.size} selected (up to 12).`;
      selectionList.replaceChildren();
      for (const result of selected.values()) {
        const item = make(
          'li',
          `${result.sender === 'me' ? 'You' : 'Assistant'} · ${result.createdAt || 'Unknown time'} · ${result.id} `
        );
        item.append(
          button('Remove', () => {
            selected.delete(result.id);
            updateSelection(result.id);
          })
        );
        selectionList.append(item);
      }
      clear.disabled = !selected.size;
      review.disabled = !selected.size;
      renderResults(focusId);
    }

    function renderResults(focusId) {
      resultsList.replaceChildren();
      for (const result of results) {
        const item = make('article');
        const label = make('label');
        const select = make('input');
        select.type = 'checkbox';
        select.checked = selected.has(result.id);
        select.disabled = !select.checked && selected.size >= 12;
        select.addEventListener('change', () => {
          if (select.checked) selected.set(result.id, result);
          else selected.delete(result.id);
          updateSelection(result.id);
        });
        label.append(
          select,
          ` ${result.sender === 'me' ? 'You' : 'Assistant'} · ${result.createdAt || 'Unknown time'} · ${result.reason}`
        );
        const excerpt = make('pre', result.text);
        excerpt.tabIndex = 0;
        excerpt.setAttribute('aria-label', 'Original excerpt text');
        const omissions = [
          result.omittedBefore && 'Earlier text omitted.',
          result.omittedAfter && 'Later text omitted.'
        ]
          .filter(Boolean)
          .join(' ');
        item.append(label, excerpt);
        if (omissions) item.append(make('p', omissions));
        item.append(
          button('Open original message', async () => {
            try {
              await inspect(parentSessionId, result.id);
            } catch (error) {
              status.textContent = error.message;
            }
          })
        );
        resultsList.append(item);
        if (result.id === focusId) select.focus({ preventScroll: true });
      }
      if (focusId && !results.some(({ id }) => id === focusId)) input.focus({ preventScroll: true });
    }

    async function reviewSelection() {
      const current = ++sequence;
      resetPreview();
      previewStatus.textContent = 'Preparing the exact continuation…';
      try {
        const result = await request('preview', { selections: [...selected.values()].map(({ token }) => token) });
        if (sequence !== current) return;
        const { context } = result;
        const allocation = context.retrieval;
        previewStatus.textContent = [
          `Estimated context: ${context.estimatedTokens} / ${context.budgetTokens} tokens.`,
          `Historical evidence adds ${allocation?.additionalTokens || 0} estimated tokens.`,
          allocation?.omitted.length && `Omitted for space: ${allocation.omitted.join(', ')}.`,
          !context.fitsBudget &&
            'Required context exceeds the budget. Review Context settings or reduce required context.'
        ]
          .filter(Boolean)
          .join(' ');
        previewText.textContent = result.text;
        previewText.hidden = false;
        confirm.hidden = !context.fitsBudget;
        preview = result;
        previewText.focus();
      } catch (error) {
        if (sequence === current) previewStatus.textContent = error.message;
      }
    }

    let searchSequence = 0;
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const current = ++searchSequence;
      results = [];
      renderResults();
      status.textContent = 'Searching the local archive…';
      try {
        const response = await request('search', {
          query: input.value,
          selections: [...selected.values()].map(({ token }) => token)
        });
        if (searchSequence !== current) return;
        parentSessionId = response.parentSessionId;
        results = response.results;
        status.textContent = results.length ? `${results.length} ranked results.` : 'No matching historical messages.';
        renderResults();
      } catch (error) {
        if (searchSequence === current) status.textContent = error.message;
      }
    });
    input.addEventListener('input', () => {
      searchSequence += 1;
      results = [];
      renderResults();
      status.textContent = '';
    });
    updateSelection();
    input.focus();
    return { focus: () => input.focus() };
  }

  root.LocalChatHistoryRetrievalUi = { mount };
  if (typeof module !== 'undefined' && module.exports) module.exports = { mount };
})(globalThis);
