const test = require('node:test');
const assert = require('node:assert/strict');

const {
  DEFAULT_PLANNER_CONFIG,
  buildCompactionPromptV2,
  estimateMessageTokens,
  estimateTokens,
  planCompaction
} = require('../src/server/services/compaction-planner');
const protocol = require('../browser-extension/content-compaction');
const fixture = require('./fixtures/compaction-v2.json');

function message(number, sender, text) {
  return {
    id: `msg_${String(number).padStart(4, '0')}_deadbeef`,
    sender,
    text,
    createdAt: new Date(1_700_000_000_000 + number * 1000).toISOString()
  };
}

function pairedMessages(startPair, endPair, textFor) {
  const messages = [];
  for (let pair = startPair; pair <= endPair; pair += 1) {
    messages.push(message((pair - 1) * 2 + 1, 'me', textFor('me', pair)));
    messages.push(message((pair - 1) * 2 + 2, 'bot', textFor('bot', pair)));
  }
  return messages;
}

function uniformText() {
  return 'Synthetic fixture message with enough text to exercise deterministic token estimates.';
}

function strictConfig(overrides = {}) {
  return {
    inputTokenLimit: 500_000,
    retainTokens: 10_000,
    summaryTargetTokens: 3_000,
    summaryTargetMinTokens: 2_000,
    summaryTargetMaxTokens: 4_000,
    ...overrides
  };
}

function planLoop(messages, { config, summaryFactory = () => 'Short cumulative summary.' }) {
  const batches = [];
  const coveredIds = [];
  let boundary = null;
  let lastResult = null;

  for (let iteration = 0; iteration < 100; iteration += 1) {
    const result = planCompaction(messages, { boundary, config });
    lastResult = result;
    if (result.status === 'noop') break;
    assert.equal(result.status, 'ready');
    assert.ok(result.batch);
    assert.ok(result.batch.messages.length > 0);
    assert.equal(result.estimates.totalRequestTokens <= config.inputTokenLimit, true);
    assert.equal(result.lastCoveredMessageId, result.batch.messages.at(-1).id);
    batches.push(result.batch);
    coveredIds.push(...result.batch.messages.map((item) => item.id));
    boundary = {
      throughMessageId: result.lastCoveredMessageId,
      text: summaryFactory(batches.length, result)
    };
  }

  assert.ok(lastResult);
  return { batches, coveredIds, lastResult };
}

test('rolling fixture covers 1-180, then 181-280 with previous summary and repeats as a no-op', () => {
  const messages = pairedMessages(1, 100, uniformText);
  const retainTokens = messages.slice(-20).reduce((total, item) => total + estimateMessageTokens(item), 0);
  const config = strictConfig({ retainTokens });

  assert.equal(
    retainTokens < messages.slice(-22).reduce((total, item) => total + estimateMessageTokens(item), 0),
    true
  );

  const first = planCompaction(messages, { config });
  assert.equal(first.status, 'ready');
  assert.equal(first.reason, null);
  assert.equal(first.previousSummary.throughMessageId, null);
  assert.equal(first.previousSummary.text, '');
  assert.equal(first.coveredRange.startNumber, 1);
  assert.equal(first.coveredRange.endNumber, 180);
  assert.equal(first.coveredRange.count, 180);
  assert.equal(first.lastCoveredMessageId, messages[179].id);
  assert.deepEqual(
    first.batch.messages.map((item) => item.id),
    messages.slice(0, 180).map((item) => item.id)
  );
  assert.deepEqual(
    first.batch.messages.map((item) => item.sender),
    messages.slice(0, 180).map((item) => item.sender)
  );
  assert.deepEqual(
    first.batch.messages.map((item) => item.text),
    messages.slice(0, 180).map((item) => item.text)
  );
  assert.equal(first.retainedRange.startNumber, 181);
  assert.equal(first.retainedRange.endNumber, 200);
  assert.equal(first.retainedRange.count, 20);
  assert.deepEqual(
    first.retainedRange.messages.map((item) => item.id),
    messages.slice(180).map((item) => item.id)
  );
  assert.equal(first.estimates.batchMessages, 180);
  assert.equal(first.estimates.retainedMessages, 20);

  const appended = [...messages, ...pairedMessages(101, 150, uniformText)];
  const second = planCompaction(appended, {
    config,
    boundary: {
      throughMessageId: first.lastCoveredMessageId,
      text: 'Cumulative summary of messages 1 through 180.'
    }
  });

  assert.equal(second.status, 'ready');
  assert.equal(second.previousSummary.throughMessageId, first.lastCoveredMessageId);
  assert.equal(second.previousSummary.text, 'Cumulative summary of messages 1 through 180.');
  assert.equal(second.coveredRange.startNumber, 181);
  assert.equal(second.coveredRange.endNumber, 280);
  assert.equal(second.coveredRange.count, 100);
  assert.equal(second.lastCoveredMessageId, appended[279].id);
  assert.deepEqual(
    second.batch.messages.map((item) => item.id),
    appended.slice(180, 280).map((item) => item.id)
  );
  assert.equal(second.retainedRange.startNumber, 281);
  assert.equal(second.retainedRange.endNumber, 300);
  assert.equal(second.retainedRange.count, 20);
  assert.equal(second.estimates.previousSummaryTokens > 0, true);

  const repeated = planCompaction(appended, {
    config,
    boundary: {
      throughMessageId: second.lastCoveredMessageId,
      text: 'Cumulative summary of messages 1 through 280.'
    }
  });

  assert.equal(repeated.status, 'noop');
  assert.equal(repeated.reason, 'no_eligible_messages');
  assert.equal(repeated.batch, null);
  assert.equal(repeated.coveredRange, null);
  assert.equal(repeated.lastCoveredMessageId, null);
  assert.equal(repeated.retainedRange.startNumber, 281);
  assert.equal(repeated.retainedRange.endNumber, 300);
  assert.equal(repeated.retainedRange.count, 20);
  assert.equal(repeated.estimates.retainedMessages, 20);
});

test('retention works backwards on complete exchanges and protects the newest exchange', () => {
  const messages = [
    message(1, 'me', 'u'.repeat(20)),
    message(2, 'bot', 'a'.repeat(20)),
    message(3, 'me', 'u'.repeat(20)),
    message(4, 'bot', 'a'.repeat(20)),
    message(5, 'me', 'u'.repeat(20)),
    message(6, 'bot', 'a'.repeat(20)),
    message(7, 'me', 'u'.repeat(20)),
    message(8, 'bot', 'a'.repeat(20))
  ];
  const exchangeCost = estimateMessageTokens(messages[6]) + estimateMessageTokens(messages[7]);

  const threeRetained = planCompaction(messages, {
    config: strictConfig({ retainTokens: exchangeCost * 3 })
  });
  assert.equal(threeRetained.retainedRange.startNumber, 3);
  assert.equal(threeRetained.retainedRange.endNumber, 8);
  assert.equal(threeRetained.retainedRange.count, 6);
  assert.equal(threeRetained.coveredRange.endNumber, 2);

  const onlyNewest = planCompaction(
    [...messages.slice(0, 6), message(7, 'me', 'oversized '.repeat(500)), message(8, 'bot', 'reply')],
    {
      config: strictConfig({ retainTokens: 1 })
    }
  );
  assert.equal(onlyNewest.retainedRange.startNumber, 7);
  assert.equal(onlyNewest.retainedRange.endNumber, 8);
  assert.equal(onlyNewest.retainedRange.count, 2);
  assert.equal(onlyNewest.retainedRange.messages[0].id, messages[6].id);
});

test('unmatched messages stay preserved and batches never split an exchange', () => {
  const messages = [
    message(1, 'bot', 'Leading unmatched reply'),
    message(2, 'me', 'Question one'),
    message(3, 'bot', 'Answer one part one'),
    message(4, 'bot', 'Answer one part two'),
    message(5, 'me', 'Unanswered follow-up'),
    message(6, 'me', 'Question three'),
    message(7, 'bot', 'Answer three'),
    message(8, 'me', 'Newest question'),
    message(9, 'bot', 'Newest answer')
  ];
  const config = strictConfig({
    inputTokenLimit: 682,
    retainTokens: 0,
    summaryTargetMinTokens: 10,
    summaryTargetMaxTokens: 20,
    summaryTargetTokens: 15
  });

  const { batches, coveredIds, lastResult } = planLoop(messages, { config });
  assert.equal(batches.length > 1, true);
  assert.equal(lastResult.reason, 'no_eligible_messages');
  assert.deepEqual(
    coveredIds,
    messages.slice(0, 7).map((item) => item.id)
  );
  assert.deepEqual(
    lastResult.retainedRange.messages.map((item) => item.id),
    [messages[7].id, messages[8].id]
  );

  for (const batch of batches) {
    const last = batch.messages.at(-1);
    const lastNumber = Number(last.id.slice(4, 8));
    if (lastNumber === 2) assert.fail('Batch split question one from its replies.');
    if (lastNumber === 3) assert.fail('Batch split question one from its second reply.');
    if (lastNumber === 6) assert.fail('Batch split question three from its reply.');
  }
});

test('coverage stays disjoint and gap-free across edge-case fixtures', () => {
  const baseConfig = strictConfig({
    inputTokenLimit: 912,
    retainTokens: 60,
    summaryTargetMinTokens: 10,
    summaryTargetMaxTokens: 30,
    summaryTargetTokens: 20
  });

  const fixtures = {
    empty: [],
    tiny: [message(1, 'me', 'Only message')],
    uneven: [
      message(1, 'bot', 'Unmatched start'),
      message(2, 'me', 'One'),
      message(3, 'bot', 'Reply A'),
      message(4, 'bot', 'Reply B'),
      message(5, 'me', 'Two without reply'),
      message(6, 'me', 'Three'),
      message(7, 'bot', 'Reply C'),
      message(8, 'me', 'Four'),
      message(9, 'bot', 'Reply D')
    ],
    unicode: pairedMessages(1, 12, (role, pair) => `${role} ${pair}: café 日本語 😀 e\u0301 ${'λ'.repeat(pair)}`),
    'code-heavy': pairedMessages(1, 12, (role, pair) =>
      role === 'me'
        ? `Refactor function ${pair}:\n\`\`\`js\nfunction f${pair}(x) { return x.map((v) => v + ${pair}); }\n\`\`\``
        : `Patch ${pair}:\n\`\`\`diff\n- old${pair}()\n+ new${pair}()\n\`\`\`\nKeep ${pair} intact.`
    ),
    'multi-batch': pairedMessages(1, 30, uniformText)
  };

  for (const [name, messages] of Object.entries(fixtures)) {
    const config = name === 'multi-batch' ? { ...baseConfig, retainTokens: 30 } : baseConfig;
    const { batches, coveredIds, lastResult } = planLoop(messages, { config });
    const retainedIds = lastResult.retainedRange.messages.map((item) => item.id);

    if (name === 'empty' || name === 'tiny') {
      assert.equal(batches.length, 0, name);
      assert.equal(lastResult.reason, 'no_eligible_messages', name);
      assert.deepEqual(coveredIds, [], name);
      assert.deepEqual(
        [...coveredIds, ...retainedIds],
        messages.map((item) => item.id),
        name
      );
      continue;
    }

    assert.equal(lastResult.reason, 'no_eligible_messages', name);
    if (name === 'multi-batch') assert.equal(batches.length > 1, true);
    assert.equal(new Set(coveredIds).size, coveredIds.length, `${name} has duplicate coverage`);
    assert.deepEqual(
      [...coveredIds, ...retainedIds],
      messages.map((item) => item.id),
      `${name} has a coverage gap or reorder`
    );
    assert.deepEqual(
      coveredIds,
      messages.slice(0, coveredIds.length).map((item) => item.id),
      `${name} coverage is not a prefix`
    );
  }
});

test('identical text with distinct IDs is preserved exactly once by ID', () => {
  const messages = [];
  for (let index = 0; index < 12; index += 1) {
    messages.push(message(index + 1, index % 2 === 0 ? 'me' : 'bot', 'Exact repeated text'));
  }
  const config = strictConfig({
    inputTokenLimit: 792,
    retainTokens: 0,
    summaryTargetMinTokens: 10,
    summaryTargetMaxTokens: 20,
    summaryTargetTokens: 15
  });

  const { coveredIds, lastResult } = planLoop(messages, { config });
  assert.equal(coveredIds.length, 10);
  assert.equal(new Set(coveredIds).size, 10);
  assert.deepEqual(
    coveredIds,
    messages.slice(0, 10).map((item) => item.id)
  );
  assert.deepEqual(
    lastResult.retainedRange.messages.map((item) => item.id),
    messages.slice(10).map((item) => item.id)
  );
  assert.equal(new Set(lastResult.retainedRange.messages.map((item) => item.text)).size, 1);
});

test('oversized required exchange returns actionable no-op warning without advancing coverage', () => {
  const messages = [
    message(1, 'me', 'Huge request '.repeat(400)),
    message(2, 'bot', 'Huge reply '.repeat(400)),
    message(3, 'me', 'Newest request'),
    message(4, 'bot', 'Newest reply')
  ];
  const config = strictConfig({
    inputTokenLimit: 120,
    retainTokens: 10,
    summaryTargetMinTokens: 5,
    summaryTargetMaxTokens: 10,
    summaryTargetTokens: 10
  });

  const result = planCompaction(messages, { config });
  assert.equal(result.status, 'noop');
  assert.equal(result.reason, 'required_exchange_too_large');
  assert.equal(result.batch, null);
  assert.equal(result.coveredRange, null);
  assert.equal(result.lastCoveredMessageId, null);
  assert.equal(result.warning.code, 'required_exchange_too_large');
  assert.match(result.warning.message, /input budget/i);
  assert.deepEqual(result.warning.exchangeMessageIds, [messages[0].id, messages[1].id]);
  assert.equal(result.warning.requiredPromptTokens > config.inputTokenLimit, true);
  assert.equal(result.warning.inputTokenLimit, config.inputTokenLimit);
  assert.deepEqual(
    result.retainedRange.messages.map((item) => item.id),
    [messages[2].id, messages[3].id]
  );
});

test('summary target is capped by available input space before failing a required exchange', () => {
  const messages = [
    message(1, 'me', 'Summarize this earlier request.'),
    message(2, 'bot', 'Here is the earlier reply that needs to fit.'),
    message(3, 'me', 'Newest question'),
    message(4, 'bot', 'Newest answer')
  ];
  const probePrompt = buildCompactionPromptV2({
    requestId: 'handoff:req:planner-capped-001',
    previousMemory: null,
    messages: messages.slice(0, 2)
  });
  const inputTokenLimit = estimateTokens(probePrompt) + 25;
  const config = strictConfig({
    inputTokenLimit,
    retainTokens: 0,
    summaryTargetMinTokens: 10,
    summaryTargetMaxTokens: 200,
    summaryTargetTokens: 200
  });

  const result = planCompaction(messages, { config, requestId: 'handoff:req:planner-capped-001' });
  assert.equal(result.status, 'ready');
  assert.equal(result.estimates.requestedSummaryTargetTokens, 200);
  assert.equal(result.estimates.outputTargetTokens < 200, true);
  assert.equal(result.estimates.outputTargetTokens <= 25, true);
  assert.equal(result.estimates.summaryTargetCapped, true);
  assert.equal(result.estimates.totalRequestTokens <= inputTokenLimit, true);
});

test('missing or mismatched boundaries fail closed and malformed inputs are rejected', () => {
  const messages = [message(1, 'me', 'First'), message(2, 'bot', 'Second'), message(3, 'me', 'Third')];

  const missing = planCompaction(messages, {
    boundary: { throughMessageId: 'msg_missing', text: 'Old summary' }
  });
  assert.equal(missing.status, 'noop');
  assert.equal(missing.reason, 'invalid_boundary');
  assert.equal(missing.lastCoveredMessageId, null);
  assert.equal(missing.batch, null);

  const mismatchedCount = planCompaction(messages, {
    boundary: { throughMessageId: messages[0].id, sourceMessageCount: 2, text: 'Old summary' }
  });
  assert.equal(mismatchedCount.status, 'noop');
  assert.equal(mismatchedCount.reason, 'invalid_boundary');

  assert.throws(() => planCompaction('not-an-array'), /messages must be an array/i);
  assert.throws(
    () => planCompaction([{ ...messages[0] }, { ...messages[1], id: messages[0].id }]),
    /unique message IDs/i
  );
  assert.throws(() => planCompaction([{ ...messages[0], sender: 'system' }]), /sender must be "me" or "bot"/i);
});

test('planner is pure, counts serialized prompt framing, and keeps message objects intact', () => {
  const messages = [
    Object.freeze(message(1, 'me', 'First frozen prompt')),
    Object.freeze(message(2, 'bot', 'Second frozen reply')),
    Object.freeze(message(3, 'me', 'Middle frozen prompt')),
    Object.freeze(message(4, 'bot', 'Middle frozen reply')),
    Object.freeze(message(5, 'me', 'Newest frozen prompt')),
    Object.freeze(message(6, 'bot', 'Newest frozen reply'))
  ];
  Object.freeze(messages);
  const config = Object.freeze(strictConfig({ retainTokens: 0 }));

  const requestId = 'handoff:req:planner-purity-001';
  const result = planCompaction(messages, { config, requestId });
  assert.equal(result.status, 'ready');
  assert.deepEqual(result.batch.messages, messages.slice(0, 4));
  assert.equal(result.batch.messages[0], messages[0]);
  assert.equal(result.batch.messages[3], messages[3]);
  assert.equal(result.estimates.instructionsTokens > 0, true);
  assert.equal(result.estimates.promptTokens > result.estimates.batchMessageTokens, true);
  assert.equal(
    result.estimates.promptTokens,
    estimateTokens(
      buildCompactionPromptV2({
        requestId,
        previousMemory: null,
        messages: messages.slice(0, 4),
        summaryTargetTokens: result.estimates.outputTargetTokens
      })
    )
  );
  assert.equal(estimateTokens('abcd'), estimateTokens('abcd'));
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateMessageTokens(messages[0]) > estimateTokens(messages[0].text), true);

  const withBoundary = planCompaction(messages, {
    config,
    boundary: { throughMessageId: messages[1].id, text: 'Prior summary text.' }
  });
  assert.equal(withBoundary.status, 'ready');
  assert.equal(withBoundary.coveredRange.startNumber, 3);
  assert.equal(withBoundary.coveredRange.endNumber, 4);
  assert.equal(withBoundary.retainedRange.startNumber, 5);
  assert.equal(withBoundary.retainedRange.endNumber, 6);
  assert.match(withBoundary.previousSummary.text, /Prior summary text/);
});

test('zero output capacity returns an actionable no-op instead of a ready plan', () => {
  const messages = [
    message(1, 'me', 'Older request that needs compaction'),
    message(2, 'bot', 'Older reply that fits the prompt without output room'),
    message(3, 'me', 'Newest question'),
    message(4, 'bot', 'Newest reply')
  ];
  const configBase = {
    retainTokens: 0,
    summaryTargetMinTokens: 5,
    summaryTargetMaxTokens: 10,
    summaryTargetTokens: 10
  };
  const requestId = 'handoff:req:planner-zero-output-001';
  const zeroPromptTokens = estimateTokens(
    buildCompactionPromptV2({
      requestId,
      previousMemory: null,
      messages: messages.slice(0, 2)
    })
  );

  const exactFit = planCompaction(messages, {
    requestId,
    config: strictConfig({ ...configBase, inputTokenLimit: zeroPromptTokens })
  });
  assert.equal(exactFit.status, 'noop');
  assert.equal(exactFit.reason, 'insufficient_output_budget');
  assert.equal(exactFit.warning.code, 'insufficient_output_budget');
  assert.match(exactFit.warning.message, /output/i);
  assert.equal(exactFit.batch, null);
  assert.equal(exactFit.coveredRange, null);
  assert.equal(exactFit.lastCoveredMessageId, null);
  assert.equal(exactFit.estimates.outputTargetTokens, 0);

  const oneTokenPromptTokens = estimateTokens(
    buildCompactionPromptV2({
      requestId,
      previousMemory: null,
      messages: messages.slice(0, 2),
      summaryTargetTokens: 1
    })
  );
  const oneTokenRoom = planCompaction(messages, {
    requestId,
    config: strictConfig({ ...configBase, inputTokenLimit: oneTokenPromptTokens + 1 })
  });
  assert.equal(oneTokenRoom.status, 'ready');
  assert.equal(oneTokenRoom.estimates.outputTargetTokens > 0, true);
  assert.equal(oneTokenRoom.estimates.totalRequestTokens <= oneTokenPromptTokens + 1, true);
});

test('boundaries with missing, empty, whitespace, or non-string summary text fail closed', () => {
  const messages = [
    message(1, 'me', 'First question'),
    message(2, 'bot', 'First answer'),
    message(3, 'me', 'Second question'),
    message(4, 'bot', 'Second answer'),
    message(5, 'me', 'Newest question'),
    message(6, 'bot', 'Newest answer')
  ];
  const config = strictConfig({ retainTokens: 0 });

  for (const text of [undefined, '', '   \n\t ', null, 42, {}, []]) {
    const boundary = { throughMessageId: messages[1].id };
    if (text !== undefined) boundary.text = text;
    const result = planCompaction(messages, { config, boundary });
    assert.equal(result.status, 'noop', `Expected no-op for summary text ${JSON.stringify(text)}`);
    assert.equal(result.reason, 'invalid_boundary');
    assert.equal(result.batch, null);
    assert.equal(result.coveredRange, null);
    assert.equal(result.lastCoveredMessageId, null);
    assert.deepEqual(result.previousSummary, { throughMessageId: null, text: '' });
    assert.equal(result.estimates.verifiedCoveredMessages, 0);
  }

  const valid = planCompaction(messages, {
    config,
    boundary: { throughMessageId: messages[1].id, text: 'Summary text.' }
  });
  assert.equal(valid.status, 'ready');
  assert.equal(valid.coveredRange.startNumber, 3);
  assert.equal(valid.coveredRange.endNumber, 4);
});

test('no-op continuation estimates include previous summary tokens', () => {
  const messages = [
    message(1, 'me', 'Covered question'),
    message(2, 'bot', 'Covered answer'),
    message(3, 'me', 'Newest question'),
    message(4, 'bot', 'Newest answer')
  ];
  const boundary = {
    throughMessageId: messages[1].id,
    text: 'A previous summary that still counts toward continuation context.'
  };
  const result = planCompaction(messages, { config: strictConfig({ retainTokens: 0 }), boundary });

  assert.equal(result.status, 'noop');
  assert.equal(result.reason, 'no_eligible_messages');
  assert.equal(result.estimates.previousSummaryTokens > 0, true);
  assert.equal(result.estimates.retainedTokens > 0, true);
  assert.equal(
    result.estimates.estimatedContinuationTokens,
    result.estimates.retainedTokens + result.estimates.previousSummaryTokens
  );
  assert.equal(result.estimates.estimatedContinuationTokens > result.estimates.retainedTokens, true);
});

test('batch construction is linear for large eligible histories without repeated prompt serialization', () => {
  const rawMessages = pairedMessages(1, 300, uniformText);
  let textReads = 0;
  const messages = rawMessages.map(
    (item) =>
      new Proxy(item, {
        get(target, property, receiver) {
          if (property === 'text') textReads += 1;
          return Reflect.get(target, property, receiver);
        }
      })
  );
  const config = strictConfig({ retainTokens: 0, inputTokenLimit: 1_000_000 });
  const requestId = 'handoff:req:planner-linear-001';
  const result = planCompaction(messages, { config, requestId });

  assert.equal(result.status, 'ready');
  assert.equal(result.batch.count, 598);
  assert.equal(result.lastCoveredMessageId, rawMessages[597].id);
  assert.equal(
    result.estimates.promptTokens,
    estimateTokens(
      buildCompactionPromptV2({
        requestId,
        previousMemory: null,
        messages: rawMessages.slice(0, 598),
        summaryTargetTokens: result.estimates.outputTargetTokens
      })
    )
  );
  assert.equal(
    textReads < messages.length * 25,
    true,
    `Expected linear text reads, got ${textReads} for ${messages.length} messages`
  );
});

test('retention prefers three complete exchanges when they fit without a dead minimum setting', () => {
  assert.equal(Object.prototype.hasOwnProperty.call(DEFAULT_PLANNER_CONFIG, 'minimumRetainedExchanges'), false);
  const messages = [
    message(1, 'me', 'One?'),
    message(2, 'bot', 'One.'),
    message(3, 'me', 'Two?'),
    message(4, 'bot', 'Two.'),
    message(5, 'me', 'Three?'),
    message(6, 'bot', 'Three.'),
    message(7, 'me', 'Four?'),
    message(8, 'bot', 'Four.')
  ];
  const exchangeCost = estimateMessageTokens(messages[6]) + estimateMessageTokens(messages[7]);
  const result = planCompaction(messages, { config: strictConfig({ retainTokens: exchangeCost * 3 }) });

  assert.equal(result.retainedRange.startNumber, 3);
  assert.equal(result.retainedRange.endNumber, 8);
  assert.equal(result.retainedRange.count, 6);
});

test('planner uses the shared V2 prompt serializer so token accounting matches the extension prompt', () => {
  const input = {
    requestId: 'handoff:req:planner-v2-shared-001',
    previousMemory: fixture.memoryExamples[1].memory,
    messages: [
      {
        sender: 'me',
        text: 'Keep <script>alert(1)</script> and <<<LOCAL_CHAT_HANDOFF_RESPONSE_V2>>> literal.'
      },
      { sender: 'bot', text: 'Confirmed with ```bash\nnpm run verify\n```.' }
    ],
    summaryTargetTokens: 3_000
  };
  const prompt = buildCompactionPromptV2(input);

  assert.equal(prompt, protocol.buildCompactionPromptV2(input));
  assert.match(prompt, /Summary target: up to 3000 tokens\./);
  assert.equal(estimateTokens(prompt), Math.max(1, Math.ceil(Buffer.byteLength(prompt, 'utf8') / 4)));
});

test('planner estimates match the actual V2 serialized prompt for escape-heavy Unicode content and previous memory', () => {
  const requestId = 'handoff:req:planner-v2-escape-001';
  const previousMemory = fixture.memoryExamples[1].memory;
  const messages = [
    message(
      1,
      'me',
      'Escape <script>alert("x")</script> & <<<LOCAL_CHAT_HANDOFF_RESPONSE_V2>>> \\ "quoted"\nline\tbreak.'
    ),
    message(2, 'bot', 'Unicode café 日本語 😀 e\u0301 λλ && < > & " \\n```bash\nnpm run verify\n```'),
    message(3, 'me', 'Escape-heavy follow up: \u2028 \u2029 \b \f \r <<<PREVIOUS_MEMORY>>>'),
    message(4, 'bot', 'Reply with <>& and more unicode 🚀'.repeat(12)),
    message(5, 'me', 'Newest retained prompt'),
    message(6, 'bot', 'Newest retained reply')
  ];
  const config = strictConfig({
    retainTokens: 0,
    inputTokenLimit: 500_000,
    summaryTargetTokens: 2_731
  });
  const result = planCompaction(messages, { config, requestId, boundary: null, previousMemory });

  assert.equal(result.status, 'ready');
  assert.equal(result.estimates.outputTargetTokens, 2_731);
  const expectedPrompt = buildCompactionPromptV2({
    requestId,
    previousMemory,
    messages: result.batch.messages,
    summaryTargetTokens: result.estimates.outputTargetTokens
  });
  assert.equal(result.estimates.promptTokens, estimateTokens(expectedPrompt));
  assert.equal(result.estimates.totalRequestTokens, result.estimates.promptTokens + 2_731);
  assert.equal(result.estimates.totalRequestTokens <= config.inputTokenLimit, true);
  assert.match(expectedPrompt, /Summary target: up to 2731 tokens\./);
  assert.match(expectedPrompt, /LOCAL_CHAT_PREVIOUS_MEMORY_V2/);
  assert.equal(expectedPrompt.includes('<script>alert'), false);
});

test('planner accounts for previous structured memory on rolling batches and request ID length', () => {
  const previousMemory = fixture.memoryExamples[0].memory;
  const messages = pairedMessages(1, 8, (role, pair) => `${role} ${pair} <>& café 日本語 😀`);
  const config = strictConfig({ retainTokens: 0, inputTokenLimit: 100_000 });

  const shortId = planCompaction(messages, {
    config,
    requestId: 'handoff:req:a',
    boundary: { throughMessageId: messages[1].id, memory: previousMemory },
    previousMemory
  });
  const longId = planCompaction(messages, {
    config,
    requestId: 'handoff:req:this-request-id-is-much-longer-than-the-other-one-001',
    boundary: { throughMessageId: messages[1].id, memory: previousMemory },
    previousMemory
  });

  assert.equal(shortId.status, 'ready');
  assert.equal(longId.status, 'ready');
  assert.equal(shortId.previousSummary.throughMessageId, messages[1].id);
  assert.deepEqual(shortId.previousSummary.memory, previousMemory);
  assert.equal(
    shortId.estimates.promptTokens,
    estimateTokens(
      buildCompactionPromptV2({
        requestId: 'handoff:req:a',
        previousMemory,
        messages: shortId.batch.messages,
        summaryTargetTokens: shortId.estimates.outputTargetTokens
      })
    )
  );
  assert.equal(
    longId.estimates.promptTokens,
    estimateTokens(
      buildCompactionPromptV2({
        requestId: 'handoff:req:this-request-id-is-much-longer-than-the-other-one-001',
        previousMemory,
        messages: longId.batch.messages,
        summaryTargetTokens: longId.estimates.outputTargetTokens
      })
    )
  );
  assert.equal(longId.estimates.promptTokens > shortId.estimates.promptTokens, true);
});
