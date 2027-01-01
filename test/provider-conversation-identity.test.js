const test = require('node:test');
const assert = require('node:assert/strict');

const providers = require('../browser-extension/content-providers');

function identity(url) {
  return providers.providerConversationIdentity(new URL(url));
}

test('provider adapters expose stable conversation identities for all supported providers', () => {
  assert.deepEqual(identity('https://chatgpt.com/c/abc-123'), {
    providerKey: 'chatgpt',
    kind: 'conversation',
    id: 'abc-123',
    key: 'chatgpt:conversation:abc-123'
  });
  assert.equal(identity('https://chatgpt.com/c/abc-123').key, identity('https://chatgpt.com/c/abc-123?model=x').key);
  assert.equal(identity('https://chatgpt.com/?temporary-chat=true').kind, 'temporary-new');
  assert.equal(identity('https://chatgpt.com/c/temp-1?temporary-chat=true').key, 'chatgpt:temporary:temp-1');
  assert.notEqual(
    identity('https://chatgpt.com/c/same?temporary-chat=true').key,
    identity('https://chatgpt.com/c/same').key
  );

  assert.equal(identity('https://claude.ai/chat/conv-1').key, 'claude:conversation:conv-1');
  assert.equal(identity('https://claude.ai/new').kind, 'new');
  assert.equal(identity('https://chat.deepseek.com/a/chat/s/deep-1').key, 'deepseek:conversation:deep-1');
  assert.equal(identity('https://chat.deepseek.com/').kind, 'new');
  assert.equal(identity('https://gemini.google.com/app/gem-1').key, 'gemini:conversation:gem-1');
  assert.equal(identity('https://gemini.google.com/app').kind, 'new');
});

test('unknown provider paths and unsupported origins return no conversation identity', () => {
  assert.equal(identity('https://chatgpt.com/settings'), null);
  assert.equal(identity('https://claude.ai/settings/profile'), null);
  assert.equal(identity('https://chat.deepseek.com/sign-in'), null);
  assert.equal(identity('https://gemini.google.com/settings'), null);
  assert.equal(identity('https://example.com/c/abc'), null);
});

test('conversation identity facet is stable and does not expose raw provider URLs or ids', () => {
  const meter = require('../browser-extension/content-context-meter');
  const one = providers.providerConversationIdentity(new URL('https://chatgpt.com/c/private-conversation-id'));
  const two = providers.providerConversationIdentity(new URL('https://chatgpt.com/c/private-conversation-id?x=1'));
  const other = providers.providerConversationIdentity(new URL('https://chatgpt.com/c/other-id'));
  const facet = meter.conversationIdentityFacet(one);
  assert.equal(facet, meter.conversationIdentityFacet(two));
  assert.notEqual(facet, meter.conversationIdentityFacet(other));
  assert.equal(facet.includes('private-conversation-id'), false);
  assert.equal(facet.includes('chatgpt.com'), false);
  assert.equal(meter.conversationIdentityFacet(null), 'unknown');
});
