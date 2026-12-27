const test = require('node:test');
const assert = require('node:assert/strict');

const fixture = require('./fixtures/compaction-v2.json');
const { CURRENT_SESSION_SCHEMA_VERSION, validateSessionRecord } = require('../src/server/storage/record-validation');
const {
  COMPACTION_MEMORY_LIMITS,
  COMPACTION_MEMORY_VERSION,
  COMPACTION_SECTION_FIELDS,
  COMPACTION_SNAPSHOT_VERSION,
  bindCompactionRequestToPlan,
  computeCoveredMessagesDigest,
  createCompactionSnapshot,
  renderCompactionMemoryMarkdown,
  serializeCoveredMessagesForDigest,
  validateCompactionMemory,
  validateCompactionSnapshot
} = require('../src/server/services/compaction-contract');

const NOW = '2026-08-04T09:00:00.000Z';
const PARENT_ID = 'chat_1700000000000_11111111';
const CHILD_ID = 'chat_1700000000009_feedface';

function memoryInput(overrides = {}) {
  return {
    ...structuredClone(fixture.memoryExamples[0].memory),
    ...overrides
  };
}

function validV2Compaction(overrides = {}) {
  const example = fixture.memoryExamples[1];
  const snapshot = fixture.snapshotExample.expectedSnapshot;
  return {
    version: 2,
    text: example.markdown,
    memory: structuredClone(example.memory),
    snapshot: structuredClone(snapshot),
    requestId: 'handoff:req:v2-record-001',
    createdAt: NOW,
    providerKey: 'chatgpt',
    sourceMessageCount: snapshot.coveredMessageCount,
    throughMessageId: snapshot.lastCoveredMessageId,
    ...overrides
  };
}

function validV2CompactedSession(overrides = {}) {
  return {
    schemaVersion: CURRENT_SESSION_SCHEMA_VERSION,
    id: CHILD_ID,
    title: 'Contract session (compacted)',
    aiName: 'ChatGPT',
    createdAt: NOW,
    updatedAt: NOW,
    pinnedFolderId: null,
    kind: 'compacted',
    parentSessionId: PARENT_ID,
    compaction: validV2Compaction(),
    messages: [],
    ...overrides
  };
}

test('server memory contract matches shared v2 fixture limits and versions', () => {
  assert.deepEqual(COMPACTION_MEMORY_LIMITS, fixture.memoryLimits);
  assert.equal(COMPACTION_MEMORY_VERSION, 2);
  assert.equal(COMPACTION_SNAPSHOT_VERSION, 1);
  assert.deepEqual(COMPACTION_SECTION_FIELDS, [
    'constraints',
    'decisions',
    'facts',
    'completed',
    'openIssues',
    'nextActions',
    'corrections'
  ]);
});

test('validates shared general and engineering memories and renders deterministic Markdown', () => {
  for (const example of fixture.memoryExamples) {
    const normalized = validateCompactionMemory(example.memory);
    assert.deepEqual(normalized, example.memory);
    assert.equal(renderCompactionMemoryMarkdown(normalized), example.markdown);
    assert.equal(renderCompactionMemoryMarkdown(example.memory), example.markdown);
  }
});

test('renders deterministic Markdown while omitting empty headings and preserving literal content', () => {
  const onlyObjective = {
    objective: 'Keep  <script>alert(1)</script>  literal.',
    constraints: [],
    decisions: [],
    facts: [],
    completed: [],
    openIssues: [],
    nextActions: [],
    corrections: []
  };
  assert.equal(validateCompactionMemory(onlyObjective).objective, 'Keep  <script>alert(1)</script>  literal.');
  assert.equal(
    renderCompactionMemoryMarkdown(onlyObjective),
    '## Objective\n\nKeep  <script>alert(1)</script>  literal.'
  );

  const withArtifactsOnly = {
    ...onlyObjective,
    objective: 'Ship safely.',
    artifacts: ['<<<LOCAL_CHAT_HANDOFF_REQUEST_V2>>>', '```bash\nnpm run verify\n```']
  };
  assert.equal(
    renderCompactionMemoryMarkdown(withArtifactsOnly),
    [
      '## Objective',
      '',
      'Ship safely.',
      '',
      '## Artifacts',
      '',
      '- <<<LOCAL_CHAT_HANDOFF_REQUEST_V2>>>',
      '- ```bash',
      '  npm run verify',
      '  ```'
    ].join('\n')
  );

  const withoutArtifacts = validateCompactionMemory(memoryInput());
  assert.equal(Object.prototype.hasOwnProperty.call(withoutArtifacts, 'artifacts'), false);
  assert.equal(renderCompactionMemoryMarkdown(withoutArtifacts).includes('## Artifacts'), false);
});

test('rejects malformed, oversized, extra-field, and refusal-only memories', () => {
  assert.throws(() => validateCompactionMemory(null), /memory must be an object/i);
  assert.throws(() => validateCompactionMemory([]), /memory must be an object/i);
  assert.throws(
    () => validateCompactionMemory(memoryInput({ objective: '' })),
    /objective must be a non-empty string/i
  );
  assert.throws(
    () => validateCompactionMemory(memoryInput({ objective: '   ' })),
    /objective must be a non-empty string/i
  );
  assert.throws(
    () => validateCompactionMemory(memoryInput({ objective: 42 })),
    /objective must be a non-empty string/i
  );
  assert.throws(
    () => validateCompactionMemory(memoryInput({ objective: 'x'.repeat(fixture.memoryLimits.objectiveMaxLength + 1) })),
    /objective.*too long/i
  );

  for (const field of COMPACTION_SECTION_FIELDS) {
    const missing = memoryInput();
    delete missing[field];
    assert.throws(() => validateCompactionMemory(missing), new RegExp(`${field} must be an array`, 'i'));

    assert.throws(
      () => validateCompactionMemory(memoryInput({ [field]: 'not-an-array' })),
      new RegExp(`${field} must be an array`, 'i')
    );
    assert.throws(
      () => validateCompactionMemory(memoryInput({ [field]: [42] })),
      new RegExp(`${field}\\[0\\].*string`, 'i')
    );
    assert.throws(
      () => validateCompactionMemory(memoryInput({ [field]: ['  '] })),
      new RegExp(`${field}\\[0\\].*non-empty`, 'i')
    );
    assert.throws(
      () => validateCompactionMemory(memoryInput({ [field]: ['x'.repeat(fixture.memoryLimits.itemMaxLength + 1)] })),
      new RegExp(`${field}\\[0\\].*too long`, 'i')
    );
    assert.throws(
      () =>
        validateCompactionMemory(
          memoryInput({ [field]: Array.from({ length: fixture.memoryLimits.listMaxItems + 1 }, () => 'item') })
        ),
      new RegExp(`${field}.*too many`, 'i')
    );
  }

  assert.throws(
    () => validateCompactionMemory(memoryInput({ artifacts: 'not-an-array' })),
    /artifacts must be an array/i
  );
  assert.throws(() => validateCompactionMemory(memoryInput({ artifacts: ['  '] })), /artifacts\[0\].*non-empty/i);
  assert.throws(
    () =>
      validateCompactionMemory(
        memoryInput({
          artifacts: Array.from({ length: fixture.memoryLimits.artifactsMaxItems + 1 }, () => 'path')
        })
      ),
    /artifacts.*too many/i
  );
  assert.throws(
    () =>
      validateCompactionMemory(memoryInput({ artifacts: ['x'.repeat(fixture.memoryLimits.artifactMaxLength + 1)] })),
    /artifacts\[0\].*too long/i
  );
  assert.throws(
    () =>
      validateCompactionMemory(
        memoryInput({
          facts: Array.from({ length: 20 }, () => 'x'.repeat(1800)),
          constraints: []
        })
      ),
    /total.*budget|too large/i
  );

  assert.throws(
    () => validateCompactionMemory({ ...memoryInput(), parentSessionId: PARENT_ID }),
    /unsupported memory field/i
  );
  assert.throws(
    () => validateCompactionMemory({ ...memoryInput(), snapshot: fixture.snapshotExample.expectedSnapshot }),
    /unsupported memory field/i
  );
  assert.throws(
    () => validateCompactionMemory(memoryInput({ planId: 'plan:1700000000000:deadbeef' })),
    /unsupported memory field/i
  );

  for (const refusal of [
    "I'm sorry, but I can't help with that.",
    'I’m sorry, I can’t assist with that request.',
    'I cannot summarize this conversation.',
    "As an AI language model, I won't comply with that request."
  ]) {
    assert.throws(
      () =>
        validateCompactionMemory({
          objective: refusal,
          constraints: [],
          decisions: [],
          facts: [],
          completed: [],
          openIssues: [],
          nextActions: [],
          corrections: []
        }),
      /refusal/i
    );
  }
});

test('creates and validates canonical snapshots with deterministic digests', () => {
  const example = fixture.snapshotExample;
  const snapshot = createCompactionSnapshot({
    parentSessionId: example.parentSessionId,
    baseChildRevision: example.baseChildRevision,
    messages: example.messages,
    coveredMessageCount: example.coveredMessageCount,
    plannedCutoff: example.plannedCutoff
  });

  assert.deepEqual(snapshot, example.expectedSnapshot);
  assert.equal(validateCompactionSnapshot(snapshot), snapshot);
  assert.equal(validateCompactionSnapshot(snapshot, { messages: example.messages }), snapshot);
  assert.equal(
    serializeCoveredMessagesForDigest(example.messages.slice(0, example.coveredMessageCount)),
    JSON.stringify(example.canonicalCoveredMessages)
  );
  assert.equal(
    computeCoveredMessagesDigest(example.messages.slice(0, example.coveredMessageCount)),
    example.expectedSnapshot.coveredDigest
  );
  assert.notEqual(
    computeCoveredMessagesDigest(
      example.messages
        .slice(0, example.coveredMessageCount)
        .map((message, index) => (index === 1 ? { ...message, sender: 'me' } : message))
    ),
    example.expectedSnapshot.coveredDigest
  );
  assert.notEqual(
    computeCoveredMessagesDigest(
      example.messages
        .slice(0, example.coveredMessageCount)
        .map((message, index) => (index === 0 ? { ...message, text: `${message.text} changed` } : message))
    ),
    example.expectedSnapshot.coveredDigest
  );
});

test('snapshot validation rejects malformed fields, mismatches, and unsupported versions', () => {
  const example = fixture.snapshotExample;
  const valid = example.expectedSnapshot;
  assert.throws(() => validateCompactionSnapshot(null), /snapshot must be an object/i);
  assert.throws(() => validateCompactionSnapshot({ ...valid, version: 2 }), /unsupported snapshot version/i);
  assert.throws(() => validateCompactionSnapshot({ ...valid, parentSessionId: '../parent' }), /parentSessionId/i);
  assert.throws(
    () => validateCompactionSnapshot({ ...valid, baseChildRevision: 'bad revision' }),
    /baseChildRevision/i
  );
  assert.throws(() => validateCompactionSnapshot({ ...valid, coveredMessageCount: 0 }), /coveredMessageCount/i);
  assert.throws(
    () => validateCompactionSnapshot({ ...valid, lastCoveredMessageId: '../message' }),
    /lastCoveredMessageId/i
  );
  assert.throws(() => validateCompactionSnapshot({ ...valid, coveredDigest: 'sha256:not-a-digest' }), /coveredDigest/i);
  assert.throws(
    () =>
      validateCompactionSnapshot({
        ...valid,
        plannedCutoff: { messageCount: 3, lastMessageId: valid.lastCoveredMessageId }
      }),
    /plannedCutoff\.messageCount/i
  );
  assert.throws(
    () =>
      validateCompactionSnapshot({
        ...valid,
        plannedCutoff: { ...valid.plannedCutoff, lastMessageId: '../tail' }
      }),
    /plannedCutoff\.lastMessageId/i
  );
  assert.throws(() => validateCompactionSnapshot({ ...valid, unexpected: true }), /unsupported snapshot field/i);
  assert.throws(
    () =>
      validateCompactionSnapshot(
        { ...valid, coveredDigest: `sha256:${'0'.repeat(64)}` },
        { messages: example.messages }
      ),
    /digest.*does not match/i
  );
  assert.throws(
    () => validateCompactionSnapshot(valid, { messages: example.messages.slice(0, 3) }),
    /coveredMessageCount|messages/i
  );
  assert.throws(
    () =>
      validateCompactionSnapshot(
        { ...valid, plannedCutoff: { ...valid.plannedCutoff, lastMessageId: example.messages[3].id } },
        { messages: example.messages }
      ),
    /plannedCutoff.*does not match/i
  );

  const revision = createCompactionSnapshot({
    parentSessionId: example.parentSessionId,
    baseChildRevision: 'child:revision-001',
    messages: example.messages,
    coveredMessageCount: example.coveredMessageCount,
    plannedCutoff: example.plannedCutoff
  });
  assert.equal(revision.baseChildRevision, 'child:revision-001');

  const defaulted = createCompactionSnapshot({
    parentSessionId: example.parentSessionId,
    messages: example.messages,
    coveredMessageCount: example.coveredMessageCount
  });
  assert.deepEqual(defaulted.plannedCutoff, {
    messageCount: example.messages.length,
    lastMessageId: example.messages.at(-1).id
  });
});

test('plan binding validates plan and request IDs without exposing snapshot fields in model memory', () => {
  const snapshot = fixture.snapshotExample.expectedSnapshot;
  const binding = bindCompactionRequestToPlan({
    planId: 'plan:1700000000000:deadbeef',
    requestId: 'handoff:req:binding-001',
    snapshot
  });
  assert.equal(binding.planId, 'plan:1700000000000:deadbeef');
  assert.equal(binding.requestId, 'handoff:req:binding-001');
  assert.deepEqual(binding.snapshot, snapshot);
  assert.equal(Object.isFrozen(binding), true);

  assert.throws(
    () => bindCompactionRequestToPlan({ planId: 'bad id', requestId: 'handoff:req:binding-001', snapshot }),
    /plan ID/i
  );
  assert.throws(
    () => bindCompactionRequestToPlan({ planId: 'plan:1700000000000:deadbeef', requestId: 'bad id', snapshot }),
    /request ID/i
  );
  assert.throws(
    () =>
      bindCompactionRequestToPlan({
        planId: 'plan:1700000000000:deadbeef',
        requestId: 'handoff:req:binding-001',
        snapshot: { ...snapshot, version: 9 }
      }),
    /snapshot version/i
  );
});

test('record validation accepts v1 reads and well-formed v2 compaction records', () => {
  const legacy = validV2CompactedSession({
    compaction: {
      text: 'Legacy compacted context.',
      requestId: 'compact:request-0001',
      createdAt: NOW,
      providerKey: 'chatgpt',
      sourceMessageCount: 1,
      throughMessageId: 'msg_1700000000001_aaaaaaaa'
    }
  });
  assert.equal(validateSessionRecord(legacy, CHILD_ID), legacy);

  const v2 = validV2CompactedSession();
  assert.equal(validateSessionRecord(v2, CHILD_ID), v2);
});

test('record validation fails closed on tampered or inconsistent v2 compaction data', () => {
  const badVersion = validV2CompactedSession();
  badVersion.compaction.version = 3;
  assert.throws(() => validateSessionRecord(badVersion, CHILD_ID), /unsupported compaction version/i);

  const legacyWithV2Fields = validV2CompactedSession();
  delete legacyWithV2Fields.compaction.version;
  assert.throws(() => validateSessionRecord(legacyWithV2Fields, CHILD_ID), /legacy compaction/i);

  const badMemory = validV2CompactedSession();
  badMemory.compaction.memory.parentSessionId = PARENT_ID;
  assert.throws(() => validateSessionRecord(badMemory, CHILD_ID), /unsupported memory field/i);

  const badText = validV2CompactedSession();
  badText.compaction.text = 'Tampered text that is not derived from memory.';
  assert.throws(() => validateSessionRecord(badText, CHILD_ID), /compaction\.text.*does not match/i);

  const badSnapshot = validV2CompactedSession();
  badSnapshot.compaction.snapshot.coveredDigest = 'sha256:not-a-digest';
  assert.throws(() => validateSessionRecord(badSnapshot, CHILD_ID), /digest|snapshot/i);

  const wrongParent = validV2CompactedSession();
  wrongParent.compaction.snapshot.parentSessionId = 'chat_1700000000001_22222222';
  assert.throws(() => validateSessionRecord(wrongParent, CHILD_ID), /snapshot.*parent/i);

  const wrongCount = validV2CompactedSession();
  wrongCount.compaction.sourceMessageCount = 5;
  assert.throws(() => validateSessionRecord(wrongCount, CHILD_ID), /sourceMessageCount.*snapshot/i);

  const wrongThrough = validV2CompactedSession();
  wrongThrough.compaction.throughMessageId = 'msg_1700000000005_eeeeeeee';
  assert.throws(() => validateSessionRecord(wrongThrough, CHILD_ID), /throughMessageId.*snapshot/i);

  const missingSnapshot = validV2CompactedSession();
  delete missingSnapshot.compaction.snapshot;
  assert.throws(() => validateSessionRecord(missingSnapshot, CHILD_ID), /snapshot must be an object/i);

  const missingMemory = validV2CompactedSession();
  delete missingMemory.compaction.memory;
  assert.throws(() => validateSessionRecord(missingMemory, CHILD_ID), /memory must be an object/i);
});

test('bindCompactionRequestToPlan defensively copies and deeply freezes the validated snapshot', () => {
  const input = structuredClone(fixture.snapshotExample.expectedSnapshot);
  const binding = bindCompactionRequestToPlan({
    planId: 'plan:1700000000000:deadbeef',
    requestId: 'handoff:req:binding-copy-001',
    snapshot: input
  });

  assert.notEqual(binding.snapshot, input);
  assert.notEqual(binding.snapshot.plannedCutoff, input.plannedCutoff);
  assert.equal(Object.isFrozen(binding), true);
  assert.equal(Object.isFrozen(binding.snapshot), true);
  assert.equal(Object.isFrozen(binding.snapshot.plannedCutoff), true);

  input.parentSessionId = 'chat_1700000000001_22222222';
  input.baseChildRevision = 'child:mutated';
  input.coveredMessageCount = 99;
  input.coveredDigest = `sha256:${'0'.repeat(64)}`;
  input.plannedCutoff.messageCount = 999;
  input.plannedCutoff.lastMessageId = 'msg_1700000000099_ffffffff';

  assert.deepEqual(binding.snapshot, fixture.snapshotExample.expectedSnapshot);
  assert.equal(binding.snapshot.parentSessionId, fixture.snapshotExample.parentSessionId);
  assert.equal(binding.snapshot.plannedCutoff.messageCount, fixture.snapshotExample.plannedCutoff.messageCount);

  binding.snapshot.parentSessionId = 'chat_1700000000002_33333333';
  binding.snapshot.coveredDigest = `sha256:${'0'.repeat(64)}`;
  binding.snapshot.plannedCutoff.messageCount = 888;
  binding.snapshot.plannedCutoff.lastMessageId = 'msg_1700000000099_ffffffff';

  assert.deepEqual(binding.snapshot, fixture.snapshotExample.expectedSnapshot);
  assert.equal(input.parentSessionId, 'chat_1700000000001_22222222');
});
