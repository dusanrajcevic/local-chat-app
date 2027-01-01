import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { chromium } from '@playwright/test';

import { collectAccessibilityIssues } from './accessibility-support.mjs';
import { launchChromium, monitorBrowserFailures } from './playwright-support.mjs';

const OPTIONAL_SMOKE_TEST = process.argv.includes('--optional');

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : null;
      server.close(() => {
        if (!port) reject(new Error('Could not allocate a local test port.'));
        else resolve(port);
      });
    });
  });
}

async function waitForHealth(baseUrl, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;

  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/api/health`);
      if (response.ok) return;
      lastError = new Error(`Health check returned ${response.status}`);
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  throw lastError || new Error('Timed out waiting for local server health check.');
}

async function waitForOpacity(locator, expected = '1', pseudo = null) {
  await locator.evaluate(
    (element, options) =>
      new Promise((resolve, reject) => {
        const startedAt = performance.now();

        function check() {
          const actual = getComputedStyle(element, options.pseudo).opacity;

          if (actual === options.expected) {
            resolve();
            return;
          }

          if (performance.now() - startedAt >= 1_000) {
            reject(new Error(`Timed out waiting for opacity ${options.expected}; last value was ${actual}.`));
            return;
          }

          requestAnimationFrame(check);
        }

        check();
      }),
    { expected, pseudo }
  );
}

async function waitForActiveElement(page, expectedId) {
  await page.waitForFunction((id) => document.activeElement?.id === id, expectedId);
  assert.equal(await page.evaluate(() => document.activeElement?.id), expectedId);
}

test('web UI smoke flow works against a live local server', { timeout: 60_000 }, async (t) => {
  const browser = await launchChromium({
    chromium,
    t,
    optional: OPTIONAL_SMOKE_TEST,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
  });
  if (!browser) return;

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-chat-playwright-'));
  const serverProcess = spawn(process.execPath, ['server.js'], {
    cwd: path.resolve(import.meta.dirname, '..'),
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      LOCAL_CHAT_DATA_DIR: dataDir
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  const stderr = [];
  serverProcess.stderr.on('data', (chunk) => stderr.push(String(chunk)));

  try {
    await waitForHealth(baseUrl);

    const page = await browser.newPage();
    const browserFailures = monitorBrowserFailures(page);
    page.setDefaultTimeout(10_000);
    page.on('dialog', (dialog) => dialog.accept());

    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await page.getByRole('heading', { name: 'Start a new local chat' }).waitFor();
    assert.deepEqual(await collectAccessibilityIssues(page), [], 'Initial UI accessibility audit failed.');

    await page.locator('#newFolderBtn').click();
    await page.locator('#appPromptInput').waitFor();
    await waitForActiveElement(page, 'appPromptInput');
    assert.equal(await page.locator('#appShell').getAttribute('inert'), '');
    await page.keyboard.press('Shift+Tab');
    await waitForActiveElement(page, 'saveAppPromptBtn');
    await page.keyboard.press('Tab');
    await waitForActiveElement(page, 'appPromptInput');
    await page.locator('#appPromptInput').fill('Smoke Folder');
    await page.locator('#saveAppPromptBtn').click();
    await page.locator('#folderList').getByText('Smoke Folder').waitFor();
    await waitForActiveElement(page, 'newFolderBtn');
    assert.equal(await page.locator('#appShell').getAttribute('inert'), null);

    await page.locator('#folderList').getByText('Smoke Folder').click();
    await page.locator('#newChatBtn').click();
    await page.locator('#appPromptInput').fill('Smoke Session');
    await page.locator('#saveAppPromptBtn').click();
    await page.getByRole('heading', { name: 'Smoke Session' }).waitFor();
    assert.equal(await page.locator('[data-open-session][aria-current="true"]').count(), 1);
    assert.equal(await page.locator('[data-folder="all"][aria-current="true"]').count(), 0);
    assert.equal(await page.getByLabel('Message', { exact: true }).count(), 1);
    assert.equal(await page.getByLabel('Pin current session to folder', { exact: true }).count(), 1);

    const sidebarItemLayout = await page
      .locator('#sessionList .item')
      .first()
      .evaluate((item) => {
        const main = item.querySelector('.item-main');
        const meta = item.querySelector('.item-meta');
        const actions = item.querySelector('.item-actions');
        if (!main || !meta || !actions) throw new Error('Session row layout elements are missing.');

        const mainRect = main.getBoundingClientRect();
        const metaRect = meta.getBoundingClientRect();
        const actionsRect = actions.getBoundingClientRect();
        return {
          mainRight: mainRect.right,
          metaRight: metaRect.right,
          actionsLeft: actionsRect.left
        };
      });
    assert.ok(
      sidebarItemLayout.mainRight <= sidebarItemLayout.actionsLeft,
      `Session content overlaps actions: ${JSON.stringify(sidebarItemLayout)}`
    );
    assert.ok(
      sidebarItemLayout.metaRight <= sidebarItemLayout.actionsLeft,
      `Session metadata overlaps actions: ${JSON.stringify(sidebarItemLayout)}`
    );

    await page.locator('#messageInput').fill('Hello from Playwright smoke');
    await page.locator('#sendBtn').click();
    await page.locator('.message-text').getByText('Hello from Playwright smoke').waitFor();

    const renderedMessage = page.locator('[data-chat-message-id]').last();
    const topMessageActions = renderedMessage.locator('.message-top .message-actions');
    const footerMessageActions = renderedMessage.locator('.message-footer-actions');
    assert.match(await topMessageActions.textContent(), /Copy Markdown/);
    assert.match(await topMessageActions.textContent(), /Edit/);
    assert.match(await topMessageActions.textContent(), /Delete/);
    assert.equal(await footerMessageActions.locator('.message-action-icon').count(), 3);
    assert.deepEqual(
      await footerMessageActions.locator('.message-action-icon').evaluateAll((buttons) =>
        buttons.map((button) => ({
          label: button.getAttribute('aria-label'),
          tooltip: button.dataset.tooltip
        }))
      ),
      [
        { label: 'Copy markdown', tooltip: 'Copy markdown' },
        { label: 'Edit', tooltip: 'Edit' },
        { label: 'Delete', tooltip: 'Delete' }
      ]
    );
    await renderedMessage.hover();
    const footerCopyButton = footerMessageActions.locator('[data-copy-message]');
    await footerMessageActions.hover();
    await waitForOpacity(footerMessageActions);
    assert.equal(await footerMessageActions.evaluate((element) => getComputedStyle(element).opacity), '1');
    await footerCopyButton.hover();
    await waitForOpacity(footerCopyButton, '1', '::after');

    const copyTooltip = await footerCopyButton.evaluate((button) => ({
      content: getComputedStyle(button, '::after').content,
      opacity: getComputedStyle(button, '::after').opacity
    }));
    assert.equal(copyTooltip.content.replaceAll('"', ''), 'Copy markdown');
    assert.equal(copyTooltip.opacity, '1');

    const messageNavigator = page.locator('#messageNavigator');
    assert.equal(await messageNavigator.isHidden(), false);
    assert.equal(await messageNavigator.locator('[data-message-nav-id]').count(), 1);
    assert.equal(await messageNavigator.locator('.message-nav-line').count(), 1);
    const collapsedMarker = await messageNavigator.locator('.message-nav-line').evaluate((line) => {
      const style = getComputedStyle(line);
      return {
        width: Number.parseFloat(style.width),
        height: Number.parseFloat(style.height),
        opacity: style.opacity
      };
    });
    assert.equal(collapsedMarker.width, 17);
    assert.equal(collapsedMarker.height, 1.5);
    assert.equal(collapsedMarker.opacity, '1');
    assert.equal(await messageNavigator.locator('.message-nav-preview').textContent(), 'Hello from Playwright smoke');
    await messageNavigator.hover();
    await page.waitForTimeout(200);
    const expandedNavigatorWidth = await messageNavigator.evaluate((element) => element.getBoundingClientRect().width);
    assert.ok(expandedNavigatorWidth > 200, `Message navigator did not expand: ${expandedNavigatorWidth}px`);
    const expandedMarkerDisplay = await messageNavigator
      .locator('.message-nav-line')
      .evaluate((line) => getComputedStyle(line).display);
    assert.equal(expandedMarkerDisplay, 'none');
    const expandedPreview = await messageNavigator.locator('.message-nav-preview').evaluate((preview) => {
      const style = getComputedStyle(preview);
      const item = preview.closest('.message-nav-item');
      return {
        display: style.display,
        previewLeft: preview.getBoundingClientRect().left,
        itemLeft: item.getBoundingClientRect().left + Number.parseFloat(getComputedStyle(item).paddingLeft)
      };
    });
    assert.equal(expandedPreview.display, 'block');
    assert.ok(
      Math.abs(expandedPreview.previewLeft - expandedPreview.itemLeft) < 1,
      `Message preview kept a blank left column: ${JSON.stringify(expandedPreview)}`
    );

    const pinMessage = topMessageActions.getByRole('button', { name: 'Pin / unpin' });
    await pinMessage.focus();
    await page.keyboard.press('Enter');
    await page.getByRole('status').filter({ hasText: 'Message pinned.' }).waitFor();
    assert.equal(await pinMessage.evaluate((button) => document.activeElement === button), true);
    const previousViewport = page.viewportSize();
    await page.setViewportSize({ width: 360, height: 640 });
    await page.locator('#pinnedMemoryBtn').focus();
    await page.keyboard.press('Enter');
    const pins = page.getByRole('dialog', { name: 'Pinned memory' });
    await pins.getByText('Linked message · Me').waitFor();
    const bounds = await pins.boundingBox();
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 360);
    await pins.getByLabel('New note').fill('<script>synthetic note</script>');
    await pins.getByRole('button', { name: 'Add note' }).click();
    await pins.getByText('User note', { exact: true }).click();
    await pins.locator('pre').getByText('<script>synthetic note</script>', { exact: true }).waitFor();
    assert.equal(await pins.locator('script').count(), 0);
    await pins.getByRole('button', { name: 'Move up pin 2' }).click();
    await pins.getByRole('button', { name: 'Edit pin 1' }).waitFor();
    await page.keyboard.press('Escape');
    await waitForActiveElement(page, 'pinnedMemoryBtn');
    await page.setViewportSize(previousViewport);

    await page.locator('#searchChatsBtn').click();
    await page.locator('#chatSearchInput').waitFor();
    await waitForActiveElement(page, 'chatSearchInput');
    assert.equal(await page.locator('#chatSearchHeading').textContent(), 'Recent chats');
    await page.locator('[data-search-session-id]').filter({ hasText: 'Smoke Session' }).waitFor();
    await page.locator('#chatSearchInput').fill('Playwright smoke');
    const searchResult = page.locator('[data-search-session-id]').filter({ hasText: 'Smoke Session' });
    await searchResult.waitFor();
    assert.match(await searchResult.locator('.chat-search-result-preview').textContent(), /Playwright smoke/i);
    assert.equal((await searchResult.locator('.chat-search-match').textContent()).toLowerCase(), 'playwright smoke');
    await searchResult.click();
    const searchModal = page.locator('#chatSearchModal');
    await searchModal.waitFor({ state: 'hidden' });
    assert.equal(await searchModal.getAttribute('aria-hidden'), 'true');
    assert.equal(await page.getByRole('heading', { name: 'Smoke Session' }).count(), 1);

    await page.locator('#renameSessionBtn').click();
    await page.locator('#appPromptInput').fill('Smoke Session Renamed');
    await page.locator('#saveAppPromptBtn').click();
    await page.getByRole('heading', { name: 'Smoke Session Renamed' }).waitFor();

    await page.locator('[data-trash-session]').first().click();
    await page.getByRole('heading', { name: 'No session selected' }).waitFor();

    await page.locator('#toggleTrashBtn').click();
    assert.equal(await page.locator('#toggleTrashBtn').getAttribute('aria-expanded'), 'true');
    await page.locator('#trashList').getByText('Smoke Session Renamed').waitFor();
    await page.locator('[data-restore-session]').first().click();
    await page.locator('#sessionList').getByText('Smoke Session Renamed').waitFor();

    const response = await fetch(`${baseUrl}/api/sessions`);
    const sessions = await response.json();
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].title, 'Smoke Session Renamed');
    assert.equal(sessions[0].messageCount, 1);
    assert.deepEqual(await collectAccessibilityIssues(page), [], 'Dynamic UI accessibility audit failed.');
    assert.deepEqual(browserFailures, [], browserFailures.join('\n'));
  } finally {
    await browser.close();
    serverProcess.kill('SIGTERM');
    await Promise.race([
      new Promise((resolve) => serverProcess.once('exit', resolve)),
      new Promise((resolve) => setTimeout(resolve, 2_000))
    ]);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }

  assert.equal(stderr.join('').trim(), '');
});

test('Claude, Gemini and DeepSeek keep long folder lists and chats reachable in clipped sidebars', async (t) => {
  const browser = await launchChromium({
    chromium,
    t,
    optional: OPTIONAL_SMOKE_TEST,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
  });
  if (!browser) return;
  try {
    for (const key of ['claude', 'gemini', 'deepseek']) {
      // Exercise DeepSeek's geometry-based sidebar discovery without navigation landmarks.
      const tag = key === 'deepseek' ? 'div' : 'nav';
      const page = await browser.newPage({ viewport: { width: 1100, height: 640 } });
      await page.setContent(`
        <style>
          body { margin: 0; overflow: hidden }
          #rail { width: 290px; height: 90vh; overflow: hidden; ${key === 'claude' ? 'display: flex; flex-direction: column' : ''} }
          header, footer { flex: none; height: 64px }
        </style>
        <${tag} id="rail">
          <header>New chat</header>
          <section class="chat-list"><h2>Chats</h2><button>First</button><button>Second</button></section>
          <footer>Settings</footer>
        </${tag}>
      `);
      await page.addStyleTag({ path: 'browser-extension/content.css' });
      await page.addScriptTag({ path: 'browser-extension/content-context-meter.js' });
      await page.addScriptTag({ path: 'browser-extension/content-sidebar.js' });
      await page.evaluate(async (key) => {
        const data = {
          ok: true,
          folders: Array.from({ length: 75 }, (_, i) => ({ id: `f${i}`, name: `Folder ${i}` })),
          sessions: Array.from({ length: 55 }, (_, i) => ({ id: `s${i}`, title: `Chat ${i}` }))
        };
        window.sidebar = window.LocalChatContentSidebar.createSidebarController({
          providerInfo: () => ({ key }),
          isVisibleElement: (element) => element.offsetHeight > 0,
          chromeApi: { runtime: { sendMessage: async () => data } }
        });
        await window.sidebar.refreshLocalSidebarReplacement(true);
      }, key);

      const panel = page.locator('.local-chat-sidebar-panel');
      await panel.hover();
      await page.mouse.wheel(0, 6000);
      await page.waitForFunction(() => document.querySelector('.local-chat-sidebar-panel').scrollTop > 0, null, {
        timeout: 3000
      });
      const offset = await panel.evaluate((element) => element.scrollTop);
      await page.evaluate(() => window.sidebar.refreshLocalSidebarReplacement(true));
      assert.equal(await panel.evaluate((element) => element.scrollTop), offset, key);
      await page.setViewportSize({ width: 900, height: 450 });
      await page.evaluate(() => window.sidebar.refreshLocalSidebarReplacement(false));
      await page.locator('.local-chat-sidebar-folder').last().click({ trial: true, timeout: 3000 });
      await page.locator('.local-chat-sidebar-chat').last().click({ trial: true, timeout: 3000 });
      assert.ok(
        await page
          .locator('#rail')
          .evaluate(
            (nav) => nav.querySelector('footer').getBoundingClientRect().bottom <= nav.getBoundingClientRect().bottom
          ),
        key
      );
      await page.close();
    }
  } finally {
    await browser.close();
  }
});

test('context meter stays compact with expandable details at narrow sidebar widths', { timeout: 60_000 }, async (t) => {
  const browser = await launchChromium({
    chromium,
    t,
    optional: OPTIONAL_SMOKE_TEST,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
  });
  if (!browser) return;
  const screenshotDir = process.env.METER_SCREENSHOT_DIR || '';

  try {
    const states = [
      { name: 'normal', windowTokens: 100000, baselineTokens: 42000, range: [80, 110] },
      { name: 'unknown-window', windowTokens: null, baselineTokens: 91000, range: [80, 110] },
      { name: 'suggestion', windowTokens: 100000, baselineTokens: 75000, range: [130, 170] },
      { name: 'warning', windowTokens: 100000, baselineTokens: 91000, range: [140, 170] }
    ];
    for (const width of [270, 240]) {
      for (const state of states) {
        const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
        await page.setContent(`
          <nav id="provider-sidebar" aria-label="Chat history">
            <button id="new-chat">New chat</button>
            <section id="native-history" class="chat-list"><h2>Chats</h2><button>Native chat one</button></section>
          </nav>
          <main><textarea id="composer"></textarea></main>
        `);
        await page.addStyleTag({ path: 'browser-extension/content.css' });
        await page.addStyleTag({
          content: `html, body { margin: 0 } #provider-sidebar { width: ${width}px; height: 760px; margin: 20px; overflow: hidden; }`
        });
        await page.addScriptTag({ path: 'browser-extension/content-context-meter.js' });
        await page.addScriptTag({ path: 'browser-extension/content-sidebar.js' });
        await page.evaluate(
          async ({ windowTokens, baselineTokens }) => {
            const settings = windowTokens
              ? {
                  version: 1,
                  thresholds: { suggestPercent: 70, warnPercent: 85, reservePercent: 15 },
                  providers: { chatgpt: { window: windowTokens, models: {}, activeModel: '' } }
                }
              : null;
            const sessions = [
              {
                id: 'chat_alpha',
                title: 'Alpha',
                dateFolder: '2026-08-16',
                messageCount: 2,
                updatedAt: '2026-08-16T19:00:00Z'
              },
              {
                id: 'chat_beta',
                title: 'Beta',
                dateFolder: '2026-08-15',
                messageCount: 4,
                updatedAt: '2026-08-15T18:00:00Z'
              }
            ];
            const sidebarData = {
              ok: true,
              folders: [],
              sessions,
              activeSessionId: 'chat_alpha',
              active: { sessionId: 'chat_alpha', session: sessions[0] }
            };
            const observed = new Map();
            const keyFor = (payload) =>
              `${payload.providerKey || 'unknown'}:${payload.conversationFacet || 'unknown'}:${payload.sessionId || ''}`;
            const estimate = {
              ok: true,
              estimate: {
                sessionId: 'chat_alpha',
                kind: 'normal',
                compactionVersion: null,
                updatedAt: '2026-08-16T19:00:00Z',
                estimator: 'utf8-bytes-divided-by-4-v1',
                messageCount: 2,
                archiveMessageCount: 2,
                partialHistory: false,
                archived: { estimator: 'utf8-bytes-divided-by-4-v1', messageCount: 2, estimatedTokens: baselineTokens },
                workingContext: {
                  available: true,
                  estimator: 'utf8-bytes-divided-by-4-v1',
                  estimatedTokens: baselineTokens,
                  characterCount: baselineTokens * 4,
                  byteCount: baselineTokens * 4,
                  kind: 'full-transcript',
                  compactionVersion: null,
                  coveredMessageCount: null,
                  retainedMessageCount: 2,
                  partialHistory: false
                },
                compaction: {
                  available: true,
                  status: 'ready',
                  reason: null,
                  warning: null,
                  rebuildRequired: false,
                  beforeTokens: baselineTokens,
                  afterTokens: Math.round(baselineTokens * 0.4),
                  reductionTokens: baselineTokens - Math.round(baselineTokens * 0.4),
                  eligibleMessages: 1,
                  retainedMessages: 1,
                  batchMessages: 1,
                  previousSummaryTokens: 0,
                  retainedTokens: baselineTokens,
                  estimatedContinuationTokens: Math.round(baselineTokens * 0.4),
                  estimator: 'utf8-bytes-divided-by-4-v1'
                },
                contextBoundaryMessageId: 'msg_1700000000000_last0000',
                observedTail: {
                  estimator: 'utf8-bytes-divided-by-4-v1',
                  anchorMessageId: 'msg_1700000000000_last0000',
                  anchorFound: true,
                  appendedMessageCount: 0,
                  appendedEstimatedTokens: 0
                }
              }
            };
            const chromeApi = {
              runtime: {
                onMessage: { addListener() {} },
                async sendMessage(message) {
                  const payload = message.payload || {};
                  if (message.type === 'LIST_LOCAL_SIDEBAR') return sidebarData;
                  if (message.type === 'GET_LOCAL_CHAT_CONTEXT_SETTINGS') return { ok: true, settings };
                  if (message.type === 'GET_LOCAL_CHAT_CONTEXT_OBSERVED_STATE') {
                    return { ok: true, record: observed.get(keyFor(payload)) || null };
                  }
                  if (message.type === 'SET_LOCAL_CHAT_CONTEXT_OBSERVED_STATE') {
                    const record = payload.record
                      ? {
                          baselineTokens: Math.max(0, Math.round(Number(payload.record.baselineTokens) || 0)),
                          anchorMessageId: payload.record.anchorMessageId || null,
                          awaitingAnchor: Boolean(payload.record.awaitingAnchor)
                        }
                      : null;
                    if (record) observed.set(keyFor(payload), record);
                    return { ok: true, record };
                  }
                  if (message.type === 'MIGRATE_LOCAL_CHAT_CONTEXT_OBSERVED_STATE')
                    return { ok: true, migrated: false };
                  if (message.type === 'GET_LOCAL_CHAT_CONTEXT_ESTIMATE') return estimate;
                  return { ok: true };
                }
              },
              storage: {
                local: {
                  async get(defaults) {
                    return { ...defaults };
                  },
                  async set() {}
                },
                sync: {
                  async get(defaults) {
                    return { ...defaults };
                  },
                  async set() {}
                }
              }
            };
            window.meterController = window.LocalChatContentSidebar.createSidebarController({
              providerInfo: () => ({ name: 'ChatGPT', key: 'chatgpt' }),
              providerConversationIdentity: () => ({
                providerKey: 'chatgpt',
                kind: 'conversation',
                id: 'layout',
                key: 'chatgpt:conversation:layout'
              }),
              isVisibleElement: (element) => (element?.offsetHeight || 0) > 0,
              formatLocalDate: () => 'Aug 16',
              supportsFreshChat: () => true,
              chromeApi
            });
            await window.meterController.refreshLocalSidebarReplacement(true);
            await window.meterController.noteFreshProviderConversation({
              sessionId: 'chat_alpha',
              baselineTokens
            });
            await window.meterController.refreshContextEstimate({ force: true });
          },
          { windowTokens: state.windowTokens, baselineTokens: state.baselineTokens }
        );
        await page.locator('[data-local-context-meter]').waitFor();
        const metrics = await page.evaluate(() => {
          const panel = document.querySelector('.local-chat-sidebar-panel');
          const meter = document.querySelector('[data-local-context-meter]');
          const details = document.querySelector('#local-chat-context-details');
          const firstChat = document.querySelector('.local-chat-sidebar-chat');
          const panelRight = panel.getBoundingClientRect().right;
          const overflowers = [...panel.querySelectorAll('*')]
            .filter((element) => element.getBoundingClientRect().right > panelRight + 1)
            .slice(0, 3)
            .map(
              (element) =>
                `${element.tagName}.${element.className}:${element.getBoundingClientRect().right - panelRight}`
            );
          return {
            meterHeight: meter.getBoundingClientRect().height,
            meterWidth: meter.getBoundingClientRect().width,
            panelWidth: panel.clientWidth,
            panelScrollWidth: panel.scrollWidth,
            overflowers,
            detailsHidden: details.hidden,
            firstChatBottom: firstChat ? firstChat.getBoundingClientRect().bottom : null,
            headerText: meter.querySelector('.local-chat-context-heading')?.textContent || '',
            usageText: meter.querySelector('.local-chat-context-usage')?.textContent || ''
          };
        });
        t.diagnostic(
          `${width}px ${state.name}: meter ${metrics.meterHeight.toFixed(1)}px high, ${metrics.meterWidth.toFixed(1)}px wide; first chat bottom ${metrics.firstChatBottom?.toFixed(1)}px`
        );
        assert.ok(
          metrics.meterHeight >= state.range[0] && metrics.meterHeight <= state.range[1],
          `${width}px ${state.name} meter height ${metrics.meterHeight.toFixed(1)}px outside ${state.range[0]}-${state.range[1]}px`
        );
        assert.ok(
          metrics.panelScrollWidth <= metrics.panelWidth + 1,
          `${width}px ${state.name} overflows horizontally: ${metrics.panelScrollWidth}/${metrics.panelWidth} ${JSON.stringify(metrics.overflowers)}`
        );
        assert.equal(metrics.detailsHidden, true, 'secondary details start collapsed');
        assert.ok(metrics.firstChatBottom !== null && metrics.firstChatBottom <= 800, 'chat list stays in viewport');
        if (state.name === 'unknown-window') {
          assert.doesNotMatch(metrics.headerText, /% estimated/);
          assert.match(metrics.usageText, /~91k est\. tokens/);
          assert.equal(await page.locator('[data-local-context-meter] [role="progressbar"]').count(), 0);
          assert.equal(await page.locator('[data-local-context-meter] [role="img"]').count(), 1);
        } else {
          assert.match(
            metrics.headerText,
            new RegExp(`${state.name === 'normal' ? '42' : state.name === 'suggestion' ? '75' : '91'}% estimated`)
          );
          assert.equal(await page.locator('[data-local-context-meter] [role="progressbar"]').count(), 1);
        }
        if (state.name === 'warning') {
          assert.match(metrics.headerText, /Warning/);
          assert.equal(await page.locator('[data-local-context-suggestion]').count(), 1);
          assert.equal(await page.locator('[data-local-sidebar-context-suggestion-dismiss]').count(), 1);
          assert.equal(await page.locator('[data-local-sidebar-context-suggestion-compact]').count(), 1);
          assert.equal(await page.locator('[data-local-sidebar-context-suggestion-fresh]').count(), 1);
          assert.equal(
            await page.locator('[data-local-sidebar-compact]').count(),
            0,
            'primary compact action is not duplicated'
          );
          assert.equal(
            await page.locator('[data-local-sidebar-fresh-chat]').count(),
            0,
            'fresh-chat action is not duplicated'
          );
        }
        if (state.name === 'normal') {
          const toggle = page.locator('[data-local-sidebar-context-details]');
          await toggle.focus();
          await toggle.click();
          assert.equal(await page.locator('#local-chat-context-details').isVisible(), true);
          assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
          assert.equal(
            await page.evaluate(() => document.activeElement?.matches('[data-local-sidebar-context-details]')),
            true,
            'details toggle keeps keyboard focus after expansion'
          );
          const expandedHeight = await page
            .locator('[data-local-context-meter]')
            .evaluate((element) => element.getBoundingClientRect().height);
          t.diagnostic(`${width}px normal expanded: meter ${expandedHeight.toFixed(1)}px high`);
          assert.ok(expandedHeight > metrics.meterHeight + 30, 'expanded details add useful content');
          if (screenshotDir) {
            fs.mkdirSync(screenshotDir, { recursive: true });
            await page.screenshot({
              path: path.join(screenshotDir, `context-meter-${width}-${state.name}-expanded.png`),
              clip: { x: 0, y: 0, width: width + 40, height: 800 }
            });
          }
          await toggle.click();
          assert.equal(await page.locator('#local-chat-context-details').isHidden(), true);
          assert.equal(
            await page.evaluate(() => document.activeElement?.matches('[data-local-sidebar-context-details]')),
            true,
            'details toggle keeps keyboard focus after collapse'
          );
        }
        if (screenshotDir) {
          fs.mkdirSync(screenshotDir, { recursive: true });
          await page.screenshot({
            path: path.join(screenshotDir, `context-meter-${width}-${state.name}.png`),
            clip: { x: 0, y: 0, width: width + 40, height: 800 }
          });
        }
        await page.close();
      }
    }
  } finally {
    await browser.close();
  }
});
