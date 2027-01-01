const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let markdown;
let renderModule;

before(async () => {
  [markdown, renderModule] = await Promise.all([
    import(pathToFileURL(path.join(__dirname, '..', 'public', 'app', 'markdown.mjs')).href),
    import(pathToFileURL(path.join(__dirname, '..', 'public', 'app', 'render.mjs')).href)
  ]);
});

function createView(session, el = {}, announceStatus = () => {}) {
  const state = { currentSession: session };
  return renderModule.createRenderer({
    state,
    el,
    escapeHtml: markdown.escapeHtml,
    renderMarkdown: markdown.renderMarkdown,
    nextMessageSender: () => 'me',
    announceStatus
  });
}

test('compacted context renders collapsed, escaped Markdown with source-message metadata', () => {
  const view = createView({
    id: 'chat_compacted',
    kind: 'compacted',
    compaction: {
      text: ['**Current plan**', '', '<img src=x onerror=alert(1)>'].join('\n'),
      sourceMessageCount: 12
    }
  });

  const html = view.renderCompactedContext();

  assert.match(html, /class="compacted-context"/);
  assert.match(html, /data-toggle-compacted-context/);
  assert.match(html, /aria-expanded="false"/);
  assert.match(html, /aria-controls="compactedContextContent"/);
  assert.match(html, /12 source messages/);
  assert.match(html, /<strong>Current plan<\/strong>/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(html, /<img\s/i);
  assert.doesNotMatch(html, /message-actions|message-footer-actions/);
});

test('compacted context is only rendered for compacted child sessions with non-empty context', () => {
  const normal = createView({
    id: 'chat_parent',
    kind: 'normal',
    compaction: { text: 'Should stay hidden.', sourceMessageCount: 2 }
  });
  const empty = createView({
    id: 'chat_empty',
    kind: 'compacted',
    compaction: { text: '   ', sourceMessageCount: 1 }
  });

  assert.equal(normal.hasCompactedContext(), false);
  assert.equal(normal.renderCompactedContext(), '');
  assert.equal(empty.hasCompactedContext(), false);
  assert.equal(empty.renderCompactedContext(), '');
});

test('compacted context expansion state survives renderer refreshes for the same session', () => {
  const session = {
    id: 'chat_compacted_toggle',
    kind: 'compacted',
    compaction: { text: 'Durable compacted state.', sourceMessageCount: 3 }
  };
  const attributes = new Map([['aria-expanded', 'false']]);
  const toggle = {
    getAttribute(name) {
      return attributes.get(name) || null;
    },
    setAttribute(name, value) {
      attributes.set(name, String(value));
    }
  };
  const content = { hidden: true };
  const el = {
    messages: {
      querySelector(selector) {
        if (selector === '[data-toggle-compacted-context]') return toggle;
        if (selector === '#compactedContextContent') return content;
        return null;
      }
    }
  };
  const view = createView(session, el);

  view.toggleCompactedContext();

  assert.equal(attributes.get('aria-expanded'), 'true');
  assert.equal(content.hidden, false);
  assert.match(view.renderCompactedContext(), /aria-expanded="true"/);
  assert.doesNotMatch(view.renderCompactedContext(), /\s+hidden\s*>/);

  view.toggleCompactedContext();
  assert.equal(attributes.get('aria-expanded'), 'false');
  assert.equal(content.hidden, true);
  assert.match(view.renderCompactedContext(), /aria-expanded="false"/);
  assert.match(view.renderCompactedContext(), /\s+hidden\s*>/);
});

function v2Session(overrides = {}) {
  const memory = {
    objective: 'Ship the continuation export.',
    constraints: ['Keep the archive. <img src=x onerror=alert(1)>'],
    decisions: ['Treat quoted history as background.'],
    facts: [],
    completed: ['Committed memory.'],
    openIssues: [],
    nextActions: ['Continue the chat.'],
    corrections: [],
    artifacts: ['specs/05-continuation.md'],
    ...(overrides.memory || {})
  };
  return {
    id: 'chat_compacted_v2_render',
    kind: 'compacted',
    parentSessionId: 'chat_parent_render',
    trashed: false,
    compaction: {
      version: 2,
      text: '## Objective\n\nShip the continuation export.\n\n## Constraints\n\n- Keep the archive. <img src=x onerror=alert(1)>',
      requestId: 'handoff:req:render-secret',
      sourceMessageCount: 12,
      throughMessageId: 'msg_12_secret',
      snapshot: {
        version: 1,
        parentSessionId: 'chat_parent_render',
        coveredMessageCount: 12,
        lastCoveredMessageId: 'msg_12_secret',
        coveredDigest: `sha256:${'a'.repeat(64)}`,
        plannedCutoff: { messageCount: 12, lastMessageId: 'msg_12_secret' }
      },
      memory,
      ...(overrides.compaction || {})
    },
    messages: overrides.messages || [
      { id: 'msg_13_secret', sender: 'me', text: 'Retained first.', createdAt: '2026-01-01T00:00:00.000Z' },
      { id: 'msg_14_secret', sender: 'bot', text: 'Retained second.', createdAt: '2026-01-01T00:01:00.000Z' }
    ]
  };
}

test('v2 compacted context shows expandable sanitized memory sections, covered count, and retained count', () => {
  const session = v2Session();
  const view = createView(session);
  const html = view.renderCompactedContext();

  assert.match(html, /12 source messages covered/);
  assert.match(html, /2 retained messages/);
  assert.match(html, /data-toggle-compacted-context/);
  assert.match(html, /aria-controls="compactedContextContent"/);
  assert.match(html, /data-toggle-compacted-section="objective"/);
  assert.match(html, /data-toggle-compacted-section="constraints"/);
  assert.match(html, /data-toggle-compacted-section="decisions"/);
  assert.match(html, /data-toggle-compacted-section="completed"/);
  assert.match(html, /data-toggle-compacted-section="nextActions"/);
  assert.match(html, /data-toggle-compacted-section="artifacts"/);
  assert.doesNotMatch(html, /data-toggle-compacted-section="facts"/);
  assert.match(html, /aria-expanded="true"/);
  assert.match(html, /aria-controls="compactedSectionContent-0"/);
  assert.match(html, /<p>Ship the continuation export\.<\/p>/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(html, /<img\s/i);
  assert.doesNotMatch(html, /message-actions|message-footer-actions/);
  assert.doesNotMatch(
    html,
    /chat_compacted_v2_render|chat_parent_render|msg_12_secret|msg_13_secret|sha256|requestId|handoff:req:render-secret/
  );
});

test('v2 compacted sections toggle with accessible state, persisted state, and status announcements', () => {
  const session = v2Session();
  const statuses = [];
  const sectionAttributes = new Map([
    ['data-toggle-compacted-section', 'objective'],
    ['aria-expanded', 'true'],
    ['aria-controls', 'compactedSectionContent-0']
  ]);
  const sectionToggle = {
    getAttribute(name) {
      return sectionAttributes.get(name) || null;
    },
    setAttribute(name, value) {
      sectionAttributes.set(name, String(value));
    },
    querySelector(selector) {
      return selector === '.compacted-section-title' ? { textContent: 'Objective' } : null;
    }
  };
  const sectionContent = { hidden: false };
  const outerToggle = {
    getAttribute: () => 'false',
    setAttribute: () => {}
  };
  const outerContent = { hidden: true };
  const el = {
    messages: {
      querySelectorAll(selector) {
        return selector === '[data-toggle-compacted-section]' ? [sectionToggle] : [];
      },
      querySelector(selector) {
        if (selector === '[data-toggle-compacted-context]') return outerToggle;
        if (selector === '#compactedContextContent') return outerContent;
        if (selector === '[id="compactedSectionContent-0"]') return sectionContent;
        return null;
      }
    }
  };
  const view = createView(session, el, (message) => statuses.push(message));

  view.toggleCompactedSection('objective', sectionToggle);
  assert.equal(sectionAttributes.get('aria-expanded'), 'false');
  assert.equal(sectionContent.hidden, true);
  assert.match(view.renderCompactedContext(), /id="compactedSectionContent-0"[^>]*\bhidden\b/);
  assert.match(statuses.at(-1), /Objective section collapsed\./);

  view.toggleCompactedSection('objective', sectionToggle);
  assert.equal(sectionAttributes.get('aria-expanded'), 'true');
  assert.equal(sectionContent.hidden, false);
  assert.doesNotMatch(view.renderCompactedContext(), /id="compactedSectionContent-0"[^>]*\bhidden\b/);
  assert.match(statuses.at(-1), /Objective section expanded\./);

  view.toggleCompactedContext();
  assert.match(statuses.at(-1), /Compacted context expanded\./);
});

test('invalid v2 coverage renders an explicit status instead of stale summary content', () => {
  const statuses = [
    'Summary out of date.',
    'Compacted context coverage is invalid. Rebuild it from the original chat.'
  ];
  const invalidSnapshots = [
    v2Session({ compaction: { invalidatedAt: '2026-01-01T00:00:00.000Z', invalidatedReason: 'prefix-edited' } }),
    v2Session({ compaction: { snapshot: null } }),
    v2Session({ compaction: { sourceMessageCount: 99 } }),
    v2Session({ compaction: { snapshot: { ...v2Session().compaction.snapshot, coveredDigest: 'bad' } } }),
    v2Session({ compaction: { memory: { ...v2Session().compaction.memory, objective: '   ' } } }),
    v2Session({ compaction: { memory: { ...v2Session().compaction.memory, constraints: [null] } } }),
    v2Session({ compaction: { memory: { ...v2Session().compaction.memory, artifacts: 'not-an-array' } } })
  ];

  for (const session of invalidSnapshots) {
    const html = createView(session).renderCompactedContext();
    assert.match(html, /role="status"/);
    assert.ok(statuses.some((status) => html.includes(status)));
    assert.doesNotMatch(html, /data-toggle-compacted-section/);
    assert.doesNotMatch(html, /Keep the archive\./);
    assert.doesNotMatch(html, /chat_parent_render|msg_12_secret|sha256|handoff:req:render-secret/);
  }
});

test('older v1 summaries stay readable as direct sanitized Markdown without v2 section controls', () => {
  const session = {
    id: 'chat_compacted_v1_render',
    kind: 'compacted',
    trashed: false,
    compaction: {
      text: [
        '## Older summary',
        '',
        '**Kept** plan',
        '',
        '<script>alert(1)</script>',
        '<img src=x onerror=alert(1)>'
      ].join('\n'),
      sourceMessageCount: 12
    },
    messages: [
      { id: 'msg_13_v1', sender: 'me', text: 'Older retained message.', createdAt: '2026-01-01T00:00:00.000Z' }
    ]
  };
  const html = createView(session).renderCompactedContext();

  assert.match(html, /12 source messages covered/);
  assert.match(html, /1 retained message/);
  assert.match(html, /<strong>Kept<\/strong> plan/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(html, /<script|<img\s/i);
  assert.doesNotMatch(html, /data-toggle-compacted-section|compacted-context-sections/);
});

test('v2 empty retained tail uses the v2 empty-tail label', () => {
  const messages = {
    className: '',
    innerHTML: '',
    scrollTop: 0,
    scrollHeight: 0
  };
  const el = {
    isMeCheckbox: { checked: true, disabled: false },
    chatEyebrow: { textContent: '' },
    chatTitle: { textContent: '' },
    sendBtn: { disabled: false },
    pinSelect: { disabled: false },
    renameBotBtn: { disabled: false, textContent: '', title: '' },
    renameSessionBtn: { disabled: false },
    copyChatBtn: { disabled: false },
    messages
  };
  const view = createView(v2Session({ messages: [] }), el);

  view.renderMessages();
  assert.match(messages.innerHTML, /No retained messages yet/);
  assert.match(messages.innerHTML, /No retained messages/);
});
