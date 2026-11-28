'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { loadSdk, normalizeMessage, normalizeAction, reviewCard, eventHandlers, transport } = require('./feishu.cjs');

const appId = 'cli_0123456789abcdef';
const draft = { id: 'draft-1', version: 2, group: '试点群', question: '请评价指标。', body: '原样 **显示**\n疑问？ & <代码>' };
const input = {
  app_id: appId, sender: { sender_type: 'user', sender_id: { open_id: 'ou_A' }, tenant_key: 'tenant_A' },
  message: { chat_type: 'group', chat_id: 'oc_group', message_id: 'om_request', message_type: 'text',
    content: JSON.stringify({ text: '@_user_1 /讨论 成员乙 问题\n第二行 @_user_1' }),
    mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' }, name: '试点机器人' }] }
};
const callback = {
  app_id: appId, tenant_key: 'app_tenant',
  operator: { open_id: 'ou_A', tenant_key: 'owner_tenant' },
  context: { open_chat_id: 'oc_private', open_message_id: 'om_review' },
  action: { tag: 'button', value: { scope: 'codex-collab', action: 'send', id: draft.id, version: 2 } }
};

test('human text: consume actual leading mention, preserve rest; ignore app messages', () => {
  const event = normalizeMessage(input);
  assert.equal(event.text, '/讨论 成员乙 问题\n第二行 @_user_1');
  assert.equal(event.mentions[0].id, 'ou_bot');
  assert.equal(normalizeMessage({ ...input, message: { ...input.message, mentions: [] } }).text, event.rawText);
  assert.equal(normalizeMessage({ ...input, sender: { ...input.sender, sender_type: 'app' } }), null);
  assert.equal(normalizeMessage({ ...input, message: { ...input.message, message_type: 'interactive' } }), null);
  assert.equal(normalizeMessage({ ...input, message: { ...input.message, content: 'malformed' } }), null);
});

test('card has full unformatted body and versioned controls with no message or principal IDs in their values', () => {
  const card = reviewCard(draft);
  const elements = card.body.elements;
  assert.deepEqual(elements.find(el => el.text?.content === draft.body).text, { tag: 'plain_text', content: draft.body });
  const buttons = elements.filter(el => el.tag === 'button');
  assert.deepEqual(buttons.map(el => el.behaviors[0].value.action), ['send', 'edit', 'discard']);
  assert.deepEqual(buttons[0].behaviors[0].value, callback.action.value);
  assert.equal(card.config.enable_forward, false);
  assert.throws(() => reviewCard({ ...draft, body: '长'.repeat(12000) }), /缩短/);
  assert.throws(() => reviewCard({ ...draft, version: '2' }));
});

test('authenticated callback identity comes from operator and context', () => {
  const event = normalizeAction({ ...callback, action: { tag: 'button',
    value: { ...callback.action.value, user: 'someoneElse', tenant: 'fromValue', message: 'otherCard' } } });
  assert.deepEqual(event, { user: 'ou_A', chat: 'oc_private', tenant: 'owner_tenant', message: 'om_review',
    action: 'send', id: draft.id, version: 2 });
  for (const override of [{ operator: {} }, { context: {} }, { action: { tag: 'button', value: {} } }]) {
    assert.equal(normalizeAction({ ...callback, ...override }), null);
  }
});

test('DM and group routes and receipts stay distinct; retries use the same Feishu uuid', async () => {
  const seen = [];
  const invoke = async params => { seen.push(params); return { code: 0, data: { message_id: 'om_result', chat_id: 'oc_private' } }; };
  const sender = transport({ im: { message: { create: invoke, reply: invoke } } });
  assert.equal(await sender.review('ou_A', draft, 'review-r2'), 'om_result');
  await sender.dm('ou_A', '反馈');
  await sender.post('oc_group', '提问', 'post-id');
  await sender.reply('om_request', draft.body, 'r'.repeat(65));
  await sender.reply('om_request', draft.body, 'r'.repeat(65));
  assert.deepEqual(seen.slice(0,3).map(x => [x.params.receive_id_type, x.data.msg_type]), [
    ['open_id', 'interactive'], ['open_id', 'text'], ['chat_id', 'text']
  ]);
  assert.equal(seen[0].data.receive_id, 'ou_A');
  assert.equal(seen[3].path.message_id, 'om_request');
  assert.equal(JSON.parse(seen[3].data.content).text, draft.body);
  assert.equal(seen[3].data.uuid, seen[4].data.uuid);
  assert.ok(seen[3].data.uuid.length <= 50);
  assert.deepEqual(await sender.reviewPrivate('ou_A', draft, 'review-r2'), { id: 'om_result', chat: 'oc_private' });
  const noChat = transport({ im: { message: { create: async () => ({ code: 0, data: { message_id: 'om_card' } }) } } });
  await assert.rejects(noChat.reviewPrivate('ou_A', draft, 'review-r2'), /会话回执/);
  const failed = transport({ im: { message: { create: async () => ({ code: 230001, data: {} }) } } });
  await assert.rejects(failed.post('oc_group', '问题'), /230001/);
  const identity = transport({ request: async params => {
    assert.deepEqual(params, { url: '/open-apis/bot/v3/info', method: 'GET' });
    return { code: 0, bot: { open_id: 'ou_teacher_bot' } };
  } });
  assert.equal(await identity.getBotOpenId(), 'ou_teacher_bot');
});

test('SDK handlers reject wrong application and return private worker status', async () => {
  let hits = 0;
  const handlers = eventHandlers(appId, { onAction: () => { hits++; return '已确认'; }, onMessage: () => hits++ });
  assert.deepEqual(await handlers['card.action.trigger']({ ...callback, app_id: 'other' }), {});
  assert.equal((await handlers['card.action.trigger'](callback)).toast.content, '已确认');
  await handlers['im.message.receive_v1'](input);
  assert.equal(hits, 2);
});

test('installed Feishu SDK flattens a genuine v2 event envelope for these handlers', {
  skip: !process.env.LARK_SDK_ROOT && !(() => { try { require.resolve('@larksuiteoapi/node-sdk'); return true; } catch { return false; } })()
}, async () => {
  const sdk = loadSdk();
  const received = [];
  const dispatcher = new sdk.EventDispatcher({ loggerLevel: sdk.LoggerLevel.error }).register(eventHandlers(appId, {
    onMessage: event => received.push(event), onAction: event => { received.push(event); return '已确认'; }
  }));
  for (const [eventType, receivedBody] of [['im.message.receive_v1', input], ['card.action.trigger', callback]]) {
    const { app_id, ...event } = receivedBody;
    const envelope = { schema: '2.0', header: { event_type: eventType, app_id, tenant_key: 'app_tenant' }, event };
    await dispatcher.invoke(envelope, { needCheck: false }); // same entry point as the SDK's authenticated WebSocket
  }
  assert.equal(received[0].id, 'om_request');
  assert.equal(received[1].message, 'om_review');
  assert.equal(received[1].tenant, 'owner_tenant');
  const client = new sdk.Client({ appId, appSecret: 'mock', loggerLevel: sdk.LoggerLevel.error });
  assert.equal(typeof client.im.message.create, 'function');
  assert.equal(typeof client.im.message.reply, 'function');
});
