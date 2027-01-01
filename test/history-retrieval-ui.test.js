const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const { mount } = require('../browser-extension/history-retrieval-ui');

test('historical review ignores stale search responses and only approves the exact selected preview', async () => {
  const { window } = new JSDOM('<main></main>', { pretendToBeVisual: true });
  const { document } = window;
  const callbacks = new Map();
  const approvals = [];
  const inspected = [];
  const candidate = (id) => ({
    token: 'token-' + id,
    id,
    sender: 'me',
    createdAt: '2020-01-02T00:00:00.000Z',
    reason: 'Exact command',
    text: '    npm run verify\n<script>hostile</script>',
    omittedBefore: 1
  });
  const preview = {
    text: 'Exact continuation with quoted <script>hostile</script>',
    context: {
      estimatedTokens: 25,
      budgetTokens: 30,
      fitsBudget: true,
      retrieval: { additionalTokens: 3, omitted: ['one'] }
    }
  };
  mount(document.querySelector('main'), {
    request(action, payload) {
      if (action === 'preview') {
        assert.deepEqual(payload.selections, ['token-two']);
        return Promise.resolve(preview);
      }
      return new Promise((resolve) => callbacks.set(payload.query, resolve));
    },
    approve: (...args) => approvals.push(args),
    inspect: (...args) => inspected.push(args),
    dismiss: () => {},
    actionLabel: 'Continue',
    destination: 'Review locally.'
  });
  const input = document.querySelector('[type="search"]');
  function search(value) {
    input.value = value;
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    document.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
  }
  const button = (name) => [...document.querySelectorAll('button')].find((node) => node.textContent === name);
  search('old');
  search('new');
  callbacks.get('new')({ parentSessionId: 'canonical', results: [candidate('one'), candidate('two')] });
  await Promise.resolve();
  callbacks.get('old')({ parentSessionId: 'wrong', results: [candidate('stale')] });
  await Promise.resolve();
  assert.equal(document.querySelectorAll('article').length, 2);
  assert.equal(document.querySelector('script'), null);
  assert.match(document.querySelector('article').textContent, /Earlier text omitted/);
  button('Open original message').click();
  assert.deepEqual(inspected, [['canonical', 'one']]);
  document.querySelectorAll('article input')[0].click();
  document.querySelectorAll('article input')[1].click();
  button('Remove').click();
  assert.equal(document.querySelectorAll('article input:checked').length, 1);
  button('Preview continuation').click();
  await Promise.resolve();
  assert.equal(document.querySelector('[aria-label="Exact continuation"]').textContent, preview.text);
  assert.match(document.querySelector('main').textContent, /Omitted for space: one/);
  button('Continue').click();
  assert.deepEqual(approvals, [[preview, ['token-two']]]);
  window.close();
});
