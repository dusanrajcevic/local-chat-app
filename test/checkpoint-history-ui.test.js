const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

test('memory history previews text safely and restores only after explicit confirmation', async () => {
  const { wireCheckpointHistory } = await import('../public/app/controllers/checkpoint-history.mjs');
  const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
  const { window } = new JSDOM(html, { url: 'http://127.0.0.1:3000' });
  const doc = window.document;
  const dialog = doc.querySelector('#checkpointHistoryDialog');
  dialog.showModal = () => {
    dialog.open = true;
  };
  dialog.close = () => {
    dialog.open = false;
    dialog.dispatchEvent(new window.Event('close'));
  };
  const calls = [];
  let loaded = false;
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  wireCheckpointHistory({
    doc,
    state: { currentSession: { id: 'example', kind: 'compacted' } },
    openSession: async () => {
      loaded = true;
    },
    announceStatus: () => {},
    api: async (url, options) => {
      calls.push({ url, options });
      if (options?.method === 'POST') return {};
      if (url.endsWith('/first'))
        return {
          text: '<img src=x onerror=alert(1)>',
          currentRevision: 'latest',
          retainedMessageCount: 3,
          estimatedTokens: 140000,
          budgetTokens: 128000,
          overBudget: true
        };
      return {
        retentionNotice: 'Keep five previous revisions.',
        revisions: [{ id: 'first', createdAt: '2026-01-01T00:00:00Z', coveredMessageCount: 2, available: true }]
      };
    }
  });
  const opener = doc.querySelector('#checkpointHistoryBtn');
  opener.hidden = false;
  opener.focus();
  opener.click();
  await tick();
  assert.equal(dialog.getAttribute('aria-labelledby'), 'checkpointHistoryTitle');
  assert.equal(doc.activeElement.id, 'closeCheckpointHistoryBtn');
  doc.querySelector('#checkpointRevisionList button').click();
  await tick();
  assert.equal(doc.activeElement.id, 'checkpointPreviewTitle');
  assert.match(dialog.textContent, /140,?000.*128,?000/s);
  assert.match(dialog.textContent, /Rebuild from original archive/);
  assert.equal(dialog.querySelector('img'), null);
  assert.equal(calls.length, 2);
  doc.querySelector('#restoreCheckpointBtn').click();
  await tick();
  assert.equal(calls[2].options.method, 'POST');
  assert.equal(JSON.parse(calls[2].options.body).acceptOverBudget, true);
  assert.equal(loaded, true);
  assert.equal(doc.activeElement, opener);
  assert.equal(doc.querySelector('#checkpointPreviewText').textContent, '');
  window.close();
});
