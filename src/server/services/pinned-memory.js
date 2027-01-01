const { MESSAGE_ID_PATTERN } = require('../config');
const { appError } = require('../errors');
const { id } = require('../ids');

const MAX_PINS = 100;
const MAX_NOTE_BYTES = 16384;
const PIN_ID = /^pin_\d+_[a-f0-9]{8}$/;

function validNote(text) {
  return typeof text === 'string' && Boolean(text.trim()) && Buffer.byteLength(text) <= MAX_NOTE_BYTES;
}

function validRevision(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function validatePinnedMemory(session, messageIds) {
  const memory = session.pinnedMemory;
  if (memory === undefined) return true;
  if (
    session.kind !== 'normal' ||
    !memory ||
    !validRevision(memory.revision) ||
    !Array.isArray(memory.pins) ||
    memory.pins.length > MAX_PINS ||
    Object.keys(memory).length !== 2
  )
    return false;

  const ids = new Set();
  const links = new Set();
  for (const pin of memory.pins) {
    if (
      !pin ||
      typeof pin.id !== 'string' ||
      !PIN_ID.test(pin.id) ||
      ids.has(pin.id) ||
      Object.keys(pin).length !== 3
    ) {
      return false;
    }
    ids.add(pin.id);
    if (pin.type === 'note' && validNote(pin.text)) continue;
    if (pin.type !== 'message' || !messageIds.has(pin.messageId) || links.has(pin.messageId)) return false;
    links.add(pin.messageId);
  }
  return true;
}

function resolvePinnedMemory(parent) {
  const memory = parent?.pinnedMemory ?? { revision: 0, pins: [] };
  const linked = new Set(memory.pins.filter((pin) => pin.type === 'message').map((pin) => pin.messageId));
  const messages = new Map();
  if (linked.size) {
    for (const message of parent.messages) {
      if (linked.has(message.id)) messages.set(message.id, message);
    }
  }
  return {
    revision: memory.revision,
    pins: memory.pins.map((pin) => {
      if (pin.type === 'note') return { ...pin };
      const { sender, text } = messages.get(pin.messageId);
      return { ...pin, sender, text };
    })
  };
}

function changeLinkedPin(parent, messageId, deleted) {
  const memory = parent.pinnedMemory;
  if (!memory?.pins.some((pin) => pin.messageId === messageId)) return;
  if (deleted) memory.pins = memory.pins.filter((pin) => pin.messageId !== messageId);
  memory.revision++;
}

function applyPinChange(parent, body) {
  const memory = parent.pinnedMemory ?? { revision: 0, pins: [] };
  const { action, messageId, text, offset, revision } = body;
  const fields = new Map([
    ['link', ['messageId']],
    ['create', ['text', 'revision']],
    ['edit', ['id', 'text', 'revision']],
    ['remove', ['id', 'revision']],
    ['move', ['id', 'offset', 'revision']]
  ]).get(action);
  if (!fields || Object.keys(body).some((key) => key !== 'action' && !fields.includes(key))) {
    throw appError(400, 'Invalid pinned-memory operation.');
  }
  if (action !== 'link') {
    if (!validRevision(revision)) throw appError(400, 'Pin revision is required.');
    if (revision !== memory.revision) throw appError(409, 'Pinned memory changed. Refresh and try again.');
  }
  if ((action === 'create' || action === 'edit') && !validNote(text)) {
    throw appError(400, 'Enter a note of at most 16 KiB.');
  }
  if (action === 'link') {
    if (typeof messageId !== 'string' || !MESSAGE_ID_PATTERN.test(messageId)) {
      throw appError(400, 'Invalid message ID.');
    }
    if (!parent.messages.some((message) => message.id === messageId)) throw appError(404, 'Message not found.');
    if (memory.pins.some((pin) => pin.messageId === messageId)) return false;
  }

  if (action === 'link' || action === 'create') {
    if (memory.pins.length >= MAX_PINS) throw appError(400, 'Remove a pin before adding more.');
    memory.pins.push(
      action === 'link' ? { id: id('pin'), type: 'message', messageId } : { id: id('pin'), type: 'note', text }
    );
  } else {
    if (typeof body.id !== 'string' || !PIN_ID.test(body.id)) throw appError(400, 'Invalid pin ID.');
    const index = memory.pins.findIndex((pin) => pin.id === body.id);
    if (index === -1) throw appError(404, 'Pin not found.');
    const pin = memory.pins[index];
    if (action === 'edit') {
      if (pin.type !== 'note') throw appError(400, 'Edit the original message to change a linked pin.');
      if (pin.text === text) return false;
      pin.text = text;
    } else if (action === 'remove') {
      memory.pins.splice(index, 1);
    } else {
      if (offset !== -1 && offset !== 1) throw appError(400, 'Move a pin up or down one position.');
      const destination = index + offset;
      if (destination < 0 || destination >= memory.pins.length) return false;
      memory.pins.splice(index, 1);
      memory.pins.splice(destination, 0, pin);
    }
  }

  memory.revision++;
  parent.pinnedMemory = memory;
  return true;
}

module.exports = { applyPinChange, changeLinkedPin, resolvePinnedMemory, validatePinnedMemory };
