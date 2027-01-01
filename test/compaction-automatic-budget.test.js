const assert = require('node:assert/strict');
const { test } = require('node:test');
const { planAutomaticCompaction } = require('../src/server/services/compaction-plan-service');
const { resolvePreferences } = require('../browser-extension/compaction-preferences');
const { buildCompactionPromptV2 } = require('../browser-extension/compaction-prompt-v2');
const { estimateTokens } = require('../src/server/services/compaction-planner');
const { normalizeContextSettings, getAutomationPercent } = require('../browser-extension/content-context-meter');

const requestId = 'handoff:req:synthetic-capacity';
const settings = resolvePreferences({ preset: 'balanced' });

function archive(tokenCount, exchangeCount = 16, fill = 'abcd') {
  return Array.from({ length: exchangeCount * 2 }, (_, i) => ({
    id: 'message-' + i,
    sender: i % 2 ? 'bot' : 'me',
    text: i + ' ' + fill.repeat(Math.floor((tokenCount * 4) / (exchangeCount * 2 * fill.length)))
  }));
}

function automatic(messages, window, observed, options = {}) {
  return planAutomaticCompaction(messages, {
    requestId,
    settings,
    observed,
    budget: Math.floor(window * 0.85),
    ...options
  });
}

test('automatic and manual suggestion defaults are independent', () => {
  const normalized = normalizeContextSettings();
  assert.equal(getAutomationPercent(normalized), 35);
  assert.equal(normalized.thresholds.suggestPercent, 70);
});

for (const window of [32000, 60000, 128000, 200000]) {
  test(`a representative ${window} window can compact near 35% and rejects an extensive archive at 70%`, () => {
    const observed = Math.ceil(window * 0.35);
    const result = automatic(archive(observed), window, observed);
    assert.equal(result.status, 'ready');
    assert.equal(result.automaticCapacity.requestCount, 1);
    const prompt = buildCompactionPromptV2({
      requestId,
      settings,
      messages: result.batch.messages,
      previousMemory: result.previousSummary.memory,
      summaryTargetTokens: settings.summaryTargetTokens
    });
    assert.equal(result.estimates.promptTokens, estimateTokens(prompt));
    assert.ok(observed + result.automaticCapacity.totalTokens <= Math.floor(window * 0.85));
    const late = Math.ceil(window * 0.7);
    const unsafe = automatic(archive(late), window, late);
    assert.equal(unsafe.status, 'noop');
    assert.equal(unsafe.reason, 'automatic_capacity');
    assert.equal(unsafe.batch, null);
  });
}

test('a late incremental run can fit when the previous memory and only the newly eligible range fit', () => {
  const messages = archive(88000, 44);
  const previousMemory = {
    objective: '<Previous> verified memory',
    constraints: [],
    decisions: [],
    facts: ['Keep the completed architecture'],
    completed: [],
    openIssues: [],
    nextActions: [],
    corrections: []
  };
  const result = automatic(messages, 128000, 90545, {
    settings: resolvePreferences({ preset: 'programming', focus: 'Synthetic <focus> & guidance' }),
    boundary: { throughMessageId: messages[73].id, sourceMessageCount: 74, memory: previousMemory }
  });
  assert.equal(result.status, 'ready');
  assert.equal(result.automaticCapacity.requestCount, 1);
  const prompt = buildCompactionPromptV2({
    requestId,
    settings: resolvePreferences({ preset: 'programming', focus: 'Synthetic <focus> & guidance' }),
    previousMemory,
    messages: result.batch.messages,
    summaryTargetTokens: result.estimates.outputTargetTokens
  });
  assert.match(prompt, /verified memory/);
  assert.match(prompt, /guidance/);
  assert.equal(result.estimates.promptTokens, estimateTokens(prompt));
  assert.ok(90545 + result.automaticCapacity.totalTokens <= 108800);
});

test('a bounded second batch can be admitted, while a first batch that fits alone is insufficient', () => {
  const messages = archive(137000, 60);
  const accepted = automatic(messages, 200000, 10000);
  assert.equal(accepted.status, 'ready');
  assert.equal(accepted.automaticCapacity.requestCount, 2);
  assert.ok(accepted.automaticCapacity.followUpTokens > settings.summaryTargetTokens);
  assert.ok(accepted.automaticCapacity.totalTokens <= 160000);
  const observed = 170000 - accepted.automaticCapacity.totalTokens + 1;
  assert.ok(accepted.estimates.promptTokens + 3000 < 170000 - observed);
  const rejected = automatic(messages, 200000, observed);
  assert.equal(rejected.status, 'noop');
  assert.equal(rejected.reason, 'automatic_capacity');
});
