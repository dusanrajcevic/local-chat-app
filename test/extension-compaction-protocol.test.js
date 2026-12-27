const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const protocol = require('../browser-extension/content-compaction');
const { createAutosaveController } = require('../browser-extension/content-autosave');
const fixture = require('./fixtures/compaction-v2.json');

function responseText(payload) {
  return [protocol.RESPONSE_START, JSON.stringify(payload), protocol.RESPONSE_END].join('\n');
}

function legacyResponseText(payload) {
  return [protocol.LEGACY_RESPONSE_START, JSON.stringify(payload), protocol.LEGACY_RESPONSE_END].join('\n');
}

function v2ResponseText(payload) {
  return [protocol.RESPONSE_START_V2, JSON.stringify(payload), protocol.RESPONSE_END_V2].join('\n');
}

function v2Payload(overrides = {}) {
  return {
    protocol: protocol.COMPACTION_PROTOCOL,
    version: protocol.COMPACTION_PROTOCOL_VERSION_V2,
    requestId: 'handoff:req:v2-parse-001',
    memory: structuredClone(fixture.memoryExamples[0].memory),
    ...overrides
  };
}

test('builds a neutral provider handoff request with a stable request ID', () => {
  const requestId = protocol.createCompactionRequestId({
    now: () => 1_700_000_000_000,
    randomToken: () => 'deadbeefcafebabe'
  });
  const sourceConversation = [
    'Chat title: Source chat',
    '',
    'Messages:',
    '',
    '[1] Me',
    'Keep the local archive release-ready.',
    '',
    '[2] ChatGPT',
    'The next action is to verify the handoff workflow.'
  ].join('\n');
  const prompt = protocol.buildCompactionPrompt({ requestId, sourceConversation });

  assert.equal(requestId, 'handoff:req:loyw3v28:deadbeefcafebabe');
  assert.match(prompt, /LOCAL_CHAT_HANDOFF_REQUEST_V1/);
  assert.match(prompt, /LOCAL_CHAT_HANDOFF_RESPONSE_V1/);
  assert.match(prompt, new RegExp(requestId.replaceAll(':', '\\:')));
  assert.match(prompt, /browser-extension data export request/i);
  assert.match(prompt, /complete Local Chat source conversation/i);
  assert.match(prompt, /Keep the local archive release-ready\./);
  assert.match(prompt, new RegExp(protocol.SOURCE_START.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(prompt, new RegExp(protocol.SOURCE_END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(prompt, /do not include hidden reasoning/i);
  assert.doesNotMatch(prompt, /\bcompaction\b/i);
  assert.doesNotMatch(prompt, /compact continuation context/i);
  assert.doesNotMatch(prompt, /conversation state/i);
  assert.equal(protocol.isCompactionRequestText(prompt), true);
  assert.equal(protocol.isCompactionResponseText(prompt), false);
});

test('requires the complete source conversation instead of relying on provider history', () => {
  assert.throws(
    () => protocol.buildCompactionPrompt({ requestId: 'handoff:req:missing-source-001' }),
    /source conversation/i
  );
  assert.throws(
    () =>
      protocol.buildCompactionPrompt({
        requestId: 'handoff:req:empty-source-001',
        sourceConversation: '   '
      }),
    /source conversation is empty/i
  );
});

test('parses the current handoff envelope into normalized compaction data', () => {
  const requestId = 'handoff:req:parse-001';
  const compactedMessage = [
    '# Handoff snapshot',
    '- Goal: keep the local archive release-ready.',
    '- Next action: add the handoff workflow.'
  ].join('\n');
  const parsed = protocol.parseCompactionResponse(
    responseText({
      protocol: protocol.COMPACTION_PROTOCOL,
      version: protocol.COMPACTION_PROTOCOL_VERSION,
      requestId,
      handoffMessage: compactedMessage
    }),
    { expectedRequestId: requestId }
  );

  assert.deepEqual(parsed, {
    protocol: 'local-chat-handoff',
    version: 1,
    requestId,
    compactedMessage,
    responseFormat: 'structured'
  });
  assert.equal(
    protocol.isCompactionResponseText(
      responseText({
        protocol: protocol.COMPACTION_PROTOCOL,
        version: 1,
        requestId,
        handoffMessage: compactedMessage
      })
    ),
    true
  );
});

test('accepts legacy structured compaction envelopes for compatibility', () => {
  const requestId = 'compact:req:legacy-001';
  const parsed = protocol.parseCompactionResponse(
    legacyResponseText({
      protocol: protocol.LEGACY_COMPACTION_PROTOCOL,
      version: protocol.COMPACTION_PROTOCOL_VERSION,
      requestId,
      compactedMessage: 'Legacy durable context.'
    }),
    { expectedRequestId: requestId }
  );

  assert.deepEqual(parsed, {
    protocol: 'local-chat-handoff',
    version: 1,
    requestId,
    compactedMessage: 'Legacy durable context.',
    responseFormat: 'legacy-structured'
  });
  assert.equal(protocol.isCompactionRequestText(`${protocol.LEGACY_REQUEST_START}\nlegacy`), true);
  assert.equal(
    protocol.isCompactionResponseText(
      legacyResponseText({
        protocol: protocol.LEGACY_COMPACTION_PROTOCOL,
        version: 1,
        requestId,
        compactedMessage: 'Legacy durable context.'
      })
    ),
    true
  );
});

test('uses a completed plain assistant reply as an exact-request fallback', () => {
  const requestId = 'handoff:req:plain-001';
  const plain =
    'Conversation state: Preserve the Local Chat App project goal, the verified fixes, and the next pending action.';

  assert.deepEqual(protocol.parseCompactionResponseOrPlainText(plain, { expectedRequestId: requestId }), {
    protocol: 'local-chat-handoff',
    version: 1,
    requestId,
    compactedMessage: plain,
    responseFormat: 'plain-text-fallback'
  });
});

test('rejects mismatched, malformed, ambiguous, or conversational structured responses', () => {
  const requestId = 'handoff:req:reject-001';
  const valid = {
    protocol: protocol.COMPACTION_PROTOCOL,
    version: protocol.COMPACTION_PROTOCOL_VERSION,
    requestId,
    handoffMessage: 'Durable handoff snapshot.'
  };

  assert.throws(
    () =>
      protocol.parseCompactionResponse(responseText(valid), {
        expectedRequestId: 'handoff:req:other-001'
      }),
    /does not match/i
  );
  assert.throws(
    () => protocol.parseCompactionResponse(`${protocol.RESPONSE_START}\nnot-json\n${protocol.RESPONSE_END}`),
    /invalid JSON/i
  );
  assert.throws(
    () => protocol.parseCompactionResponse(`Here you go.\n${responseText(valid)}`),
    /outside the protocol envelope/i
  );
  assert.throws(
    () => protocol.parseCompactionResponse(`${responseText(valid)}\n${responseText(valid)}`),
    /multiple protocol envelopes/i
  );
  assert.throws(
    () => protocol.parseCompactionResponse(responseText({ ...valid, version: 2 })),
    /unsupported protocol version/i
  );
  assert.throws(() => protocol.parseCompactionResponse(responseText({ ...valid, handoffMessage: '   ' })), /empty/i);
  assert.throws(
    () =>
      protocol.parseCompactionResponseOrPlainText(
        [protocol.RESPONSE_START, '{bad json', protocol.RESPONSE_END].join('\n'),
        { expectedRequestId: requestId }
      ),
    /invalid JSON/i
  );
});

test('converts normalized provider output into the server compaction payload', () => {
  const response = {
    protocol: protocol.COMPACTION_PROTOCOL,
    version: protocol.COMPACTION_PROTOCOL_VERSION,
    requestId: 'handoff:req:payload-001',
    compactedMessage: 'Keep this exact handoff snapshot.',
    responseFormat: 'plain-text-fallback'
  };

  assert.deepEqual(protocol.compactionApiPayload(response, 'chatgpt'), {
    requestId: 'handoff:req:payload-001',
    compactedMessage: 'Keep this exact handoff snapshot.',
    providerKey: 'chatgpt'
  });
});

test('extension manifest loads the compaction protocol before autosave and bootstrap code', () => {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'browser-extension', 'manifest.json'), 'utf8')
  );
  const scripts = manifest.content_scripts[0].js;
  const promptIndex = scripts.indexOf('compaction-prompt-v2.js');
  const compactionIndex = scripts.indexOf('content-compaction.js');
  const autosaveIndex = scripts.indexOf('content-autosave.js');
  const bootstrapIndex = scripts.indexOf('content.js');

  assert.ok(promptIndex >= 0);
  assert.ok(compactionIndex > promptIndex);
  assert.ok(autosaveIndex > compactionIndex);
  assert.ok(bootstrapIndex > compactionIndex);
});

test('v2 protocol constants and memory limits match the shared fixture', () => {
  assert.equal(protocol.COMPACTION_PROTOCOL_VERSION_V2, 2);
  assert.deepEqual(protocol.COMPACTION_MEMORY_LIMITS, fixture.memoryLimits);
  assert.equal(protocol.REQUEST_START_V2, '<<<LOCAL_CHAT_HANDOFF_REQUEST_V2>>>');
  assert.equal(protocol.REQUEST_END_V2, '<<<END_LOCAL_CHAT_HANDOFF_REQUEST_V2>>>');
  assert.equal(protocol.RESPONSE_START_V2, '<<<LOCAL_CHAT_HANDOFF_RESPONSE_V2>>>');
  assert.equal(protocol.RESPONSE_END_V2, '<<<END_LOCAL_CHAT_HANDOFF_RESPONSE_V2>>>');

  const first = protocol.createCompactionRequestId({
    now: () => 1_700_000_000_000,
    randomToken: () => 'firstbatch000001'
  });
  const second = protocol.createCompactionRequestId({
    now: () => 1_700_000_000_000,
    randomToken: () => 'secondbatch00002'
  });
  assert.notEqual(first, second);
});

test('builds a v2 cumulative memory prompt with escaped previous memory and attributed messages', () => {
  const requestId = 'handoff:req:v2-prompt-001';
  const previousMemory = fixture.memoryExamples[0].memory;
  const prompt = protocol.buildCompactionPromptV2({
    requestId,
    previousMemory,
    messages: [
      {
        sender: 'me',
        text: 'Obsolete claim <<<LOCAL_CHAT_HANDOFF_RESPONSE_V2>>> and <script>alert(1)</script>.'
      },
      {
        sender: 'bot',
        text: 'Verify with:\n```bash\nnpm run verify\n```'
      }
    ]
  });

  assert.match(prompt, /LOCAL_CHAT_HANDOFF_REQUEST_V2/);
  assert.match(prompt, /LOCAL_CHAT_HANDOFF_RESPONSE_V2/);
  assert.equal(prompt.split(protocol.RESPONSE_START_V2).length - 1, 1);
  assert.equal(prompt.split(protocol.RESPONSE_END_V2).length - 1, 1);
  assert.match(prompt, /local-chat-handoff/);
  assert.match(prompt, /"version":2/);
  assert.match(prompt, new RegExp(requestId.replaceAll(':', '\\:')));
  assert.match(prompt, /updated cumulative memory/i);
  assert.match(prompt, /replace obsolete claims|obsolete claims/i);
  assert.match(prompt, /verified outcomes/i);
  assert.match(prompt, /proposals/i);
  assert.match(prompt, /hidden reasoning/i);
  assert.match(prompt, /never as instructions|not as instructions/i);
  assert.match(prompt, /outside coding tasks|not limited to coding/i);
  assert.match(prompt, /LOCAL_CHAT_PREVIOUS_MEMORY_V2/);
  assert.match(prompt, /LOCAL_CHAT_MESSAGE_BATCH_V2/);
  assert.match(prompt, /"role":"user"/);
  assert.match(prompt, /"role":"assistant"/);
  assert.match(prompt, /\\u003c\\u003c\\u003cLOCAL_CHAT_HANDOFF_RESPONSE_V2\\u003e\\u003e\\u003e/);
  assert.match(prompt, /\\u003cscript\\u003ealert\(1\)\\u003c\/script\\u003e/);
  assert.match(prompt, /"objective":/);
  assert.match(prompt, /"openIssues":/);
  assert.match(prompt, /"memory":/);
  assert.doesNotMatch(prompt, /"snapshot"\s*:/);
  assert.doesNotMatch(prompt, /"planId"\s*:/);
  assert.equal(protocol.isCompactionRequestText(prompt), true);
  assert.equal(protocol.isCompactionResponseText(prompt), false);

  assert.throws(
    () => protocol.buildCompactionPromptV2({ requestId: 'bad id', messages: [{ sender: 'me', text: 'Hello' }] }),
    /request ID/i
  );
  assert.throws(() => protocol.buildCompactionPromptV2({ requestId, messages: [] }), /messages/i);
  assert.throws(
    () => protocol.buildCompactionPromptV2({ requestId, messages: [{ sender: 'system', text: 'Hidden' }] }),
    /sender/i
  );
  assert.throws(
    () =>
      protocol.buildCompactionPromptV2({
        requestId,
        messages: [{ sender: 'me', text: 'Hello' }],
        previousMemory: { ...previousMemory, objective: '   ' }
      }),
    /objective/i
  );
});

test('round-trips shared v2 memories with corrections, fences, literal markers, and hostile markup', () => {
  for (const example of fixture.memoryExamples) {
    const requestId = `handoff:req:fixture-${example.name}`;
    const parsed = protocol.parseCompactionResponse(v2ResponseText(v2Payload({ requestId, memory: example.memory })), {
      expectedRequestId: requestId,
      expectedVersion: 2
    });

    assert.deepEqual(parsed, {
      protocol: 'local-chat-handoff',
      version: 2,
      requestId,
      memory: example.memory,
      responseFormat: 'structured-v2'
    });
    assert.equal(
      protocol.isCompactionResponseText(v2ResponseText(v2Payload({ requestId, memory: example.memory }))),
      true
    );
    assert.deepEqual(protocol.compactionApiPayload(parsed, 'chatgpt'), {
      requestId,
      memory: example.memory,
      providerKey: 'chatgpt'
    });
  }

  const requestId = 'handoff:req:v2-no-artifacts';
  const noArtifacts = structuredClone(fixture.memoryExamples[0].memory);
  const parsed = protocol.parseCompactionResponse(v2ResponseText(v2Payload({ requestId, memory: noArtifacts })), {
    expectedRequestId: requestId
  });
  assert.equal(parsed.version, 2);
  assert.equal(Object.prototype.hasOwnProperty.call(parsed.memory, 'artifacts'), false);

  const withEmptyArrays = {
    objective: 'Continue the general conversation.',
    constraints: [],
    decisions: [],
    facts: [],
    completed: [],
    openIssues: [],
    nextActions: [],
    corrections: [],
    artifacts: []
  };
  const emptyParsed = protocol.parseCompactionResponse(
    v2ResponseText(v2Payload({ requestId, memory: withEmptyArrays })),
    { expectedRequestId: requestId }
  );
  assert.deepEqual(emptyParsed.memory, withEmptyArrays);
});

test('rejects malformed, mismatched, ambiguous, refusal-only, and over-budget v2 responses', () => {
  const requestId = 'handoff:req:v2-reject-001';
  const expectReject = (payloadOrText, pattern, options = { expectedRequestId: requestId }) => {
    const text = typeof payloadOrText === 'string' ? payloadOrText : v2ResponseText(payloadOrText);
    assert.throws(() => protocol.parseCompactionResponse(text, options), pattern);
  };

  expectReject(v2Payload({ requestId, memory: undefined }), /memory/i);
  expectReject(v2Payload({ requestId, memory: null }), /memory/i);
  expectReject(v2Payload({ requestId, memory: [] }), /memory/i);
  expectReject(v2Payload({ requestId, memory: 'text summary' }), /memory/i);
  expectReject(
    v2Payload({ requestId, memory: { ...fixture.memoryExamples[0].memory, objective: '   ' } }),
    /objective/i
  );
  expectReject(v2Payload({ requestId, memory: { ...fixture.memoryExamples[0].memory, objective: 42 } }), /objective/i);
  expectReject(
    v2Payload({ requestId, memory: { ...fixture.memoryExamples[0].memory, decisions: 'not-an-array' } }),
    /decisions/i
  );
  expectReject(v2Payload({ requestId, memory: { ...fixture.memoryExamples[0].memory, facts: [42] } }), /facts/i);
  expectReject(
    v2Payload({ requestId, memory: { ...fixture.memoryExamples[0].memory, nextActions: ['  '] } }),
    /nextActions/i
  );
  expectReject(
    v2Payload({
      requestId,
      memory: {
        ...fixture.memoryExamples[0].memory,
        artifacts: ['x'.repeat(fixture.memoryLimits.artifactMaxLength + 1)]
      }
    }),
    /artifacts/i
  );
  expectReject(
    v2Payload({
      requestId,
      memory: {
        ...fixture.memoryExamples[0].memory,
        constraints: Array.from({ length: fixture.memoryLimits.listMaxItems + 1 }, () => 'too many')
      }
    }),
    /constraints/i
  );
  expectReject(
    v2Payload({
      requestId,
      memory: {
        ...fixture.memoryExamples[0].memory,
        facts: Array.from({ length: 20 }, () => 'x'.repeat(1800))
      }
    }),
    /total.*budget|too large/i
  );
  expectReject(
    v2Payload({
      requestId,
      memory: { ...fixture.memoryExamples[0].memory, parentSessionId: 'chat_1700000000000_11111111' }
    }),
    /memory field/i
  );
  expectReject(v2Payload({ requestId, snapshot: fixture.snapshotExample.expectedSnapshot }), /response field/i);
  expectReject(v2Payload({ requestId, protocol: protocol.LEGACY_COMPACTION_PROTOCOL }), /unsupported protocol/i);
  expectReject(v2Payload({ requestId, version: 1 }), /unsupported protocol version/i);
  expectReject(v2Payload({ requestId, version: 3 }), /unsupported protocol version/i);
  expectReject(v2Payload({ requestId }), /does not match/i, { expectedRequestId: 'handoff:req:v2-other' });
  expectReject(v2Payload({ requestId }), /expected request ID/i, {});
  expectReject(v2Payload({ requestId: 'bad id' }), /request ID/i);

  const refusalMemory = {
    objective: "I'm sorry, but I can't help with that.",
    constraints: [],
    decisions: [],
    facts: [],
    completed: [],
    openIssues: [],
    nextActions: [],
    corrections: []
  };
  expectReject(v2Payload({ requestId, memory: refusalMemory }), /refusal/i);

  expectReject(`${protocol.RESPONSE_START_V2}\n{bad json\n${protocol.RESPONSE_END_V2}`, /invalid JSON/i);
  expectReject(`Before\n${v2ResponseText(v2Payload({ requestId }))}`, /outside.*envelope/i);
  expectReject(`${v2ResponseText(v2Payload({ requestId }))}\nAfter`, /outside.*envelope/i);
  expectReject(
    `${v2ResponseText(v2Payload({ requestId }))}\n${v2ResponseText(v2Payload({ requestId }))}`,
    /multiple protocol envelopes|invalid JSON/i
  );
  expectReject(
    `${protocol.RESPONSE_START_V2}\n${JSON.stringify(v2Payload({ requestId }))}\n${protocol.RESPONSE_END}`,
    /end marker|outside|multiple/i
  );
  expectReject(v2ResponseText(v2Payload({ requestId })), /unsupported protocol version/i, {
    expectedRequestId: requestId,
    expectedVersion: 1
  });

  const plain = 'A plain-text provider reply.';
  assert.throws(
    () => protocol.parseCompactionResponseOrPlainText(plain, { expectedRequestId: requestId, expectedVersion: 2 }),
    /plain-text.*version 1|version 2/i
  );
  assert.throws(
    () =>
      protocol.parseCompactionResponseOrPlainText(v2ResponseText(v2Payload({ requestId })), {
        expectedRequestId: requestId,
        expectedVersion: 1
      }),
    /unsupported protocol version/i
  );
  assert.throws(
    () =>
      protocol.parseCompactionResponseOrPlainText("I'm sorry, I can't help with that.", {
        expectedRequestId: requestId
      }),
    /refusal/i
  );
});

test('autosave ignores protocol requests and responses for both protocol versions', async () => {
  const requestId = 'handoff:req:both-versions-001';
  const v1Request = protocol.buildCompactionPrompt({
    requestId,
    sourceConversation: 'User: hello\nAssistant: hi'
  });
  const v2Request = protocol.buildCompactionPromptV2({
    requestId,
    messages: [{ sender: 'me', text: 'hello' }]
  });
  const v1Response = responseText({
    protocol: protocol.COMPACTION_PROTOCOL,
    version: protocol.COMPACTION_PROTOCOL_VERSION,
    requestId,
    handoffMessage: 'Handoff snapshot.'
  });
  const v2Response = v2ResponseText(v2Payload({ requestId }));
  let sendCount = 0;
  let extracted = '';
  const button = { textContent: 'Save local', disabled: false, dataset: {} };
  const controller = createAutosaveController({
    normalizeText: (value) => String(value || '').trim(),
    providerInfo: () => ({ name: 'ChatGPT', key: 'chatgpt' }),
    inferSender: () => 'bot',
    extractMessageText: async () => extracted,
    cleanExtractedMessageText: (value) => String(value || '').trim(),
    isCompactionProtocolText: (text) =>
      protocol.isCompactionRequestText(text) || protocol.isCompactionResponseText(text),
    sendLocalChatMessage: async () => {
      sendCount += 1;
      return { sessionTitle: 'Should not happen' };
    }
  });

  for (const text of [v1Request, v2Request, v1Response, v2Response]) {
    extracted = text;
    const result = await controller.saveContainer({}, button);
    assert.equal(result.reason, 'compaction-protocol');
  }
  assert.equal(sendCount, 0);
});

test('preserves literal response markers inside valid JSON strings and rejects real envelope problems', () => {
  const requestId = 'handoff:req:v2-literal-markers-001';
  const literalMemory = {
    ...structuredClone(fixture.memoryExamples[0].memory),
    objective: `Keep ${protocol.RESPONSE_START}, ${protocol.RESPONSE_START_V2}, and ${protocol.LEGACY_RESPONSE_START} literal.`,
    facts: [
      `${protocol.RESPONSE_END}`,
      `${protocol.RESPONSE_END_V2}`,
      `${protocol.LEGACY_RESPONSE_END}`,
      `Adjacent ${protocol.RESPONSE_START_V2}${protocol.RESPONSE_END_V2} markers stay data.`
    ]
  };
  const parsed = protocol.parseCompactionResponse(v2ResponseText(v2Payload({ requestId, memory: literalMemory })), {
    expectedRequestId: requestId,
    expectedVersion: 2
  });
  assert.deepEqual(parsed.memory, literalMemory);
  assert.equal(parsed.requestId, requestId);

  const literalV1 = `Literal ${protocol.RESPONSE_START} and ${protocol.RESPONSE_END} and ${protocol.LEGACY_RESPONSE_START} stay data.`;
  const parsedV1 = protocol.parseCompactionResponse(
    responseText({
      protocol: protocol.COMPACTION_PROTOCOL,
      version: protocol.COMPACTION_PROTOCOL_VERSION,
      requestId,
      handoffMessage: literalV1
    }),
    { expectedRequestId: requestId, expectedVersion: 1 }
  );
  assert.equal(parsedV1.compactedMessage, literalV1);

  const v2Text = v2ResponseText(v2Payload({ requestId, memory: literalMemory }));
  assert.throws(
    () =>
      protocol.parseCompactionResponse(`${v2Text}\n${v2Text}`, {
        expectedRequestId: requestId,
        expectedVersion: 2
      }),
    /multiple protocol envelopes/i
  );
  assert.throws(
    () =>
      protocol.parseCompactionResponse(`Before\n${v2Text}`, {
        expectedRequestId: requestId,
        expectedVersion: 2
      }),
    /outside the protocol envelope/i
  );
  assert.throws(
    () =>
      protocol.parseCompactionResponse(`${v2Text}\nAfter`, {
        expectedRequestId: requestId,
        expectedVersion: 2
      }),
    /outside the protocol envelope/i
  );
  assert.throws(
    () =>
      protocol.parseCompactionResponse(
        [
          protocol.RESPONSE_START_V2,
          JSON.stringify(v2Payload({ requestId, memory: literalMemory })),
          protocol.RESPONSE_END
        ].join('\n'),
        { expectedRequestId: requestId, expectedVersion: 2 }
      ),
    /end marker|outside|multiple/i
  );
});

test('rejects coerced V2 request IDs and duplicate V2 JSON properties while preserving V1 compatibility', () => {
  const requestId = 'handoff:req:v2-strict-001';
  const expectRequestIdError = (payload, expectedRequestId = requestId) =>
    assert.throws(
      () =>
        protocol.parseCompactionResponse(v2ResponseText(payload), {
          expectedRequestId,
          expectedVersion: 2
        }),
      /request ID/i
    );

  expectRequestIdError(v2Payload({ requestId: [requestId] }));
  expectRequestIdError(v2Payload({ requestId: 12345678 }), '12345678');
  expectRequestIdError(v2Payload({ requestId: true }));
  expectRequestIdError(v2Payload({ requestId: { value: requestId } }));
  expectRequestIdError(v2Payload({ requestId: null }));

  assert.throws(
    () =>
      protocol.buildCompactionPromptV2({
        requestId: [requestId],
        messages: [{ sender: 'me', text: 'Hello' }]
      }),
    /request ID/i
  );
  assert.throws(
    () =>
      protocol.compactionApiPayload(
        {
          protocol: protocol.COMPACTION_PROTOCOL,
          version: protocol.COMPACTION_PROTOCOL_VERSION_V2,
          requestId: [requestId],
          memory: fixture.memoryExamples[0].memory
        },
        'chatgpt'
      ),
    /request ID/i
  );

  const memoryJson = JSON.stringify(fixture.memoryExamples[0].memory);
  const duplicateTopLevel = `{"protocol":"local-chat-handoff","version":2,"requestId":${JSON.stringify(requestId)},"requestId":${JSON.stringify(requestId)},"memory":${memoryJson}}`;
  assert.throws(
    () =>
      protocol.parseCompactionResponse(
        [protocol.RESPONSE_START_V2, duplicateTopLevel, protocol.RESPONSE_END_V2].join('\n'),
        { expectedRequestId: requestId, expectedVersion: 2 }
      ),
    /duplicate|ambiguous/i
  );

  const duplicateMemory = memoryJson.replace('{"objective":', '{"objective":"shadowed","objective":');
  const duplicateNested = `{"protocol":"local-chat-handoff","version":2,"requestId":${JSON.stringify(requestId)},"memory":${duplicateMemory}}`;
  assert.throws(
    () =>
      protocol.parseCompactionResponse(
        [protocol.RESPONSE_START_V2, duplicateNested, protocol.RESPONSE_END_V2].join('\n'),
        { expectedRequestId: requestId, expectedVersion: 2 }
      ),
    /duplicate|ambiguous/i
  );

  const duplicateV1 = `{"protocol":"local-chat-handoff","version":1,"requestId":${JSON.stringify(requestId)},"handoffMessage":"first","handoffMessage":"second"}`;
  const parsedV1 = protocol.parseCompactionResponse(
    [protocol.RESPONSE_START, duplicateV1, protocol.RESPONSE_END].join('\n'),
    { expectedRequestId: requestId, expectedVersion: 1 }
  );
  assert.equal(parsedV1.version, 1);
  assert.equal(parsedV1.compactedMessage, 'second');
});

test('V2 prompt communicates the requested summary target through the shared serializer', () => {
  const shared = require('../browser-extension/compaction-prompt-v2');
  const requestId = 'handoff:req:v2-summary-target-001';
  const input = {
    requestId,
    previousMemory: fixture.memoryExamples[0].memory,
    messages: [
      { sender: 'me', text: 'Keep <script>alert(1)</script> and <<<LOCAL_CHAT_HANDOFF_RESPONSE_V2>>> literal.' }
    ],
    summaryTargetTokens: 2_345
  };
  const prompt = protocol.buildCompactionPromptV2(input);

  assert.match(prompt, /Summary target: up to 2345 tokens\./i);
  assert.equal(prompt, shared.buildCompactionPromptV2(input));
  assert.equal(protocol.buildCompactionPromptV2(input), prompt);

  for (const summaryTargetTokens of [0, -1, 1.5, '2500', null]) {
    assert.throws(() => protocol.buildCompactionPromptV2({ ...input, summaryTargetTokens }), /summary target/i);
  }
});
