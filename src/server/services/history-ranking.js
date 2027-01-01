const { normalizeSearchText } = require('./search-text');

const MAX_QUERY_LENGTH = 240;
const MAX_RESULTS = 12;
const MAX_EXCERPT_BYTES = 1600;
const WORD = /[\p{L}\p{N}\p{M}_]+/gu;
const BOUNDARY = '[\\p{L}\\p{N}\\p{M}_]';

function words(text) {
  return Array.from(text.matchAll(WORD), ([word]) => normalizeSearchText(word));
}

function literalPattern(value, path) {
  const literal = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
  if (!path) return new RegExp(`(?<!${BOUNDARY})${literal}(?!${BOUNDARY})`, 'iu');

  const pathCharacter = String.raw`[\p{L}\p{N}\p{M}_/\\+~-]`;
  // A trailing period can be prose punctuation. A dotted extension is part of the filename.
  return new RegExp(
    String.raw`(?<!\.|\b[a-z]:|${pathCharacter})${literal}(?!${pathCharacter}|\.+${pathCharacter})`,
    'iu'
  );
}

function compileQuery(query) {
  const normalized = normalizeSearchText(query);
  const quoted = normalized.match(/^["“](.+)["”]$/u);
  const literal = quoted ? quoted[1].trim() : normalized;
  const terms = new Set(words(literal));
  const technical = !/\s/u.test(literal) && /[_:.$#]|\d|[a-z][A-Z]|[A-Z]{3,}/u.test(query);
  const path = /[\\/]/u.test(literal) || /\.[a-z0-9]{1,10}$/u.test(literal);
  const command = /^(?:npm|npx|git|node|python[\d.]*|curl|cd|make|docker|pnpm|yarn)\s|\s--?\w/u.test(literal);
  return {
    exact: literal ? literalPattern(literal, path) : null,
    terms,
    overlapPattern: terms.size ? new RegExp(`(?<!${BOUNDARY})(?:${[...terms].join('|')})(?!${BOUNDARY})`, 'giu') : null,
    quoted: Boolean(quoted),
    tier: path || command ? 4 : technical ? 5 : 3,
    reason: path ? 'Exact path' : command ? 'Exact command' : technical ? 'Exact identifier' : 'Exact phrase'
  };
}

function matchMessage(text, query) {
  const exact = query.exact?.exec(text);
  if (exact)
    return {
      tier: query.tier,
      overlap: query.terms.size,
      reason: query.reason,
      index: exact.index,
      length: exact[0].length
    };
  if (query.quoted || !query.terms.size) return null;
  const found = new Set();
  let first;
  for (const token of text.matchAll(query.overlapPattern)) {
    const term = normalizeSearchText(token[0]);
    if (!query.terms.has(term)) continue;
    first ??= token;
    found.add(term);
    if (found.size === query.terms.size) break;
  }
  if (!first) return null;
  return {
    tier: found.size > 1 ? 2 : 1,
    overlap: found.size,
    reason: found.size > 1 ? `${found.size} distinct terms matched` : 'One term matched',
    index: first.index,
    length: first[0].length
  };
}

function compareHistoryMatches(a, b) {
  return b.match.tier - a.match.tier || b.match.overlap - a.match.overlap || b.position - a.position;
}

function rankHistory(messages, query, { count = messages.length, eligible = () => true } = {}) {
  const compiled = compileQuery(query);
  if (!compiled.exact) return [];
  const best = [];
  for (let position = 0; position < count; position += 1) {
    const message = messages[position];
    if (!eligible(message)) continue;
    const match = matchMessage(message.text, compiled);
    if (!match) continue;
    const candidate = { message, position, match };
    if (best.length === MAX_RESULTS && compareHistoryMatches(candidate, best.at(-1)) >= 0) continue;
    best.push(candidate);
    best.sort(compareHistoryMatches);
    if (best.length > MAX_RESULTS) best.pop();
  }
  return best;
}

function buildExcerpt(text, { index, length }) {
  let start = index;
  let prefixBytes = 0;
  while (start > 0 && prefixBytes < 320) {
    const previous = start - (/^[\uDC00-\uDFFF]$/u.test(text[start - 1]) && start > 1 ? 2 : 1);
    prefixBytes += Buffer.byteLength(text.slice(previous, start));
    start = previous;
  }
  const lineStart = text.indexOf('\n', start);
  if (start > 0 && lineStart >= start && lineStart < index)
    start = text[lineStart - 1] === '\r' ? lineStart - 1 : lineStart;
  let end = start;
  let bytes = 0;
  while (end < text.length) {
    const size = text.codePointAt(end) > 0xffff ? 2 : 1;
    const byteCount = Buffer.byteLength(text.slice(end, end + size));
    if (bytes + byteCount > MAX_EXCERPT_BYTES) break;
    bytes += byteCount;
    end += size;
  }
  if (end < text.length) {
    const lastWholeLine = text.lastIndexOf('\n', end - 1);
    if (lastWholeLine >= index + length) {
      end = lastWholeLine + 1;
    } else {
      const fragment = text.slice(Math.min(end, index + length), end).match(/[\p{L}\p{N}\p{M}_./\\:-]+$/u);
      if (fragment) end -= fragment[0].length;
      if (end > start && text[end - 1] === '\r' && text[end] === '\n') end -= 1;
    }
  }
  return { text: text.slice(start, end), start, end, omittedBefore: start, omittedAfter: text.length - end };
}

module.exports = { MAX_QUERY_LENGTH, MAX_RESULTS, buildExcerpt, compareHistoryMatches, rankHistory };
