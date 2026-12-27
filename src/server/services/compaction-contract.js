const nodeCrypto = require('node:crypto');
const { SESSION_ID_PATTERN, MESSAGE_ID_PATTERN, COMPACTION_REQUEST_ID_PATTERN } = require('../config');

const COMPACTION_MEMORY_VERSION = 2;
const COMPACTION_SNAPSHOT_VERSION = 1;
const COMPACTION_PLAN_ID_PATTERN = /^plan:[a-zA-Z0-9._:-]{8,160}$/;
const BASE_CHILD_REVISION_PATTERN = /^[a-zA-Z0-9._:-]{1,200}$/;
const DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;

const COMPACTION_SECTION_FIELDS = Object.freeze([
  'constraints',
  'decisions',
  'facts',
  'completed',
  'openIssues',
  'nextActions',
  'corrections'
]);

const COMPACTION_MEMORY_LIMITS = Object.freeze({
  objectiveMaxLength: 4_000,
  listMaxItems: 100,
  itemMaxLength: 2_000,
  artifactsMaxItems: 50,
  artifactMaxLength: 1_000,
  totalMaxLength: 32_000
});

const SECTION_HEADINGS = Object.freeze([
  ['constraints', 'Constraints'],
  ['decisions', 'Decisions'],
  ['facts', 'Facts'],
  ['completed', 'Completed'],
  ['openIssues', 'Open issues'],
  ['nextActions', 'Next actions'],
  ['corrections', 'Corrections']
]);

const SNAPSHOT_FIELDS = new Set([
  'version',
  'parentSessionId',
  'baseChildRevision',
  'coveredMessageCount',
  'lastCoveredMessageId',
  'coveredDigest',
  'plannedCutoff'
]);
const PLANNED_CUTOFF_FIELDS = new Set(['messageCount', 'lastMessageId']);

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function normalizeRequiredText(value, label, maxLength) {
  if (typeof value !== 'string') {
    throw new TypeError(`${label} must be a non-empty string.`);
  }
  const trimmed = value.trim();
  if (!trimmed) throw new TypeError(`${label} must be a non-empty string.`);
  if (trimmed.length > maxLength) {
    throw new RangeError(`${label} is too long (maximum ${maxLength} characters).`);
  }
  return trimmed;
}

function isObviousRefusalText(text) {
  const normalized = String(text || '')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized || normalized.length > 700) return false;

  return [
    /^(?:(?:i(?:'m| am)?\s+)?(?:sorry|afraid)|i apologi[sz]e)(?:,\s*(?:but\s+)?|\s+but\s+)?(?:i\s+)?(?:can(?:not|'t)|won't|will not|am unable to|must (?:decline|refuse))\s+(?:help|assist|provide|create|summarize|comply|fulfill|generate|answer|continue|do\s+(?:that|this)|with\s+(?:that|this|your request))/i,
    /^(?:i\s+)?(?:can(?:not|'t)|won't|will not|am unable to|must (?:decline|refuse))\s+(?:help|assist|provide|create|summarize|comply|fulfill|generate|answer|continue|do\s+(?:that|this)|with\s+(?:that|this|your request))/i,
    /^as an ai(?:\s+language\s+model)?\b.{0,160}\b(?:can(?:not|'t)|won't|will not|unable|decline|refuse|comply)\b/i
  ].some((pattern) => pattern.test(normalized));
}

function validateCompactionMemory(value) {
  if (!isPlainObject(value)) {
    throw new TypeError('Compaction memory must be an object.');
  }

  const limits = COMPACTION_MEMORY_LIMITS;
  const allowedFields = new Set(['objective', ...COMPACTION_SECTION_FIELDS, 'artifacts']);
  for (const field of Object.keys(value)) {
    if (!allowedFields.has(field)) {
      throw new Error(`Compaction memory contains unsupported memory field "${field}".`);
    }
  }

  const objective = normalizeRequiredText(value.objective, 'Compaction memory objective', limits.objectiveMaxLength);
  let totalLength = objective.length;
  const memory = { objective };

  for (const field of COMPACTION_SECTION_FIELDS) {
    const list = value[field];
    if (!Array.isArray(list)) {
      throw new TypeError(`Compaction memory ${field} must be an array of strings.`);
    }
    if (list.length > limits.listMaxItems) {
      throw new RangeError(`Compaction memory ${field} has too many items (maximum ${limits.listMaxItems}).`);
    }
    memory[field] = list.map((item, index) => {
      const normalized = normalizeRequiredText(item, `Compaction memory ${field}[${index}]`, limits.itemMaxLength);
      totalLength += normalized.length;
      return normalized;
    });
  }

  if (value.artifacts !== undefined) {
    if (!Array.isArray(value.artifacts)) {
      throw new TypeError('Compaction memory artifacts must be an array of strings.');
    }
    if (value.artifacts.length > limits.artifactsMaxItems) {
      throw new RangeError(`Compaction memory artifacts has too many items (maximum ${limits.artifactsMaxItems}).`);
    }
    memory.artifacts = value.artifacts.map((item, index) => {
      const normalized = normalizeRequiredText(item, `Compaction memory artifacts[${index}]`, limits.artifactMaxLength);
      totalLength += normalized.length;
      return normalized;
    });
  }

  if (totalLength > limits.totalMaxLength) {
    throw new RangeError(`Compaction memory exceeds the total budget of ${limits.totalMaxLength} characters.`);
  }

  const hasListContent = COMPACTION_SECTION_FIELDS.some((field) => memory[field].length > 0);
  const hasArtifacts = Array.isArray(memory.artifacts) && memory.artifacts.length > 0;
  if (!hasListContent && !hasArtifacts && isObviousRefusalText(objective)) {
    throw new Error('Compaction memory is an obvious refusal-only output.');
  }

  return memory;
}

function renderListItems(items) {
  return items
    .map((item) => {
      const lines = item.split('\n');
      return lines.map((line, index) => (index === 0 ? `- ${line}` : `  ${line}`)).join('\n');
    })
    .join('\n');
}

function renderCompactionMemoryMarkdown(value) {
  const memory = validateCompactionMemory(value);
  const sections = [`## Objective\n\n${memory.objective}`];

  for (const [field, heading] of SECTION_HEADINGS) {
    if (memory[field].length > 0) {
      sections.push(`## ${heading}\n\n${renderListItems(memory[field])}`);
    }
  }
  if (Array.isArray(memory.artifacts) && memory.artifacts.length > 0) {
    sections.push(`## Artifacts\n\n${renderListItems(memory.artifacts)}`);
  }

  return sections.join('\n\n');
}

function validateSnapshotMessages(messages) {
  if (!Array.isArray(messages)) {
    throw new TypeError('Compaction snapshot messages must be an array.');
  }
  messages.forEach((message, index) => {
    if (!isPlainObject(message)) {
      throw new TypeError(`Compaction snapshot messages[${index}] must be an object.`);
    }
    if (typeof message.id !== 'string' || !MESSAGE_ID_PATTERN.test(message.id)) {
      throw new Error(`Compaction snapshot messages[${index}].id has an invalid format.`);
    }
    if (message.sender !== 'me' && message.sender !== 'bot') {
      throw new TypeError(`Compaction snapshot messages[${index}].sender must be "me" or "bot".`);
    }
    if (typeof message.text !== 'string') {
      throw new TypeError(`Compaction snapshot messages[${index}].text must be a string.`);
    }
  });
}

function serializeCoveredMessagesForDigest(messages) {
  validateSnapshotMessages(messages);
  return JSON.stringify(messages.map((message) => [message.id, message.sender, message.text]));
}

function computeCoveredMessagesDigest(messages) {
  const canonical = serializeCoveredMessagesForDigest(messages);
  const digest = nodeCrypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
  return `sha256:${digest}`;
}

function validateCompactionSnapshot(snapshot, { messages } = {}) {
  if (!isPlainObject(snapshot)) {
    throw new TypeError('Compaction snapshot must be an object.');
  }
  for (const field of Object.keys(snapshot)) {
    if (!SNAPSHOT_FIELDS.has(field)) {
      throw new Error(`Compaction snapshot contains unsupported snapshot field "${field}".`);
    }
  }

  if (snapshot.version !== COMPACTION_SNAPSHOT_VERSION) {
    throw new Error(`Compaction snapshot uses unsupported snapshot version ${String(snapshot.version)}.`);
  }
  if (typeof snapshot.parentSessionId !== 'string' || !SESSION_ID_PATTERN.test(snapshot.parentSessionId)) {
    throw new Error('Compaction snapshot parentSessionId has an invalid format.');
  }
  if (
    snapshot.baseChildRevision !== null &&
    (typeof snapshot.baseChildRevision !== 'string' || !BASE_CHILD_REVISION_PATTERN.test(snapshot.baseChildRevision))
  ) {
    throw new Error('Compaction snapshot baseChildRevision must be null or a valid revision token.');
  }
  if (!Number.isInteger(snapshot.coveredMessageCount) || snapshot.coveredMessageCount < 1) {
    throw new RangeError('Compaction snapshot coveredMessageCount must be a positive integer.');
  }
  if (typeof snapshot.lastCoveredMessageId !== 'string' || !MESSAGE_ID_PATTERN.test(snapshot.lastCoveredMessageId)) {
    throw new Error('Compaction snapshot lastCoveredMessageId has an invalid format.');
  }
  if (typeof snapshot.coveredDigest !== 'string' || !DIGEST_PATTERN.test(snapshot.coveredDigest)) {
    throw new Error('Compaction snapshot coveredDigest has an invalid format.');
  }

  if (!isPlainObject(snapshot.plannedCutoff)) {
    throw new TypeError('Compaction snapshot plannedCutoff must be an object.');
  }
  for (const field of Object.keys(snapshot.plannedCutoff)) {
    if (!PLANNED_CUTOFF_FIELDS.has(field)) {
      throw new Error(`Compaction snapshot plannedCutoff contains unsupported field "${field}".`);
    }
  }
  if (
    !Number.isInteger(snapshot.plannedCutoff.messageCount) ||
    snapshot.plannedCutoff.messageCount < snapshot.coveredMessageCount
  ) {
    throw new RangeError(
      'Compaction snapshot plannedCutoff.messageCount must be an integer at least coveredMessageCount.'
    );
  }
  if (
    typeof snapshot.plannedCutoff.lastMessageId !== 'string' ||
    !MESSAGE_ID_PATTERN.test(snapshot.plannedCutoff.lastMessageId)
  ) {
    throw new Error('Compaction snapshot plannedCutoff.lastMessageId has an invalid format.');
  }

  if (messages !== undefined) {
    validateSnapshotMessages(messages);
    if (snapshot.coveredMessageCount > messages.length) {
      throw new RangeError('Compaction snapshot coveredMessageCount exceeds parent messages.');
    }
    if (messages[snapshot.coveredMessageCount - 1].id !== snapshot.lastCoveredMessageId) {
      throw new Error('Compaction snapshot lastCoveredMessageId does not match ordered parent messages.');
    }
    if (snapshot.plannedCutoff.messageCount > messages.length) {
      throw new RangeError('Compaction snapshot plannedCutoff.messageCount exceeds parent messages.');
    }
    if (messages[snapshot.plannedCutoff.messageCount - 1].id !== snapshot.plannedCutoff.lastMessageId) {
      throw new Error('Compaction snapshot plannedCutoff.lastMessageId does not match ordered parent messages.');
    }
    const digest = computeCoveredMessagesDigest(messages.slice(0, snapshot.coveredMessageCount));
    if (digest !== snapshot.coveredDigest) {
      throw new Error('Compaction snapshot coveredDigest does not match ordered covered messages.');
    }
  }

  return snapshot;
}

function createCompactionSnapshot({
  parentSessionId,
  baseChildRevision = null,
  messages,
  coveredMessageCount,
  plannedCutoff
} = {}) {
  validateSnapshotMessages(messages);
  if (!Number.isInteger(coveredMessageCount) || coveredMessageCount < 1 || coveredMessageCount > messages.length) {
    throw new RangeError('Compaction snapshot coveredMessageCount must be a positive integer within parent messages.');
  }

  let cutoff = plannedCutoff;
  if (cutoff === undefined) {
    cutoff = {
      messageCount: messages.length,
      lastMessageId: messages.at(-1).id
    };
  }
  if (!isPlainObject(cutoff)) {
    throw new TypeError('Compaction snapshot plannedCutoff must be an object.');
  }
  if (
    !Number.isInteger(cutoff.messageCount) ||
    cutoff.messageCount < coveredMessageCount ||
    cutoff.messageCount > messages.length
  ) {
    throw new RangeError(
      'Compaction snapshot plannedCutoff.messageCount must be an integer between coveredMessageCount and parent messages.'
    );
  }
  const plannedLastMessageId = cutoff.lastMessageId ?? messages[cutoff.messageCount - 1].id;

  const snapshot = {
    version: COMPACTION_SNAPSHOT_VERSION,
    parentSessionId,
    baseChildRevision,
    coveredMessageCount,
    lastCoveredMessageId: messages[coveredMessageCount - 1].id,
    coveredDigest: computeCoveredMessagesDigest(messages.slice(0, coveredMessageCount)),
    plannedCutoff: {
      messageCount: cutoff.messageCount,
      lastMessageId: plannedLastMessageId
    }
  };

  return validateCompactionSnapshot(snapshot, { messages });
}

function bindCompactionRequestToPlan({ planId, requestId, snapshot } = {}) {
  if (typeof planId !== 'string' || !COMPACTION_PLAN_ID_PATTERN.test(planId.trim())) {
    throw new Error('Compaction plan ID is invalid.');
  }
  if (typeof requestId !== 'string' || !COMPACTION_REQUEST_ID_PATTERN.test(requestId.trim())) {
    throw new Error('Compaction request ID is invalid.');
  }
  const validatedSnapshot = validateCompactionSnapshot(snapshot);
  const snapshotCopy = Object.freeze({
    version: validatedSnapshot.version,
    parentSessionId: validatedSnapshot.parentSessionId,
    baseChildRevision: validatedSnapshot.baseChildRevision,
    coveredMessageCount: validatedSnapshot.coveredMessageCount,
    lastCoveredMessageId: validatedSnapshot.lastCoveredMessageId,
    coveredDigest: validatedSnapshot.coveredDigest,
    plannedCutoff: Object.freeze({
      messageCount: validatedSnapshot.plannedCutoff.messageCount,
      lastMessageId: validatedSnapshot.plannedCutoff.lastMessageId
    })
  });
  return Object.freeze({
    planId: planId.trim(),
    requestId: requestId.trim(),
    snapshot: snapshotCopy
  });
}

module.exports = {
  COMPACTION_MEMORY_LIMITS,
  COMPACTION_MEMORY_VERSION,
  COMPACTION_PLAN_ID_PATTERN,
  COMPACTION_SECTION_FIELDS,
  COMPACTION_SNAPSHOT_VERSION,
  bindCompactionRequestToPlan,
  computeCoveredMessagesDigest,
  createCompactionSnapshot,
  isObviousRefusalText,
  renderCompactionMemoryMarkdown,
  serializeCoveredMessagesForDigest,
  validateCompactionMemory,
  validateCompactionSnapshot
};
