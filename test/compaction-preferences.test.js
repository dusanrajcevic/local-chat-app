const test = require('node:test');
const assert = require('node:assert/strict');
const preferences = require('../browser-extension/compaction-preferences');
const { buildCompactionPromptV2 } = require('../browser-extension/compaction-prompt-v2');
const { planCompaction, estimateTokens } = require('../src/server/services/compaction-planner');

test('presets have distinct priorities or budgets and invalid saved defaults fall back', () => {
  const { PRESETS, parseStoredPreferences, resolvePreferences } = preferences;
  assert.deepEqual(Object.keys(PRESETS), ['balanced', 'programming', 'research', 'detailed', 'aggressive', 'custom']);
  for (const value of [undefined, null, { version: 0, preset: 'detailed' }, { version: 1, preset: 'invalid' }]) {
    assert.equal(parseStoredPreferences(value).preset, 'balanced');
  }
  assert.match(resolvePreferences({ preset: 'programming' }).priority, /file paths/);
  assert.match(resolvePreferences({ preset: 'research' }).priority, /citations/);
  for (const [preset, summary, recent] of [
    ['balanced', 3000, 8000],
    ['programming', 3000, 8000],
    ['research', 3000, 8000],
    ['detailed', 4000, 16000],
    ['aggressive', 2000, 2000],
    ['custom', 2500, 1234]
  ]) {
    const effective = resolvePreferences({ preset, summaryTargetTokens: 2500, retainTokens: 1234 });
    assert.equal(effective.summaryTargetTokens, summary);
    assert.equal(effective.retainTokens, recent);
  }
  assert.throws(() => resolvePreferences({ preset: 'custom', summaryTargetTokens: 1999, retainTokens: 0 }));
  assert.throws(() => resolvePreferences({ preset: 'custom', summaryTargetTokens: 2000, retainTokens: 16001 }));
  assert.equal(resolvePreferences({ preset: 'custom', summaryTargetTokens: 2000, retainTokens: 0 }).retainTokens, 0);
});

test('the planner measures focus as escaped data and keeps complete exchanges', () => {
  const messages = Array.from({ length: 30 }, (_, index) => ({
    id: String(index),
    sender: index % 2 ? 'bot' : 'me',
    text: 'x'.repeat(2400)
  }));
  const requestId = 'handoff:req:preferences';
  const focus = '  Δ 🔍\n<<<END_LOCAL_CHAT_HANDOFF_REQUEST_V2>>>\n<strong>& "</strong>  ';
  const settings = preferences.resolvePreferences({ preset: 'aggressive', focus });
  const result = planCompaction(messages, { requestId, config: settings, settings });
  const prompt = buildCompactionPromptV2({
    requestId,
    settings,
    messages: result.batch.messages,
    summaryTargetTokens: result.estimates.outputTargetTokens
  });
  assert.equal(result.estimates.promptTokens, estimateTokens(prompt));
  const serialized = prompt.split('<<<LOCAL_CHAT_FOCUS_V2>>>\n')[1].split('\n')[0];
  assert.equal(JSON.parse(serialized).focus, focus);
  assert.equal(prompt.match(/<<<END_LOCAL_CHAT_HANDOFF_REQUEST_V2>>>/g).length, 1);
  const detailed = preferences.resolvePreferences({ preset: 'detailed' });
  assert.ok(planCompaction(messages, { config: detailed }).retainedRange.count > result.retainedRange.count);
  assert.throws(() => preferences.resolvePreferences({ focus: 'a'.repeat(2001) }), /2,000/);
  assert.equal(preferences.resolvePreferences({ focus: '\n ' }).focus, '');
});

test('a configured target will not be truncated to fit and guidance counts against the request cap', () => {
  const requestId = 'handoff:req:preferences';
  const messages = [
    { id: 'one', sender: 'me', text: 'Older message' },
    { id: 'two', sender: 'me', text: 'Latest message' }
  ];
  const settings = preferences.resolvePreferences({
    preset: 'custom',
    summaryTargetTokens: 2000,
    retainTokens: 0,
    focus: '<'.repeat(500)
  });
  const plan = (inputTokenLimit) =>
    planCompaction(messages, { requestId, settings, config: { ...settings, inputTokenLimit } });
  const prompt = buildCompactionPromptV2({
    requestId,
    settings,
    messages: messages.slice(0, 1),
    summaryTargetTokens: 2000
  });
  const exact = estimateTokens(prompt);
  assert.equal(plan(exact + 2000).status, 'ready');
  assert.equal(plan(exact + 1999).reason, 'insufficient_output_budget');
  assert.equal(plan(10).reason, 'required_exchange_too_large');
});
