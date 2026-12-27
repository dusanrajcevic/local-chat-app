const MESSAGE_CONFLICT_FIELDS = [
  'id',
  'sender',
  'text',
  'createdAt',
  'updatedAt',
  'clientIdempotencyKey',
  'clientIdempotencyFingerprint',
  'source',
  'providerKey'
];

function canonicalConflictValue(message, field) {
  if (field === 'updatedAt' || field === 'clientIdempotencyKey' || field === 'clientIdempotencyFingerprint') {
    return message[field] === undefined ? null : message[field];
  }
  if (field === 'source' || field === 'providerKey') return message[field] || '';
  return message[field];
}

function messageCopiesConflict(left, right) {
  return MESSAGE_CONFLICT_FIELDS.some(
    (field) => canonicalConflictValue(left, field) !== canonicalConflictValue(right, field)
  );
}

export function detectCompactedCopyConflicts(parent, child) {
  const parentMessages = Array.isArray(parent?.messages) ? parent.messages : [];
  const childMessages = Array.isArray(child?.messages) ? child.messages : [];
  const parentById = new Map();
  parentMessages.forEach((message, index) => {
    if (!parentById.has(message.id)) parentById.set(message.id, { message, index });
  });
  const conflicts = [];

  for (const message of childMessages) {
    const parentEntry = parentById.get(message.id);
    if (!parentEntry) {
      conflicts.push({ messageId: message.id, type: 'child-only' });
      continue;
    }
    if (messageCopiesConflict(parentEntry.message, message)) {
      conflicts.push({ messageId: message.id, type: 'content-mismatch' });
    }
  }

  const boundaryIndex = parentMessages.findIndex((message) => message.id === child?.compaction?.throughMessageId);
  if (boundaryIndex >= 0) {
    const suffix = parentMessages.slice(boundaryIndex + 1);
    const suffixById = new Map(suffix.map((message) => [message.id, message]));
    const childIds = childMessages.map((message) => message.id);
    const childSet = new Set(childIds);
    const expectedOrder = suffix.filter((message) => childSet.has(message.id)).map((message) => message.id);
    const childOrder = childIds.filter((messageId) => suffixById.has(messageId));
    if (
      expectedOrder.length === childOrder.length &&
      expectedOrder.some((messageId, index) => messageId !== childOrder[index])
    ) {
      conflicts.push({ messageId: null, type: 'order-mismatch' });
    }
  }

  const unique = [];
  const seen = new Set();
  for (const conflict of conflicts) {
    const key = `${conflict.type}:${conflict.messageId || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(conflict);
  }
  return unique;
}
