import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { chromium } from '@playwright/test';

import {
  apiJson,
  extensionServiceWorker,
  getFreePort,
  launchExtensionContext,
  pollUntil,
  readProviderFixture,
  responseHasProtocolText,
  waitForHealth
} from './compaction-workflow-support.mjs';
import promptV2 from '../browser-extension/compaction-prompt-v2.js';
import planner from '../src/server/services/compaction-planner.js';
import { monitorBrowserFailures } from './playwright-support.mjs';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const EXTENSION_DIR = path.join(ROOT_DIR, 'browser-extension');
const PROVIDER_URL = 'https://chatgpt.com/local-chat-e2e?temporary-chat=true';
const HISTORICAL_COMMAND = 'npm run verify -- --synthetic-history-fixture';
const PROTOCOL_MARKERS = ['<<<LOCAL_CHAT_HANDOFF_REQUEST_V2>>>', '<<<LOCAL_CHAT_HANDOFF_RESPONSE_V2>>>'];

async function createSourceSession(baseUrl, title, messagePrefix = title) {
  const session = await apiJson(baseUrl, '/api/sessions', {
    method: 'POST',
    body: JSON.stringify({ title, aiName: 'ChatGPT' })
  });

  for (const [index, sender] of ['me', 'bot', 'me', 'bot', 'me', 'bot', 'me', 'bot'].entries()) {
    await apiJson(baseUrl, `/api/sessions/${encodeURIComponent(session.id)}/messages`, {
      method: 'POST',
      body: JSON.stringify({
        sender,
        text: `${messagePrefix} source message ${index + 1} ${index === 0 ? `\n    ${HISTORICAL_COMMAND}\n` : ''}${'Context details. '.repeat(380)}`,
        source: 'e2e',
        providerKey: 'chatgpt'
      })
    });
  }

  await apiJson(baseUrl, '/api/active-session', {
    method: 'PUT',
    body: JSON.stringify({ sessionId: session.id })
  });
  return apiJson(baseUrl, `/api/sessions/${encodeURIComponent(session.id)}`);
}

async function createPairingCode(baseUrl) {
  return apiJson(baseUrl, '/api/extension/pairing-code', {
    method: 'POST',
    body: JSON.stringify({})
  });
}

async function pairExtension(context, extensionId, baseUrl) {
  const pairing = await createPairingCode(baseUrl);
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  await popup.waitForFunction(
    (configuredUrl) => document.querySelector('#localAppUrl').value === configuredUrl,
    baseUrl
  );
  await popup.locator('#pairingCode').fill(pairing.code);
  await popup.locator('#pair').click();
  const status = popup.locator('#status').filter({ hasText: /Paired with Local Chat App|Could not pair:/ });
  await status.waitFor();
  assert.match(await status.textContent(), /^Paired with Local Chat App/);
  return popup;
}

async function refreshExtensionSidebar(page) {
  await page.locator('[data-local-sidebar-refresh]').click();
  await page.waitForTimeout(120);
}

async function activateSourceSession(baseUrl, providerPage, sessionId) {
  await apiJson(baseUrl, '/api/active-session', {
    method: 'PUT',
    body: JSON.stringify({ sessionId })
  });
  await refreshExtensionSidebar(providerPage);
  await providerPage
    .locator(`[data-local-sidebar-session-id="${sessionId}"] .local-chat-sidebar-chat.active`)
    .waitFor();
}

async function waitForCompactionPhase(page, phase, timeout = 15_000) {
  try {
    await page.locator(`[data-local-compaction-phase="${phase}"]`).waitFor({ timeout });
  } catch (error) {
    const status = await page.locator('[data-local-compaction-phase]').allTextContents();
    throw new Error(
      `Expected compaction phase ${phase}. Current status: ${status.join(' ')}. Toast: ${(await page.locator('#local-chat-save-toast').allTextContents()).join(' ')}`,
      { cause: error }
    );
  }
}

async function waitForFreshReview(freshPage, providerPage, freshFailures, timeout = 10_000) {
  const freshReady = freshPage.getByRole('status').filter({ hasText: 'Ready to review' });
  try {
    await freshReady.waitFor({ timeout });
  } catch (error) {
    const readStatus = (page) => page.locator('.local-chat-fresh-status').allTextContents();
    throw new Error(
      `Fresh chat failed at ${freshPage.url()}: ${[...(await readStatus(freshPage)), ...(await readStatus(providerPage)), ...freshFailures].join(' ')}`,
      { cause: error }
    );
  }
}

async function assertNoCompactedChild(baseUrl, parentId) {
  const parent = await apiJson(baseUrl, `/api/sessions/${encodeURIComponent(parentId)}`);
  assert.equal(parent.kind, 'normal');
  assert.equal(parent.compactedSessionId, null);
  assert.equal(responseHasProtocolText(parent, PROTOCOL_MARKERS), false);
}

async function reviewHistoricalCommand(dialog) {
  await dialog.getByRole('searchbox').fill(`"${HISTORICAL_COMMAND}"`);
  await dialog.getByRole('button', { name: 'Search', exact: true }).click();
  await dialog.getByRole('checkbox').check();
  await dialog.getByRole('button', { name: 'Preview continuation' }).click();
  const exact = dialog.getByLabel('Exact continuation', { exact: true });
  await exact.waitFor();
  const text = await exact.textContent();
  assert.equal(text.split(HISTORICAL_COMMAND).length - 1, 1);
  return text;
}

async function exerciseLoadPast(context, baseUrl, originalId, parent, childId) {
  const post = (url, body, method = 'POST') => apiJson(baseUrl, url, { method, body: JSON.stringify(body) });
  const append = (id, text) => post(`/api/sessions/${id}/messages`, { sender: 'me', text });
  const literal = [
    '```js',
    '  const value = "<img src=x onerror=alert(1)>";',
    '```',
    '[link](javascript:alert(1))'
  ].join('\n');
  await append(childId, literal);
  await append(childId, literal);
  const expected = await apiJson(baseUrl, `/api/sessions/${childId}/export`);
  assert.equal(expected.text.split(literal).length, 3);
  const large = await post('/api/sessions', { title: 'Over budget fixture' });
  await append(large.id, 'Large context '.repeat(40000));

  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const failures = monitorBrowserFailures(page);
  await page.goto(PROVIDER_URL);
  await page.locator('#conversation').evaluate((node) => node.replaceChildren());
  const input = page.locator('#prompt-textarea');
  const opener = page.getByRole('button', { name: 'Load past conversations' });
  const modal = page.locator('#local-chat-load-past-modal');
  const select = (id) => modal.locator(`[data-local-chat-session-id="${id}"]`).click();
  const sidebar = (id) => page.locator(`button.local-chat-sidebar-chat[data-local-sidebar-session-id="${id}"]`);
  const active = async (id) => {
    await page.locator(`button.local-chat-sidebar-chat.active[data-local-sidebar-session-id="${id}"]`).waitFor();
    assert.equal((await apiJson(baseUrl, '/api/active-session')).sessionId, id);
  };
  const error = async (pattern) => {
    await page.locator('#local-chat-save-toast.error.show[role="status"]').filter({ hasText: pattern }).waitFor();
    await active(originalId);
  };
  await active(originalId);
  await input.fill('Keep this draft');
  await opener.click();
  await select(childId);
  await error(/draft/i);
  assert.equal(await input.inputValue(), 'Keep this draft');
  await page.keyboard.press('Escape');
  assert.ok(await opener.evaluate((node) => document.activeElement === node));
  await input.fill('');
  await page.locator('#composer').evaluate((form) => {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.setAttribute('aria-label', 'Remove pasted text attachment');
    chip.textContent = 'Pasted text';
    chip.onclick = () => chip.remove();
    form.append(chip);
  });
  await opener.click();
  await select(childId);
  await error(/attachment/i);
  const chip = page.locator('[aria-label="Remove pasted text attachment"]');
  assert.ok(await chip.isVisible());
  assert.equal(await input.inputValue(), '');
  await page.keyboard.press('Escape');
  await chip.click();

  await opener.click();
  await select(large.id);
  await page.locator('#local-chat-context-budget-modal [data-local-chat-dialog-cancel]').click();
  await error(/too large/i);
  assert.equal(await input.inputValue(), '');
  assert.ok(await modal.isVisible());
  await input.evaluate((node) =>
    node.addEventListener(
      'input',
      () => {
        setTimeout(() => {
          node.value = node.value.slice(0, 40);
        }, 50);
      },
      { once: true }
    )
  );
  await select(childId);
  await error(/complete continuation/i);
  assert.equal(await input.inputValue(), expected.text.slice(0, 40));
  await page.keyboard.press('Escape');
  await input.fill('');

  // Switch in another client while the provider is settling. The conditional
  // activation must leave that selection intact even if the sidebar is stale.
  await opener.click();
  await select(childId);
  await page.waitForFunction(() => document.querySelector('#prompt-textarea').value.length > 40);
  await post('/api/active-session', { sessionId: parent.id }, 'PUT');
  await page
    .locator('#local-chat-save-toast.error.show')
    .filter({ hasText: /session changed/i })
    .waitFor();
  await page.keyboard.press('Escape');
  await refreshExtensionSidebar(page);
  await active(parent.id);
  await input.fill('');

  await opener.click();
  await select(childId);
  await modal.waitFor({ state: 'detached' });
  assert.equal(await input.inputValue(), expected.text);
  assert.ok(await input.evaluate((node) => document.activeElement === node));
  await active(childId);
  assert.equal(await page.locator('#conversation').textContent(), '');

  await input.fill('');
  await page.locator('#conversation').evaluate((node) => {
    node.innerHTML = '<article><div>Can you explain the pasted text?</div></article>';
  });
  await sidebar(originalId).click();
  await active(originalId);
  assert.equal(await input.inputValue(), (await apiJson(baseUrl, `/api/sessions/${originalId}/export`)).text);
  await input.fill('');
  assert.ok(!expected.text.includes(HISTORICAL_COMMAND));
  await opener.click();
  await modal.getByText('Find historical evidence before loading').click();
  await select(childId);
  const getHistoryFrame = () =>
    pollUntil(() => page.frames().find((frame) => frame.url().includes('/history-retrieval-dialog.html')), Boolean, {
      label: 'isolated history retrieval frame'
    });
  let history = await getHistoryFrame();
  await history.getByRole('searchbox').fill(`"${HISTORICAL_COMMAND}"`);
  await history.getByRole('button', { name: 'Search', exact: true }).click();
  await history.getByRole('checkbox').check();
  assert.equal(await page.evaluate(() => !!document.querySelector('iframe[src*="history-retrieval"]')), false);
  assert.doesNotMatch(await page.locator('body').textContent(), /synthetic-history-fixture/);
  assert.equal(await input.inputValue(), '');
  await history.getByRole('button', { name: 'Remove', exact: true }).click();
  assert.equal(await history.getByRole('button', { name: 'Preview continuation' }).isDisabled(), true);
  await history.getByRole('button', { name: 'Cancel', exact: true }).click();
  assert.equal(await input.inputValue(), '');
  await active(originalId);

  await select(childId);
  history = await getHistoryFrame();
  await history.getByRole('searchbox').fill(`"${HISTORICAL_COMMAND}"`);
  await history.getByRole('button', { name: 'Search', exact: true }).click();
  await history.getByRole('checkbox').check();
  await history.getByRole('button', { name: 'Preview continuation' }).click();
  const exact = history.getByLabel('Exact continuation', { exact: true });
  await exact.waitFor();
  const historicalPreview = await exact.textContent();
  assert.equal(historicalPreview.split(HISTORICAL_COMMAND).length - 1, 1);
  assert.match(historicalPreview, /Quoted historical evidence/);
  assert.doesNotMatch(await page.locator('body').textContent(), /synthetic-history-fixture/);
  await history.getByRole('button', { name: 'Continue', exact: true }).click();
  await modal.waitFor({ state: 'detached' });
  assert.equal(await input.inputValue(), historicalPreview);
  await active(childId);
  const followUp = 'Synthetic follow-up after finding an exact command.';
  await input.fill('');
  await input.fill(`${historicalPreview}\n\n${followUp}`);
  await page.locator('#send-button').click();
  const savedFollowUp = await pollUntil(
    () => apiJson(baseUrl, `/api/sessions/${childId}`),
    (session) => session.messages.at(-1)?.text === 'Continuation response for: ' + followUp,
    { label: 'completed retrieval follow-up autosave' }
  );
  assert.equal(savedFollowUp.messages.at(-2).text, followUp);
  assert.equal(savedFollowUp.messages.filter(({ text }) => text === followUp).length, 1);
  assert.ok(!savedFollowUp.messages.some(({ text }) => text.includes(HISTORICAL_COMMAND)));

  // Load past is available in empty provider chats.
  await page.goto('https://chatgpt.com/?temporary-chat=true');
  await activateSourceSession(baseUrl, page, originalId);
  const pinnedText = 'Private Load past fixture note.';
  const pinEndpoint = `/api/sessions/${childId}/pinned-memory`;
  const originalPins = await post(pinEndpoint, { action: 'create', text: pinnedText, revision: 0 });
  await opener.click();
  await select(childId);
  await page.locator('[data-local-chat-pin-preview]').waitFor({ state: 'attached' });
  assert.doesNotMatch(await page.locator('body').textContent(), /Private Load past fixture note/);
  await post(pinEndpoint, {
    action: 'edit',
    id: originalPins.pins[0].id,
    text: pinnedText + ' Edited.',
    revision: originalPins.revision
  });
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await error(/continuation changed/i);
  assert.equal(await input.inputValue(), '');
  await page.keyboard.press('Escape');
  await post(
    `/api/sessions/${parent.id}/messages/${parent.messages[0].id}`,
    { text: 'Invalidate the covered prefix' },
    'PATCH'
  );
  const stale = await fetch(`${baseUrl}/api/sessions/${childId}/export`);
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).code, 'compaction_invalidated');
  await opener.click();
  await select(childId);
  await error(/out of date/i);
  assert.equal(await input.inputValue(), '');
  await page.keyboard.press('Escape');
  await page.locator('#local-chat-save-toast.show').waitFor({ state: 'detached' });
  await sidebar(childId).click();
  await error(/out of date/i);
  assert.equal(await input.inputValue(), '');
  const prompt = 'Check the original autosave destination after the failed load.';
  await input.fill(prompt);
  await page.locator('#send-button').click();
  const saved = await pollUntil(
    () => apiJson(baseUrl, `/api/sessions/${originalId}`),
    (session) => session.messages.at(-1)?.text === 'Continuation response for: ' + prompt,
    { label: 'autosave after failed continuation' }
  );
  assert.equal(saved.messages.at(-2).text, prompt);
  assert.ok(
    !(await apiJson(baseUrl, `/api/sessions/${childId}`)).messages.some((message) => message.text.includes(prompt))
  );
  await active(originalId);
  assert.deepEqual(failures, []);
  await page.close();
}

async function exerciseAutomaticCompact(context, worker, baseUrl, { cancel = false, late = false } = {}) {
  const parent = await createSourceSession(baseUrl, 'Automatic compact fixture');
  const pin = 'Synthetic private pin excluded from the automatic provider request.';
  await apiJson(baseUrl, `/api/sessions/${parent.id}/pinned-memory`, {
    method: 'POST',
    body: JSON.stringify({ action: 'create', text: pin, revision: 0 })
  });
  await worker.evaluate(
    (late) =>
      chrome.storage.local.set({
        localChatCompactionPreferences: { version: 1, preset: 'balanced' },
        localChatContextSettings: {
          version: 1,
          thresholds: { suggestPercent: 70, warnPercent: 85, reservePercent: 15 },
          ...(late ? { automationPercent: 70 } : {}),
          providers: { chatgpt: { window: late ? 32000 : 60000, models: {}, activeModel: '' } }
        }
      }),
    late
  );
  const page = await context.newPage();
  const failures = monitorBrowserFailures(page);
  page.setDefaultTimeout(10000);
  await page.goto('https://chatgpt.com/?temporary-chat=true&automation-fixture=1');
  await page.locator('[data-local-chat-sidebar]').waitFor();
  await page.locator(`[data-local-sidebar-session-id="${parent.id}"] .local-chat-sidebar-chat.active`).waitFor();
  const input = page.locator('#prompt-textarea');
  await input.fill('First verified exchange for automatic Compact.');
  await page.locator('#send-button').click();
  await page.waitForURL('**/c/local-chat-automation?temporary-chat=true');
  await pollUntil(
    async () => (await apiJson(baseUrl, `/api/sessions/${parent.id}`)).messages.length,
    (count) => count === parent.messages.length + 2,
    { label: 'both first-exchange autosaves' }
  );
  await pollUntil(
    () =>
      worker.evaluate(
        async () =>
          Object.values(
            (await chrome.storage.local.get('localChatCompactionAutomation')).localChatCompactionAutomation?.records ||
              {}
          ).find((record) => record.sample?.count === 2)?.sample?.count
      ),
    (count) => count === 2,
    { label: 'verified first provider exchange' }
  );
  assert.equal(await page.evaluate(() => window.__localChatE2E.lastHandoffRequest()), '');

  const frameReady = page.waitForEvent('framenavigated', {
    predicate: (frame) => frame.url().includes('/compaction-preferences-dialog.html#')
  });
  await page.getByRole('button', { name: 'Compaction settings' }).click();
  const dialog = (await frameReady).getByRole('dialog', { name: 'Compaction settings' });
  await dialog.locator('summary').filter({ hasText: 'Automatic Compact' }).click();
  await dialog.getByText(new RegExp(`The trigger is ${late ? 70 : 35}%`)).waitFor();
  await dialog.getByRole('button', { name: 'Enable automatic Compact', exact: true }).click();
  await dialog.getByText('Enabled for this conversation.', { exact: true }).waitFor();
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();

  const before = context.pages().length;
  await input.fill('Second verified exchange. ' + 'Synthetic project notes. '.repeat(late ? 1840 : 1740));
  await page.locator('#send-button').click();
  const automationStatus = page.locator('[data-local-sidebar-automation] [role="status"]');
  if (late) {
    await automationStatus.filter({ hasText: /Estimated provider space cannot fit the full run/ }).waitFor();
    assert.equal(await page.evaluate(() => window.__localChatE2E.lastHandoffRequest()), '');
    await assertNoCompactedChild(baseUrl, parent.id);
    assert.deepEqual(failures, []);
    await page.close();
    return;
  }
  await automationStatus.filter({ hasText: /^Automatic Compact to ChatGPT in 10 seconds/ }).waitFor();
  assert.equal(await page.locator('[data-local-sidebar-automation-cancel]:not([hidden])').isVisible(), true);
  assert.equal(await page.evaluate(() => window.__localChatE2E.lastHandoffRequest()), '');
  if (cancel) {
    await input.pressSequentially('Draft entered during the automatic countdown');
    await automationStatus.filter({ hasText: 'Automatic Compact cancelled before sending.' }).waitFor();
    assert.equal(await input.inputValue(), 'Draft entered during the automatic countdown');
    assert.equal(await page.evaluate(() => window.__localChatE2E.lastHandoffRequest()), '');
    await assertNoCompactedChild(baseUrl, parent.id);
    assert.deepEqual(failures, []);
    await page.close();
    return;
  }
  await pollUntil(
    () => apiJson(baseUrl, `/api/sessions/${parent.id}`),
    (session) => Boolean(session.compactedSessionId),
    { label: 'automatic compact commit', timeoutMs: 18000 }
  );
  const submitted = await page.evaluate(() => window.__localChatE2E.lastHandoffRequest());
  assert.match(submitted, /Automatic compact fixture/);
  assert.equal(submitted.includes(pin), false);
  const pinned = await apiJson(baseUrl, `/api/sessions/${parent.id}/pinned-memory`);
  assert.ok(JSON.stringify(pinned).includes(pin));
  assert.equal(context.pages().length, before);
  assert.match(page.url(), /\/c\/local-chat-automation/);
  assert.equal(await input.inputValue(), '');
  assert.deepEqual(failures, []);
  await page.close();
}

async function stopServer(serverProcess) {
  if (serverProcess.exitCode !== null) return;
  serverProcess.kill('SIGTERM');
  await Promise.race([
    new Promise((resolve) => serverProcess.once('exit', resolve)),
    new Promise((resolve) => setTimeout(resolve, 4_000))
  ]);
  if (serverProcess.exitCode === null) serverProcess.kill('SIGKILL');
}

async function withCompactionFixture(run) {
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-chat-compaction-e2e-data-'));
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-chat-compaction-e2e-browser-'));
  const providerFixture = readProviderFixture(ROOT_DIR);
  const serverProcess = spawn(process.execPath, ['server.js'], {
    cwd: ROOT_DIR,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      LOCAL_CHAT_DATA_DIR: dataDir
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const stderr = [];
  serverProcess.stderr.on('data', (chunk) => stderr.push(String(chunk)));

  let context;
  try {
    await waitForHealth(baseUrl);

    context = await launchExtensionContext({ chromium, userDataDir, extensionPath: EXTENSION_DIR });
    const serviceWorker = await extensionServiceWorker(context);
    const extensionId = serviceWorker.url().split('/')[2];
    assert.match(extensionId, /^[a-p]{32}$/);
    await serviceWorker.evaluate(
      (localAppUrl) => (chrome.storage.sync || chrome.storage.local).set({ localAppUrl }),
      baseUrl
    );
    await pairExtension(context, extensionId, baseUrl);

    await context.route('https://chatgpt.com/**', async (route) => {
      if (route.request().resourceType() === 'document') {
        await route.fulfill({ status: 200, contentType: 'text/html', body: providerFixture });
        return;
      }
      await route.fulfill({ status: 204, body: '' });
    });

    await run({ context, serviceWorker, baseUrl, dataDir });
  } finally {
    await context?.close().catch(() => {});
    await stopServer(serverProcess);
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }

  assert.equal(serverProcess.exitCode === 0 || serverProcess.signalCode === 'SIGTERM', true, stderr.join(''));
}

test('browser extension compaction workflow works end to end', { timeout: 110000 }, async () => {
  await withCompactionFixture(async ({ context, baseUrl }) => {
    const happyParent = await createSourceSession(baseUrl, 'Compaction E2E source', 'Happy');
    const providerPage = await context.newPage();
    const providerFailures = monitorBrowserFailures(providerPage);
    providerPage.setDefaultTimeout(15_000);
    await providerPage.goto(PROVIDER_URL, { waitUntil: 'domcontentloaded' });
    await providerPage.locator('[data-local-chat-sidebar]').waitFor();
    await providerPage
      .locator(`[data-local-sidebar-session-id="${happyParent.id}"] .local-chat-sidebar-chat.active`)
      .waitFor();

    const compactButton = providerPage.locator('[data-local-sidebar-compact]');
    assert.equal(await compactButton.isEnabled(), true);
    const input = providerPage.locator('#prompt-textarea');
    await input.fill('A draft to preserve');
    await compactButton.click();
    await waitForCompactionPhase(providerPage, 'error');
    assert.equal(await input.inputValue(), 'A draft to preserve');
    await input.fill('');
    await providerPage.evaluate(() => {
      const file = document.createElement('button');
      file.setAttribute('aria-label', 'Remove attachment');
      document.querySelector('#composer').append(file);
    });
    await compactButton.click();
    await waitForCompactionPhase(providerPage, 'error');
    assert.match(await providerPage.locator('[data-local-compaction-phase="error"]').textContent(), /attachment/i);
    await providerPage.locator('[aria-label="Remove attachment"]').evaluate((button) => button.remove());
    assert.equal(await providerPage.evaluate(() => window.__localChatE2E.lastHandoffRequest()), '');
    const preferencesButton = providerPage.getByRole('button', { name: 'Compaction settings' });
    const openPreferences = async () => {
      const frameReady = providerPage.waitForEvent('framenavigated', {
        predicate: (frame) => frame.url().includes('/compaction-preferences-dialog.html#')
      });
      await preferencesButton.click();
      return (await frameReady).getByRole('dialog', { name: 'Compaction settings' });
    };
    let preferencesDialog = await openPreferences();
    await preferencesDialog.getByLabel('Preset', { exact: true }).selectOption('research');
    await providerPage.evaluate(() => {
      window.preferenceInteractions = [];
      for (const type of ['keydown', 'beforeinput', 'input', 'paste']) {
        document.addEventListener(type, () => window.preferenceInteractions.push(type), true);
      }
    });
    let focusInput = preferencesDialog.getByLabel('One-run focus (optional)');
    await focusInput.press('S');
    await focusInput.fill('Sources and uncertainty.\n<keep> Δ');
    await focusInput.dispatchEvent('paste', { bubbles: true, composed: true });
    await preferencesDialog.getByRole('button', { name: 'Preview', exact: true }).click();
    const preferencePreview = preferencesDialog.getByRole('status');
    await preferencePreview.filter({ hasText: /Research.*Compaction E2E source.*ChatGPT/s }).waitFor();
    assert.match(await preferencePreview.textContent(), /Sources and uncertainty[\s\S]*<keep> Δ/);
    assert.deepEqual(
      await providerPage.evaluate(() => ({
        field: document.querySelector('#localChatCompactionFocus'),
        hostExposesShadow: Boolean(document.querySelector('#local-chat-compaction-preferences-modal > div').shadowRoot),
        previewLeaked: document.body.textContent.includes('Sources and uncertainty.'),
        interactions: window.preferenceInteractions
      })),
      { field: null, hostExposesShadow: false, previewLeaked: false, interactions: [] }
    );
    const viewport = providerPage.viewportSize();
    for (const [width, colorScheme] of [
      [240, 'dark'],
      [270, 'light']
    ]) {
      await providerPage.emulateMedia({ colorScheme });
      await providerPage.setViewportSize({ width, height: 640 });
      assert.ok(
        await preferencesDialog.evaluate((dialog) => {
          const rect = dialog.getBoundingClientRect();
          return rect.left >= 0 && rect.right <= innerWidth;
        })
      );
    }
    if (viewport) await providerPage.setViewportSize(viewport);
    await providerPage.emulateMedia({ colorScheme: null });
    await focusInput.focus();
    await providerPage.keyboard.press('Escape');
    await providerPage.locator('#local-chat-compaction-preferences-modal').waitFor({ state: 'detached' });
    assert.ok(await preferencesButton.evaluate((button) => document.activeElement === button));
    assert.equal(await providerPage.evaluate(() => window.__localChatE2E.lastHandoffRequest()), '');
    await compactButton.click();
    await waitForCompactionPhase(providerPage, 'waiting-response');

    const submittedHandoffRequest = await providerPage.evaluate(() => window.__localChatE2E.lastHandoffRequest());
    assert.match(submittedHandoffRequest, /<<<LOCAL_CHAT_MESSAGE_BATCH_V2>>>/);
    assert.match(submittedHandoffRequest, /<<<END_LOCAL_CHAT_MESSAGE_BATCH_V2>>>/);
    for (let index = 1; index <= 4; index += 1) {
      assert.match(submittedHandoffRequest, new RegExp(`Happy source message ${index}`));
    }
    assert.doesNotMatch(submittedHandoffRequest, /Happy source message [5-8]/);
    assert.match(submittedHandoffRequest, /Summary target: up to 3000 tokens/);
    assert.equal(await providerPage.evaluate(() => window.__localChatE2E.isGeneratingHandoff()), true);
    await assertNoCompactedChild(baseUrl, happyParent.id);

    const pendingResponse = providerPage.locator('[data-local-chat-compaction-pending-response="true"]').last();
    await pendingResponse.waitFor({ state: 'attached' });
    assert.notEqual(await pendingResponse.evaluate((element) => getComputedStyle(element).display), 'none');
    assert.equal(await pendingResponse.locator('button[aria-label*="Copy" i]').count(), 0);
    assert.equal(await providerPage.locator('[data-local-chat-compaction-turn="response"]').count(), 0);
    await assertNoCompactedChild(baseUrl, happyParent.id);

    await waitForCompactionPhase(providerPage, 'complete');
    assert.equal(await providerPage.evaluate(() => window.__localChatE2E.isGeneratingHandoff()), false);

    const requestTurn = providerPage.locator('[data-local-chat-compaction-turn="request"]');
    const responseTurn = providerPage.locator('[data-local-chat-compaction-turn="response"]').last();
    await requestTurn.waitFor({ state: 'attached' });
    await responseTurn.waitFor({ state: 'attached' });
    assert.equal(await requestTurn.evaluate((element) => getComputedStyle(element).display), 'none');
    assert.equal(await responseTurn.evaluate((element) => getComputedStyle(element).display), 'none');

    const activeAfterCompaction = await pollUntil(
      () => apiJson(baseUrl, '/api/active-session'),
      (active) => Boolean(active.sessionId && active.sessionId !== happyParent.id),
      { label: 'compacted child activation' }
    );
    const childId = activeAfterCompaction.sessionId;
    let parent = await apiJson(baseUrl, `/api/sessions/${encodeURIComponent(happyParent.id)}`);
    let child = await apiJson(baseUrl, `/api/sessions/${encodeURIComponent(childId)}`);

    assert.equal(parent.kind, 'normal');
    assert.equal(parent.compactedSessionId, childId);
    assert.equal(parent.messages.length, 8);
    assert.equal(child.kind, 'compacted');
    assert.equal(child.parentSessionId, happyParent.id);
    assert.equal(child.compaction.sourceMessageCount, 4);
    assert.match(child.compaction.text, /testing Local Chat App compaction end to end/i);
    assert.equal(child.compaction.version, 2);
    assert.deepEqual(child.messages, parent.messages.slice(4));
    const longContinuation = await apiJson(baseUrl, `/api/sessions/${childId}/export`);
    reportContext('long', {
      archive: await apiJson(baseUrl, `/api/sessions/${childId}/export?scope=archive`),
      artifact: longContinuation.text,
      continuation: longContinuation,
      requests: [submittedHandoffRequest],
      reserve: 3000
    });
    await providerPage.locator('[data-local-sidebar-dismiss-compaction]').click();
    await compactButton.click();
    await waitForCompactionPhase(providerPage, 'complete');
    assert.match(
      await providerPage.locator('[data-local-compaction-phase="complete"]').textContent(),
      /nothing was sent/i
    );
    assert.equal(
      await providerPage.evaluate(() => window.__localChatE2E.lastHandoffRequest()),
      submittedHandoffRequest
    );
    assert.equal(responseHasProtocolText(parent, PROTOCOL_MARKERS), false);
    assert.equal(responseHasProtocolText(child, PROTOCOL_MARKERS), false);

    const sourceDraft = 'A source draft to keep while continuing elsewhere.';
    await input.fill(sourceDraft);
    const expectedFresh = await apiJson(baseUrl, `/api/sessions/${childId}/export`);
    providerPage.once('dialog', (dialog) => dialog.accept());
    const freshPagePromise = context.waitForEvent('page');
    await providerPage.locator('[data-local-sidebar-fresh-chat]').click();
    const freshPage = await freshPagePromise;
    const freshFailures = monitorBrowserFailures(freshPage);
    await waitForFreshReview(freshPage, providerPage, freshFailures);
    const freshInput = freshPage.locator('#prompt-textarea');
    assert.equal(freshPage.url(), 'https://chatgpt.com/?temporary-chat=true');
    assert.equal(await freshInput.inputValue(), expectedFresh.text);
    assert.equal(await freshPage.evaluate(() => document.activeElement.id), 'prompt-textarea');
    assert.equal(await freshPage.locator('[data-message-author-role]').count(), 0);
    assert.equal(providerPage.url(), PROVIDER_URL);
    assert.equal(await input.inputValue(), sourceDraft);
    assert.equal(
      await providerPage.evaluate(() => window.__localChatE2E.lastHandoffRequest()),
      submittedHandoffRequest
    );
    assert.deepEqual((await apiJson(baseUrl, `/api/sessions/${childId}`)).messages, child.messages);
    await freshInput.fill(`${expectedFresh.text}\n\nContinue after compacting the conversation.`);
    await freshPage.locator('#send-button').click();

    child = await pollUntil(
      () => apiJson(baseUrl, `/api/sessions/${encodeURIComponent(childId)}`),
      (session) => session.messages.length >= 6,
      { timeoutMs: 20_000, label: 'post-compaction autosave' }
    );
    parent = await apiJson(baseUrl, `/api/sessions/${encodeURIComponent(happyParent.id)}`);
    assert.deepEqual(
      child.messages.slice(-2).map((message) => message.sender),
      ['me', 'bot']
    );
    assert.equal(child.messages.length, 6);
    assert.equal(child.messages.at(-2).text, 'Continue after compacting the conversation.');
    assert.equal(await freshPage.locator('[data-message-author-role="user"]').count(), 1);
    assert.equal(await freshPage.locator('[data-message-author-role="assistant"]').count(), 1);
    assert.equal(
      await freshPage.locator('[data-message-author-role="user"] [data-testid="message-content"]').textContent(),
      `${expectedFresh.text}\n\nContinue after compacting the conversation.`
    );
    assert.deepEqual(freshFailures, []);
    await freshPage.close();
    await input.fill('');
    assert.match(child.messages.at(-1).text, /Continuation response/);
    assert.equal(parent.messages.length, 10);
    assert.deepEqual(
      parent.messages.slice(-2).map((message) => message.text),
      child.messages.slice(-2).map((message) => message.text)
    );
    assert.equal(responseHasProtocolText(parent, PROTOCOL_MARKERS), false);
    assert.equal(responseHasProtocolText(child, PROTOCOL_MARKERS), false);

    await providerPage.bringToFront();
    preferencesDialog = await openPreferences();
    await preferencesDialog.getByLabel('Run action').selectOption('fresh-history');
    const historyFrameReady = providerPage.waitForEvent('framenavigated', {
      predicate: (frame) => frame.url().includes('/history-retrieval-dialog.html#'),
      timeout: 10_000
    });
    providerPage.once('dialog', (dialog) => dialog.accept());
    await preferencesDialog.getByRole('button', { name: 'Review & run' }).press('Enter');
    const historicalFreshFrame = await historyFrameReady.catch(async (error) => {
      const status = await providerPage
        .locator('.local-chat-fresh-status, [data-local-compaction-phase], #local-chat-save-toast')
        .allTextContents();
      throw new Error(`Historical review did not open. ${status.join(' ')}`, { cause: error });
    });
    const historicalArtifact = await reviewHistoricalCommand(historicalFreshFrame);
    const historicalFreshPageReady = context.waitForEvent('page', { timeout: 10_000 });
    await historicalFreshFrame.getByRole('button', { name: 'Continue', exact: true }).press('Enter');
    const historicalFreshPage = await historicalFreshPageReady.catch(async (error) => {
      const status = await providerPage.locator('.local-chat-fresh-status').allTextContents();
      throw new Error(`Historical fresh chat did not open. ${status.join(' ')}`, { cause: error });
    });
    const historicalFreshFailures = monitorBrowserFailures(historicalFreshPage);
    await waitForFreshReview(historicalFreshPage, providerPage, historicalFreshFailures);
    assert.equal(await historicalFreshPage.locator('#prompt-textarea').inputValue(), historicalArtifact);
    assert.equal(await historicalFreshPage.locator('[data-message-author-role]').count(), 0);
    assert.deepEqual(historicalFreshFailures, []);
    await historicalFreshPage.close();
    assert.equal(
      await providerPage.evaluate(() => window.__localChatE2E.lastHandoffRequest()),
      submittedHandoffRequest
    );

    const childExport = await apiJson(baseUrl, `/api/sessions/${encodeURIComponent(childId)}/export`);
    const parentExport = await apiJson(baseUrl, `/api/sessions/${encodeURIComponent(happyParent.id)}/export`);
    const archiveExport = await apiJson(baseUrl, `/api/sessions/${encodeURIComponent(childId)}/export?scope=archive`);
    assert.match(childExport.text, /Compacted context \(4 source messages\):/);
    assert.match(childExport.text, /testing Local Chat App compaction end to end/i);
    assert.match(
      childExport.text,
      /Retained history \(4 source messages covered by compacted context; \d+ retained\):/
    );
    assert.match(childExport.text, /Continue after compacting the conversation\./);
    assert.doesNotMatch(childExport.text, /Happy source message 1/);
    assert.equal(childExport.scope, 'continuation');
    assert.equal(childExport.context.compactionVersion, 2);
    assert.equal(childExport.context.coveredMessageCount, 4);
    assert.ok(childExport.context.estimatedTokens > 0);
    assert.equal(childExport.context.fitsBudget, true);
    assert.match(parentExport.text, /Happy source message 1/);
    assert.match(parentExport.text, /Continue after compacting the conversation\./);
    assert.equal(archiveExport.scope, 'archive');
    assert.equal(archiveExport.format, 'full-archive');
    assert.equal(archiveExport.session.id, happyParent.id);
    assert.match(archiveExport.text, /Happy source message 1/);
    assert.doesNotMatch(archiveExport.text, /Compacted context \(/);

    const localPage = await context.newPage();
    const localFailures = monitorBrowserFailures(localPage);
    localPage.setDefaultTimeout(15_000);
    await localPage.goto(baseUrl, { waitUntil: 'networkidle' });
    await localPage.getByRole('heading', { name: /Compaction E2E source \(compacted\)/ }).waitFor();
    const contextToggle = localPage.locator('[data-toggle-compacted-context]');
    assert.equal(await contextToggle.getAttribute('aria-expanded'), 'false');
    assert.match(await contextToggle.textContent(), /4 source messages covered/);
    assert.match(await contextToggle.textContent(), /\d+ retained messages?/);
    assert.equal(await localPage.locator('#compactedContextContent').isHidden(), true);
    await contextToggle.click();
    assert.equal(await contextToggle.getAttribute('aria-expanded'), 'true');
    await localPage
      .locator('#compactedContextContent')
      .getByText(/testing Local Chat App compaction end to end/i)
      .waitFor();
    const objectiveToggle = localPage.locator('[data-toggle-compacted-section="objective"]');
    assert.equal(await objectiveToggle.getAttribute('aria-expanded'), 'true');
    await objectiveToggle.click();
    assert.equal(await objectiveToggle.getAttribute('aria-expanded'), 'false');
    assert.match(await localPage.locator('#appStatus').textContent(), /Objective section collapsed\./);
    await objectiveToggle.click();
    assert.equal(await objectiveToggle.getAttribute('aria-expanded'), 'true');
    assert.match(await localPage.locator('#appStatus').textContent(), /Objective section expanded\./);
    assert.equal(await localPage.locator('.compacted-context .message-actions').count(), 0);
    assert.equal(await localPage.locator('#messageNavigator [data-message-nav-id]').count(), 3);
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseUrl });
    await localPage.locator('#copyChatBtn').click();
    await pollUntil(
      () => localPage.evaluate(() => navigator.clipboard.readText()),
      (copied) => copied === childExport.text,
      { label: 'compacted clipboard content' }
    );
    await localPage.getByRole('button', { name: 'Find historical evidence', exact: true }).click();
    const historicalCopyDialog = localPage.getByRole('dialog', { name: 'Find historical evidence' });
    assert.equal(await reviewHistoricalCommand(historicalCopyDialog), historicalArtifact);
    await historicalCopyDialog.getByRole('button', { name: 'Copy to clipboard' }).click();
    await pollUntil(
      () => localPage.evaluate(() => navigator.clipboard.readText()),
      (copied) => copied === historicalArtifact,
      { label: 'historical continuation clipboard parity' }
    );
    for (const sender of ['me', 'bot']) {
      await apiJson(baseUrl, `/api/sessions/${childId}/messages`, {
        method: 'POST',
        body: JSON.stringify({ sender, text: 'Newest retained exchange ' + 'Recent details. '.repeat(560) })
      });
    }
    await providerPage.bringToFront();
    await compactButton.click();
    await waitForCompactionPhase(providerPage, 'waiting-response');
    await waitForCompactionPhase(providerPage, 'complete');
    const second = await providerPage.evaluate(() => window.__localChatE2E.lastHandoffRequest());
    assert.match(second, /testing Local Chat App compaction end to end/);
    assert.match(second, /Happy source message 5/);
    assert.match(second, /Happy source message 6/);
    assert.doesNotMatch(second, /Happy source message [1-478]|Newest retained exchange|Continue after compacting/);
    child = await apiJson(baseUrl, `/api/sessions/${childId}`);
    parent = await apiJson(baseUrl, `/api/sessions/${happyParent.id}`);
    assert.equal(child.compaction.sourceMessageCount, 6);
    assert.deepEqual(child.messages, parent.messages.slice(6));

    await localPage.bringToFront();
    const historyButton = localPage.getByRole('button', { name: 'Memory history' });
    await historyButton.click();
    const historyDialog = localPage.getByRole('dialog', { name: 'Memory history' });
    await historyDialog.getByRole('button', { name: /Preview .*4 messages/ }).click();
    await historyDialog.getByRole('heading', { name: 'Memory preview' }).waitFor();
    assert.match(await historyDialog.locator('#checkpointPreviewText').textContent(), /testing Local Chat App/i);
    assert.ok(await historyDialog.getByRole('button', { name: 'Confirm restore' }).isEnabled());
    await localPage.keyboard.press('Escape');
    await historyDialog.waitFor({ state: 'hidden' });
    assert.ok(await historyButton.evaluate((button) => document.activeElement === button));
    assert.deepEqual(localFailures, [], `Local app browser failures:\n${localFailures.join('\n')}`);
    await localPage.close();

    await providerPage.bringToFront();
    let rebuildNotice;
    providerPage.once('dialog', async (dialog) => {
      rebuildNotice = dialog.message();
      await dialog.dismiss();
    });
    await providerPage.getByRole('button', { name: 'Rebuild from original archive' }).click();
    await waitForCompactionPhase(providerPage, 'cancelled');
    assert.match(rebuildNotice, /Rebuild from original archive.*messages 1–6.*ChatGPT.*1 request/i);
    assert.equal(await providerPage.evaluate(() => window.__localChatE2E.lastHandoffRequest()), second);
    assert.deepEqual(await apiJson(baseUrl, `/api/sessions/${childId}`), child);
    await providerPage.locator('[data-local-sidebar-dismiss-compaction]').click();

    // Escaped data forces two batches even with the production planner budget.
    for (const text of ['Batch one ' + '<'.repeat(45000), 'Batch two ' + '>'.repeat(45000), 'Keep this tail']) {
      await apiJson(baseUrl, `/api/sessions/${childId}/messages`, {
        method: 'POST',
        body: JSON.stringify({ sender: 'me', text })
      });
    }
    const beforeFailure = await apiJson(baseUrl, `/api/sessions/${childId}`);
    let notice;
    providerPage.once('dialog', async (dialog) => {
      notice = dialog.message();
      await dialog.accept();
    });
    preferencesDialog = await openPreferences();
    focusInput = preferencesDialog.getByLabel('One-run focus (optional)');
    await preferencesDialog.getByLabel('Preset', { exact: true }).selectOption('programming');
    await focusInput.fill('Keep exact file paths.\nΔ');
    await preferencesDialog.getByRole('button', { name: 'Review & run' }).focus();
    await providerPage.keyboard.press('Enter');
    await providerPage.locator('#local-chat-compaction-preferences-modal').waitFor({ state: 'detached' });
    await waitForCompactionPhase(providerPage, 'waiting-response');
    assert.match(notice, /7–14.*ChatGPT.*2 requests/);
    assert.match(notice, /Programming[\s\S]*Keep exact file paths/);
    await providerPage.evaluate(() => window.__localChatE2E.setMode('malformed'));
    await waitForCompactionPhase(providerPage, 'error');
    const failedRequest = await providerPage.evaluate(() => window.__localChatE2E.lastHandoffRequest());
    assert.match(failedRequest, /Batch two/);
    assert.match(failedRequest, /<<<LOCAL_CHAT_FOCUS_V2>>>[\s\S]*Keep exact file paths/);
    assert.doesNotMatch(failedRequest, /Batch one|Keep this tail/);
    assert.deepEqual(await apiJson(baseUrl, `/api/sessions/${childId}`), beforeFailure);
    await providerPage.locator('[data-local-sidebar-dismiss-compaction]').click();

    await apiJson(baseUrl, `/api/sessions/${encodeURIComponent(happyParent.id)}`, { method: 'DELETE' });
    let trash = await apiJson(baseUrl, '/api/trash');
    assert.equal(
      trash.some((session) => session.id === happyParent.id),
      true
    );
    assert.equal(
      trash.some((session) => session.id === childId),
      true
    );
    await apiJson(baseUrl, `/api/trash/${encodeURIComponent(happyParent.id)}/restore`, { method: 'POST' });
    parent = await apiJson(baseUrl, `/api/sessions/${encodeURIComponent(happyParent.id)}`);
    child = await apiJson(baseUrl, `/api/sessions/${encodeURIComponent(childId)}`);
    assert.equal(parent.compactedSessionId, childId);
    assert.equal(child.parentSessionId, happyParent.id);

    const malformedParent = await createSourceSession(baseUrl, 'Malformed compaction source', 'Malformed');
    await providerPage.evaluate(() => window.__localChatE2E.setMode('malformed'));
    await activateSourceSession(baseUrl, providerPage, malformedParent.id);
    await compactButton.click();
    await waitForCompactionPhase(providerPage, 'error');
    assert.match(await providerPage.locator('[data-local-compaction-phase="error"]').textContent(), /failed/i);
    await assertNoCompactedChild(baseUrl, malformedParent.id);
    await providerPage.locator('[data-local-sidebar-dismiss-compaction]').click();

    const plainParent = await createSourceSession(baseUrl, 'Plain handoff source', 'Plain');
    await providerPage.evaluate(() => window.__localChatE2E.setMode('plain'));
    await activateSourceSession(baseUrl, providerPage, plainParent.id);
    await compactButton.click();
    await waitForCompactionPhase(providerPage, 'error');
    await assertNoCompactedChild(baseUrl, plainParent.id);
    await providerPage.locator('[data-local-sidebar-dismiss-compaction]').click();

    const cancelledParent = await createSourceSession(baseUrl, 'Cancelled compaction source', 'Cancelled');
    await providerPage.evaluate(() => window.__localChatE2E.setMode('hold'));
    await activateSourceSession(baseUrl, providerPage, cancelledParent.id);
    await compactButton.click();
    await waitForCompactionPhase(providerPage, 'waiting-response');
    await providerPage.locator('[data-local-sidebar-cancel-compaction]').click();
    await waitForCompactionPhase(providerPage, 'cancelled');
    assert.match(
      await providerPage.locator('[data-local-compaction-phase="cancelled"]').textContent(),
      /No compacted session was created/i
    );
    await assertNoCompactedChild(baseUrl, cancelledParent.id);

    await exerciseLoadPast(context, baseUrl, cancelledParent.id, parent, childId);

    const beforeRetry = await apiJson(baseUrl, `/api/sessions/${cancelledParent.id}`);
    await providerPage.reload();
    await activateSourceSession(baseUrl, providerPage, cancelledParent.id);
    await compactButton.click();
    await waitForCompactionPhase(providerPage, 'complete');
    const retried = await apiJson(baseUrl, `/api/sessions/${cancelledParent.id}`);
    assert.deepEqual(retried.messages, beforeRetry.messages);
    assert.ok(retried.compactedSessionId);
    assert.equal(await providerPage.evaluate(() => window.__localChatE2E.handoffRequests().length), 1);

    const freshParent = await createSourceSession(baseUrl, 'Fresh compaction source', 'Fresh');
    const pinnedNote = 'Synthetic pinned note for the next chat.';
    await apiJson(baseUrl, `/api/sessions/${freshParent.id}/pinned-memory`, {
      method: 'POST',
      body: JSON.stringify({ action: 'create', text: pinnedNote, revision: 0 })
    });
    await activateSourceSession(baseUrl, providerPage, freshParent.id);
    await providerPage.evaluate(() => window.__localChatE2E.setMode('valid'));
    const newContinuationPage = context.waitForEvent('page');
    await providerPage.locator('[data-local-sidebar-fresh-chat]').click();
    await providerPage.locator('[data-local-chat-pin-preview]').waitFor({ state: 'attached' });
    assert.doesNotMatch(await providerPage.locator('body').textContent(), /Synthetic pinned note/);
    await providerPage.keyboard.press('Tab');
    await providerPage.keyboard.press('Enter');
    const committedFreshPage = await newContinuationPage;
    const committedFreshFailures = monitorBrowserFailures(committedFreshPage);
    await waitForFreshReview(committedFreshPage, providerPage, committedFreshFailures);
    const committedParent = await apiJson(baseUrl, `/api/sessions/${freshParent.id}`);
    assert.equal(committedParent.messages.length, 8);
    assert.ok(committedParent.compactedSessionId);
    assert.equal((await apiJson(baseUrl, '/api/active-session')).sessionId, committedParent.compactedSessionId);
    const committedExport = await apiJson(baseUrl, `/api/sessions/${committedParent.compactedSessionId}/export`);
    assert.equal(await committedFreshPage.locator('#prompt-textarea').inputValue(), committedExport.text);
    assert.ok(committedExport.text.includes(pinnedNote));
    assert.ok(!(await providerPage.evaluate(() => window.__localChatE2E.lastHandoffRequest())).includes(pinnedNote));
    assert.equal(await committedFreshPage.locator('[data-message-author-role]').count(), 0);
    assert.equal(providerPage.url(), PROVIDER_URL);
    assert.deepEqual(committedFreshFailures, []);
    await committedFreshPage.close();

    assert.deepEqual(providerFailures, [], `Provider browser failures:\n${providerFailures.join('\n')}`);
  });
});

test('automatic Compact uses a saved threshold crossing in the unpacked extension', { timeout: 55000 }, async () => {
  await withCompactionFixture(({ context, serviceWorker, baseUrl }) =>
    exerciseAutomaticCompact(context, serviceWorker, baseUrl)
  );
});

test(
  'typing during the unpacked extension countdown preserves the draft and sends nothing',
  { timeout: 45000 },
  async () => {
    await withCompactionFixture(({ context, serviceWorker, baseUrl }) =>
      exerciseAutomaticCompact(context, serviceWorker, baseUrl, { cancel: true })
    );
  }
);

test(
  'a 70 percent crossing with inadequate remaining context pauses before any provider request',
  { timeout: 45000 },
  async () => {
    await withCompactionFixture(({ context, serviceWorker, baseUrl }) =>
      exerciseAutomaticCompact(context, serviceWorker, baseUrl, { late: true })
    );
  }
);

function readPromptBlock(prompt, name) {
  const match = prompt.match(
    new RegExp(`^<<<LOCAL_CHAT_${name}_V2>>>\\n([^\\n]+)\\n<<<END_LOCAL_CHAT_${name}_V2>>>$`, 'm')
  );
  assert.ok(match, `Missing ${name} in submitted request`);
  return JSON.parse(match[1]);
}

function assertSubmittedBatches(requests, { messages, firstMemory, replies, budget, reserve, focus = '' }) {
  assert.ok(requests.length > 0);
  const requestIds = requests.map((request) => request.match(/"requestId":"([^"]+)"/)[1]);
  assert.equal(new Set(requestIds).size, requests.length);
  const batches = requests.map((request, index) => {
    const body = readPromptBlock(request, 'MESSAGE_BATCH');
    const prior = readPromptBlock(request, 'PREVIOUS_MEMORY');
    assert.deepEqual(prior, index === 0 ? firstMemory : replies.get(requestIds[index - 1]));
    if (focus) assert.equal(readPromptBlock(request, 'FOCUS').focus, focus);
    else assert.doesNotMatch(request, /<<<LOCAL_CHAT_FOCUS_V2>>>/);
    assert.match(request, new RegExp(`Summary target: up to ${reserve} tokens`));
    assert.ok(planner.estimateTokens(request) + reserve <= budget);
    assert.equal(body[0].role, 'user');
    assert.equal(body.at(-1).role, 'assistant');
    return body;
  });
  assert.deepEqual(batches.flat(), promptV2.normalizePromptMessages(messages));
}

function reportContext(label, { archive, artifact, continuation, requests, reserve }) {
  const before = planner.estimateTokens(archive.text);
  const after = planner.estimateTokens(artifact);
  console.log(
    JSON.stringify({
      fixture: label,
      archiveEstimatedTokens: before,
      continuationEstimatedTokens: after,
      estimatedReductionPercent: Number(((1 - after / before) * 100).toFixed(1)),
      providerRequests: requests.length,
      requests: requests.map((text) => ({
        bytes: Buffer.byteLength(text),
        inputEstimatedTokens: planner.estimateTokens(text),
        reservedOutputTokens: reserve
      })),
      retainedMessages: continuation.context.retainedMessageCount,
      pinEstimatedTokens: continuation.context.pinnedContextEstimatedTokens ?? 0,
      evidenceEstimatedTokens: after - continuation.context.estimatedTokens
    })
  );
}

test(
  'a legacy archive rolls forward through bounded provider batches and an approved pinned continuation',
  { timeout: 100000 },
  async () => {
    await withCompactionFixture(async ({ context, serviceWorker, baseUrl, dataDir }) => {
      const send = (url, body, method = 'POST') => apiJson(baseUrl, url, { method, body: JSON.stringify(body) });
      const parent = await send('/api/sessions', { title: 'Spec 13 synthetic archive', aiName: 'ChatGPT' });
      const parentPath = `/api/sessions/${parent.id}`;
      const messages = [];
      const append = async (sender, text) => {
        messages.push(await send(parentPath + '/messages', { sender, text, providerKey: 'chatgpt' }));
      };
      const appendExchange = async (number) => {
        await append('me', `Exchange ${number} question. ` + 'Synthetic detail. '.repeat(250));
        await append('bot', `Exchange ${number} reply. ` + 'Synthetic evidence. '.repeat(280));
      };
      const obsolete = 'Fixture decision: use HTTP polling.';
      const corrected = 'Fixture decision: use server-sent events.';
      const duplicate = 'Two distinct source messages can have the same text. 🧪\n\n```txt\nΔ résumé\n```';
      const note = 'Standalone pin. Keep the source fixture open. 🧪';
      const unresolved = 'Unresolved: what should reconnect do after a partial event?\n\n```text\nΔ\n```';
      await append('me', `${obsolete}\nExact verification command:\n\n    ${HISTORICAL_COMMAND}`);
      await append('bot', duplicate);
      await append('me', duplicate);
      await append('bot', corrected);
      for (let index = 3; index <= 12; index++) await appendExchange(index);

      const legacy = await send(
        parentPath + '/compaction',
        {
          requestId: 'compact:req:spec13-v1',
          compactedMessage: 'Legacy fixture memory.',
          providerKey: 'chatgpt'
        },
        'PUT'
      );
      const childPath = `/api/sessions/${legacy.id}`;
      const pins = await send(parentPath + '/pinned-memory', { action: 'link', messageId: messages[1].id });
      await send(childPath + '/pinned-memory', { action: 'create', text: note, revision: pins.revision });
      const file = (id) =>
        path.join(
          dataDir,
          fs.readdirSync(dataDir, { recursive: true }).find((entry) => path.basename(entry) === id + '.json')
        );
      const files = [file(parent.id), file(legacy.id)];
      const originalFiles = files.map((entry) => fs.readFileSync(entry));
      assert.deepEqual((await apiJson(baseUrl, parentPath)).messages, messages);
      assert.match((await apiJson(baseUrl, childPath + '/export')).text, /Legacy fixture memory/);
      assert.deepEqual(
        files.map((entry) => fs.readFileSync(entry)),
        originalFiles
      );
      assert.notEqual(messages[1].id, messages[2].id);
      assert.equal(messages[1].text, messages[2].text);
      await send('/api/active-session', { sessionId: parent.id }, 'PUT');

      const windowTokens = 16000;
      const budget = windowTokens * 0.85;
      await serviceWorker.evaluate(
        (window) =>
          chrome.storage.local.set({
            localChatContextSettings: {
              version: 1,
              thresholds: { suggestPercent: 70, warnPercent: 85, reservePercent: 15 },
              providers: { chatgpt: { window, models: {}, activeModel: '' } }
            }
          }),
        windowTokens
      );
      const page = await context.newPage();
      const failures = monitorBrowserFailures(page);
      page.setDefaultTimeout(15000);
      await page.goto(PROVIDER_URL);
      await page.locator(`[data-local-sidebar-session-id="${parent.id}"] .local-chat-sidebar-chat.active`).waitFor();
      const requests = () => page.evaluate(() => window.__localChatE2E.handoffRequests());
      const replies = async () => {
        const completed = await page
          .locator('[data-local-chat-compaction-turn="response"] .markdown')
          .allTextContents();
        return new Map(
          completed
            .filter((response) => response.startsWith(promptV2.RESPONSE_START_V2 + '\n'))
            .map((response) => {
              const { requestId, memory } = JSON.parse(response.split('\n')[1]);
              return [requestId, memory];
            })
        );
      };

      const waitForRequests = (count) =>
        pollUntil(requests, (value) => value.length >= count, { label: 'fixture provider request' });
      const settings = async () => {
        const frame = page.waitForEvent('framenavigated', {
          predicate: (value) => value.url().includes('/compaction-preferences-dialog.html#')
        });
        await page.getByRole('button', { name: 'Compaction settings' }).click();
        return (await frame).getByRole('dialog', { name: 'Compaction settings' });
      };
      const assertPair = async () => {
        const archive = await apiJson(baseUrl, parentPath);
        const child = await apiJson(baseUrl, childPath);
        assert.equal(archive.compactedSessionId, child.id);
        assert.equal(child.parentSessionId, archive.id);
        assert.deepEqual(archive.messages, messages);
        assert.equal(new Set(archive.messages.map(({ id }) => id)).size, messages.length);
        const covered = child.compaction.sourceMessageCount;
        assert.equal(child.compaction.throughMessageId, messages[covered - 1].id);
        assert.deepEqual(child.messages, messages.slice(covered));
        assert.equal(responseHasProtocolText(archive, PROTOCOL_MARKERS), false);
        return child;
      };

      const focus = 'Keep corrected decisions and unresolved next actions. Δ';
      const preferences = await settings();
      await preferences.getByLabel('Preset', { exact: true }).selectOption('programming');
      await preferences.getByLabel('One-run focus (optional)').fill(focus);
      await page.evaluate(() => window.__localChatE2E.setMode('hold'));
      page.once('dialog', (dialog) => dialog.accept());
      await preferences.getByRole('button', { name: 'Review & run' }).press('Enter');
      await waitForRequests(1);
      const originalCount = messages.length;
      await appendExchange(13);
      assert.equal((await apiJson(baseUrl, childPath + '/export')).context.compactionVersion, 1);
      await page.evaluate(() => window.__localChatE2E.releaseHandoff());
      await waitForCompactionPhase(page, 'complete');
      const first = await assertPair();
      assert.equal(first.compaction.version, 2);
      assert.ok(first.compaction.sourceMessageCount <= originalCount - 2);
      assert.deepEqual(first.compaction.memory.decisions, [corrected]);
      const initialRequests = await requests();
      assert.ok(initialRequests.length > 1);
      assertSubmittedBatches(initialRequests, {
        messages: messages.slice(0, first.compaction.sourceMessageCount),
        firstMemory: null,
        replies: await replies(),
        budget,
        reserve: 3000,
        focus
      });

      for (let index = 14; index <= 16; index++) await appendExchange(index);
      await append('me', unresolved);
      await page.locator('[data-local-sidebar-dismiss-compaction]').click();
      page.once('dialog', (dialog) => dialog.accept());
      await page.locator('[data-local-sidebar-compact]').click();
      await waitForRequests(initialRequests.length + 1);
      await waitForCompactionPhase(page, 'complete');
      const second = await assertPair();
      const secondRequests = (await requests()).slice(initialRequests.length);
      assertSubmittedBatches(secondRequests, {
        messages: messages.slice(first.compaction.sourceMessageCount, second.compaction.sourceMessageCount),
        firstMemory: first.compaction.memory,
        replies: await replies(),
        budget,
        reserve: 3000
      });
      assert.ok(second.compaction.sourceMessageCount > first.compaction.sourceMessageCount);
      assert.equal(second.messages.at(-1).text, unresolved);
      assert.deepEqual(second.compaction.memory.decisions, [corrected]);

      const source = page.locator('#prompt-textarea');
      const draft = 'Source draft stays in the original provider chat.';
      await source.fill(draft);
      const transfer = await settings();
      await transfer.getByLabel('Run action').selectOption('fresh-history');
      const historyFrame = page.waitForEvent('framenavigated', {
        predicate: (frame) => frame.url().includes('/history-retrieval-dialog.html#')
      });
      page.once('dialog', (dialog) => dialog.accept());
      await transfer.getByRole('button', { name: 'Review & run' }).press('Enter');
      const history = await historyFrame;
      const artifact = await reviewHistoricalCommand(history);
      const sections = ['Pinned context:', 'Compacted context (', 'Quoted historical evidence', 'Retained history ('];
      let afterSection = -1;
      for (const section of sections) {
        const index = artifact.indexOf(section);
        assert.ok(index > afterSection, `Incorrect position of ${section}`);
        afterSection = index;
      }
      const memory = artifact.slice(artifact.indexOf(sections[1]), artifact.indexOf(sections[2]));
      assert.ok(memory.includes(corrected));
      assert.ok(!memory.includes(obsolete));
      assert.ok(artifact.includes(unresolved));
      assert.equal(artifact.split(note).length - 1, 1);
      assert.equal(artifact.split(duplicate).length - 1, 1);
      assert.doesNotMatch(artifact, /Keep corrected decisions/);
      const continuation = await apiJson(baseUrl, childPath + '/export');
      assert.ok(!continuation.text.includes(HISTORICAL_COMMAND));
      assert.ok(planner.estimateTokens(artifact) <= budget);
      reportContext('multi-batch', {
        archive: await apiJson(baseUrl, childPath + '/export?scope=archive'),
        artifact,
        continuation,
        requests: [...initialRequests, ...secondRequests],
        reserve: 3000
      });

      const [fresh] = await Promise.all([
        context.waitForEvent('page', { timeout: 10_000 }).catch(async (error) => {
          const status = await page.locator('.local-chat-fresh-status, #local-chat-save-toast').allTextContents();
          throw new Error(`Historical continuation did not open. ${status.join(' ')}`, { cause: error });
        }),
        history.getByRole('button', { name: 'Continue', exact: true }).click()
      ]);
      const freshFailures = monitorBrowserFailures(fresh);
      await waitForFreshReview(fresh, page, freshFailures, 30_000);
      const composer = fresh.locator('#prompt-textarea');
      assert.equal(await composer.inputValue(), artifact);
      assert.equal(await fresh.locator('[data-message-author-role]').count(), 0);
      assert.equal(page.url(), PROVIDER_URL);
      assert.equal(await source.inputValue(), draft);
      const beforeSend = messages.length;
      const instruction = 'Propose a reconnect test for the partial event.';
      await composer.fill(`${artifact}\n\n${instruction}`);
      await fresh.locator('#send-button').click();
      const saved = await pollUntil(
        () => apiJson(baseUrl, parentPath),
        (archive) => archive.messages.length >= beforeSend + 2,
        { label: 'approved continuation autosave' }
      );
      assert.deepEqual(saved.messages.slice(0, beforeSend), messages);
      assert.deepEqual(
        saved.messages.slice(beforeSend).map(({ sender, text }) => [sender, text]),
        [
          ['me', instruction],
          ['bot', `Continuation response for: ${instruction}`]
        ]
      );
      messages.push(...saved.messages.slice(beforeSend));
      await assertPair();
      assert.deepEqual(await requests(), [...initialRequests, ...secondRequests]);
      assert.deepEqual(freshFailures, []);
      await fresh.close();

      const nextLoad = await context.newPage();
      await nextLoad.goto('https://chatgpt.com/?temporary-chat=true');
      await nextLoad.getByRole('button', { name: 'Load past conversations' }).click();
      const loadDialog = nextLoad.locator('#local-chat-load-past-modal');
      const historyOption = loadDialog.getByLabel('Find historical evidence before loading');
      assert.equal(await historyOption.isChecked(), false);
      await loadDialog.locator(`[data-local-chat-session-id="${legacy.id}"]`).click();
      await nextLoad.locator('[data-local-chat-pin-preview]').waitFor({ state: 'attached' });
      await nextLoad.keyboard.press('Tab');
      await nextLoad.keyboard.press('Enter');
      await loadDialog.waitFor({ state: 'detached' });
      const nextText = await nextLoad.locator('#prompt-textarea').inputValue();
      assert.equal(nextText, (await apiJson(baseUrl, childPath + '/export')).text);
      assert.ok(!nextText.includes(HISTORICAL_COMMAND));
      assert.ok(!nextText.includes(focus));
      assert.equal(await nextLoad.locator('[data-message-author-role]').count(), 0);
      await nextLoad.close();
      await page.bringToFront();

      // Mutate a planned prefix only after the provider has received it, while the reply is held.
      await source.fill('');
      await page.locator('[data-local-sidebar-dismiss-compaction]').click();
      await page.evaluate(() => window.__localChatE2E.setMode('hold'));
      page.once('dialog', (dialog) => dialog.accept());
      await page.getByRole('button', { name: 'Rebuild from original archive' }).click();
      await waitForRequests(initialRequests.length + secondRequests.length + 1);
      const firstMessage = messages[0];
      messages[0] = await send(
        parentPath + '/messages/' + firstMessage.id,
        { text: `Edited source.\n${HISTORICAL_COMMAND}` },
        'PATCH'
      );
      const invalidated = await apiJson(baseUrl, childPath);
      assert.ok(invalidated.compaction.invalidatedAt);
      const replanNotice = page.waitForEvent('dialog');
      page.once('dialog', (dialog) => dialog.dismiss());
      await page.evaluate(() => window.__localChatE2E.releaseHandoff());
      assert.match((await replanNotice).message(), /The archive changed. A new plan is ready/);
      await waitForCompactionPhase(page, 'cancelled');
      assert.equal((await requests()).length, initialRequests.length + secondRequests.length + 1);
      assert.deepEqual(await apiJson(baseUrl, childPath), invalidated);
      assert.deepEqual((await apiJson(baseUrl, parentPath)).messages, messages);
      assert.deepEqual(failures, []);
    });
  }
);

test('short archives preserve both messages without a provider compaction request', { timeout: 20000 }, async () => {
  await withCompactionFixture(async ({ context, baseUrl }) => {
    const post = (url, body, method = 'POST') => apiJson(baseUrl, url, { method, body: JSON.stringify(body) });
    const parent = await post('/api/sessions', { title: 'Short synthetic archive', aiName: 'ChatGPT' });
    const endpoint = '/api/sessions/' + parent.id;
    const question = await post(endpoint + '/messages', { sender: 'me', text: 'Should reconnect use the event ID?' });
    const reply = await post(endpoint + '/messages', {
      sender: 'bot',
      text: 'Yes. Persist the last complete event ID.'
    });
    await post('/api/active-session', { sessionId: parent.id }, 'PUT');
    const provider = await context.newPage();
    await provider.goto(PROVIDER_URL);
    await provider.locator('[data-local-sidebar-compact]').click();
    await waitForCompactionPhase(provider, 'complete');
    assert.match(await provider.locator('[data-local-compaction-phase]').textContent(), /nothing was sent/i);
    await assertNoCompactedChild(baseUrl, parent.id);
    assert.deepEqual((await apiJson(baseUrl, endpoint)).messages, [question, reply]);
    const sent = await provider.evaluate(() => window.__localChatE2E.handoffRequests());
    assert.deepEqual(sent, []);
    const continuation = await apiJson(baseUrl, endpoint + '/export');
    reportContext('short', {
      archive: await apiJson(baseUrl, endpoint + '/export?scope=archive'),
      artifact: continuation.text,
      continuation,
      requests: sent,
      reserve: 0
    });
  });
});

test('the unpacked extension preserves a repeated prompt and reply across compaction', { timeout: 45000 }, async () => {
  await withCompactionFixture(async ({ context, baseUrl }) => {
    const post = (url, body, method = 'POST') => apiJson(baseUrl, url, { method, body: JSON.stringify(body) });
    const parent = await post('/api/sessions', { title: 'Repeated autosave fixture', aiName: 'ChatGPT' });
    const endpoint = '/api/sessions/' + parent.id;
    await post('/api/active-session', { sessionId: parent.id }, 'PUT');

    const page = await context.newPage();
    await page.goto(PROVIDER_URL);
    const failures = monitorBrowserFailures(page);
    await page.locator(`[data-local-sidebar-session-id="${parent.id}"] .local-chat-sidebar-chat.active`).waitFor();
    const send = async (count) => {
      await page.locator('#prompt-textarea').fill('Continue');
      await page.locator('#send-button').click();
      return pollUntil(
        () => apiJson(baseUrl, endpoint),
        ({ messages }) => messages.length >= count,
        { label: 'repeated prompt and reply autosave', timeoutMs: 12000 }
      );
    };
    const first = (await send(2)).messages;
    for (const sender of ['me', 'bot']) {
      await post(endpoint + '/messages', { sender, text: 'Intervening archive context. '.repeat(650) });
    }
    const before = (await apiJson(baseUrl, endpoint)).messages;
    await page.locator('[data-local-sidebar-compact]').click();
    await waitForCompactionPhase(page, 'complete');
    const { compactedSessionId } = await apiJson(baseUrl, endpoint);
    const childPath = '/api/sessions/' + compactedSessionId;
    const compacted = await apiJson(baseUrl, childPath);
    const covered = compacted.compaction.snapshot.coveredMessageCount;
    assert.equal(covered, 2);
    await activateSourceSession(baseUrl, page, parent.id);
    const { messages } = await send(before.length + 2);
    assert.deepEqual(messages.slice(0, before.length), before);
    const repeated = messages.slice(before.length);
    assert.deepEqual(
      repeated.map(({ text }) => text),
      first.map(({ text }) => text)
    );
    assert.equal(new Set([...first, ...repeated].map(({ id }) => id)).size, 4);
    assert.deepEqual((await apiJson(baseUrl, childPath)).messages, messages.slice(covered));
    assert.deepEqual(failures, []);
  });
});
