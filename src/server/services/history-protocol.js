const PROTOCOL_MARKER = /<<<(END_)?(LOCAL_CHAT_(HANDOFF|COMPACTION)_(REQUEST|RESPONSE)_V([12]))>>>/gu;

function skipWhitespace(text, offset) {
  while (offset < text.length && /\s/u.test(text[offset])) offset += 1;
  return offset;
}

function isProtocolResponse(text, start, marker, protocol, version) {
  if (text[start] !== '{' || text[skipWhitespace(text, start + 1)] !== '"') return false;
  let depth = 1;
  let quoted = false;
  // Find the end of the JSON object before interpreting a marker that could be string data.
  for (let index = start + 1; index < text.length; index += 1) {
    const character = text[index];
    if (quoted && character === '\\') index += 1;
    else if (character === '"') quoted = !quoted;
    else if (!quoted) {
      if (character === '<') return false;
      if (character === '{') depth += 1;
      if (character === '}') depth -= 1;
      if (depth !== 0) continue;

      const end = index + 1;
      if (!text.startsWith(`<<<END_${marker}>>>`, skipWhitespace(text, end))) return false;
      try {
        const payload = JSON.parse(text.slice(start, end));
        return payload.protocol === protocol && payload.version === version && typeof payload.requestId === 'string';
      } catch {
        return false;
      }
    }
  }
  return false;
}

function isHistoricalProtocolTurn(text) {
  if (!text.includes('<<<LOCAL_CHAT_')) return false;

  const requestStarts = new Set();
  const messageStart = skipWhitespace(text, 0);
  let leadingFragment;
  for (const marker of text.matchAll(PROTOCOL_MARKER)) {
    const [delimiter, closing, name, family, kind, version] = marker;
    const legacy = family === 'COMPACTION';
    if (legacy && version !== '1') continue;
    if (closing) {
      if (requestStarts.has(name)) return true;
      if (leadingFragment === name) leadingFragment = undefined;
      continue;
    }

    const offset = marker.index + delimiter.length;
    const start = skipWhitespace(text, offset);
    if (marker.index === messageStart && start < text.length && /[\r\n]/u.test(text.slice(offset, start))) {
      leadingFragment = name;
    }
    if (kind === 'RESPONSE') {
      const protocol = legacy ? 'local-chat-compaction' : 'local-chat-handoff';
      if (isProtocolResponse(text, start, name, protocol, Number(version))) return true;
    } else {
      const introduction = legacy
        ? 'Create a compact continuation context for the conversation up to this point.'
        : 'This is a browser-extension data export request for Local Chat.';
      if (text.startsWith(introduction, start)) requestStarts.add(name);
    }
  }
  // Preserve the existing exclusion for a leading standalone marker from an interrupted turn.
  return leadingFragment !== undefined;
}

module.exports = { isHistoricalProtocolTurn };
