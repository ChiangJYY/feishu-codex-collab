'use strict';

const { createHash } = require('node:crypto');
const path = require('node:path');

const sdkName = '@larksuiteoapi/node-sdk';
const sdkVersion = '1.76.0';
const actions = new Set(['send', 'edit', 'discard']);

function loadSdk(root = process.env.LARK_SDK_ROOT) {
  const moduleName = root ? path.resolve(root) : sdkName;
  const pkg = require(path.join(moduleName, 'package.json'));
  if (pkg.name !== sdkName || pkg.version !== sdkVersion) {
    throw new Error(`需要 ${sdkName}@${sdkVersion}。LARK_SDK_ROOT 应指向该包的目录。`);
  }
  return require(moduleName);
}

function nonempty(value) {
  return typeof value === 'string' && value.length > 0;
}

function normalizeMessage(data) {
  const { sender, message } = data;
  // App messages, including posts authored by this app, cannot start another task.
  if (sender?.sender_type !== 'user' || message?.message_type !== 'text') return null;
  if (!nonempty(sender.sender_id?.open_id) || !nonempty(message.message_id) || !nonempty(message.chat_id)) return null;
  if (!['p2p', 'group'].includes(message.chat_type)) return null;
  let rawText;
  try { rawText = JSON.parse(message.content).text; } catch { return null; }
  if (!nonempty(rawText)) return null;
  const mentions = (message.mentions ?? []).map(mention => ({
    key: mention.key, id: mention.id?.open_id, name: mention.name,
    type: mention.mentioned_type, tenant: mention.tenant_key
  }));
  // A real Feishu @ prefix is a structural placeholder present in mentions[].
  // Keep the rest of the body, including quoted @ names and newlines, intact.
  let text = rawText.trimStart();
  if (message.chat_type === 'group') {
    const keys = new Set(mentions.map(mention => mention.key));
    let prefix;
    while ((prefix = /^(@_user_\d+)(?!\d)/u.exec(text)) && keys.has(prefix[1])) {
      text = text.slice(prefix[1].length).trimStart();
    }
  }
  return {
    user: sender.sender_id.open_id, chat: message.chat_id, chatType: message.chat_type,
    id: message.message_id, text, rawText, mentions, senderType: 'user',
    tenant: sender.tenant_key ?? ''
  };
}

function normalizeAction(data) {
  const { operator, context, action } = data;
  const value = action?.value;
  // User, tenant, card ID, and chat must come from the authenticated event,
  // never from the callback's developer-defined value.
  if (!nonempty(operator?.open_id) || !nonempty(context?.open_chat_id) || !nonempty(context.open_message_id)) return null;
  if (action?.tag !== 'button' || value?.scope !== 'codex-collab' || !actions.has(value.action)) return null;
  if (!nonempty(value.id) || !Number.isSafeInteger(value.version) || value.version <= 0) return null;
  return {
    user: operator.open_id, tenant: operator.tenant_key ?? '', chat: context.open_chat_id,
    message: context.open_message_id, action: value.action, id: value.id, version: value.version
  };
}

function plain(content) {
  return { tag: 'plain_text', content };
}

function reviewCard({ id, version, group, question, body, authorization, title = '请确认发到群里的回复', sendLabel = '发送到主群' }) {
  if (!nonempty(id) || !Number.isSafeInteger(version) || version <= 0 ||
      ![group, question, body, title, sendLabel].every(nonempty)) {
    throw new Error('确认卡需要草稿编号、版本、目标群、原问题和完整正文。');
  }
  const paragraph = content => ({ tag: 'div', text: plain(content) });
  const button = (action, label, type) => ({
    tag: 'button', text: plain(label), type,
    behaviors: [{ type: 'callback', value: { scope: 'codex-collab', action, id, version } }]
  });
  const card = {
    schema: '2.0',
    // A forwarded private card must not expose the body to another chat.
    config: { enable_forward: false },
    header: { template: 'blue', title: plain(title) },
    body: { elements: [
      paragraph(`目标群　${group}\n版本　${version}\n编号　${id}`),
      ...(authorization ? [paragraph(authorization)] : []),
      paragraph(`原问题\n${question}`), paragraph('待发送正文'), paragraph(body),
      button('send', sendLabel, 'primary'), button('edit', '继续修改', 'default'),
      button('discard', '放弃', 'default')
    ] }
  };
  // Fail closed; do not truncate the preview of what will be published.
  if (Buffer.byteLength(JSON.stringify(card)) > 30000) throw new Error('草稿超过飞书卡片长度，请缩短后重新预览。');
  return card;
}

function dedupeId(value) {
  if (value === undefined) return {};
  if (!nonempty(value)) throw new Error('飞书消息去重标识为空。');
  return { uuid: Buffer.byteLength(value) <= 50 ? value : createHash('sha256').update(value).digest('hex').slice(0, 48) };
}

function transport(client) {
  async function send(call, privateReceipt = false) {
    let result;
    try {
      result = await call();
    } catch (error) {
      // Axios errors may contain full request bodies and authorization headers.
      const code = error.response?.data?.code ?? error.response?.status;
      throw new Error(`飞书发送失败（${Number.isInteger(code) ? code : '网络或服务异常'}）。`);
    }
    if (result?.code !== 0 || !nonempty(result.data?.message_id)) {
      throw new Error(`飞书未返回发送回执（${Number.isInteger(result?.code) ? result.code : '未知'}）。`);
    }
    if (privateReceipt) {
      if (!nonempty(result.data.chat_id)) throw new Error('私聊审稿卡缺少会话回执。');
      return { id: result.data.message_id, chat: result.data.chat_id };
    }
    return result.data.message_id;
  }

  function create(type, receiveId, msgType, content, uuid, privateReceipt) {
    return send(() => client.im.message.create({
      params: { receive_id_type: type },
      data: { receive_id: receiveId, msg_type: msgType, content: JSON.stringify(content), ...dedupeId(uuid) }
    }), privateReceipt);
  }
  return {
    async getBotOpenId() {
      let info;
      try { info = await client.request({ url: '/open-apis/bot/v3/info', method: 'GET' }); }
      catch { throw new Error('飞书未返回本应用机器人的身份。'); }
      if (info?.code !== 0 || !nonempty(info.bot?.open_id)) throw new Error('飞书机器人身份回执缺少 open_id。');
      return info.bot.open_id;
    },
    dm: (openId, text, uuid) => create('open_id', openId, 'text', { text }, uuid),
    post: (chat, text, uuid) => create('chat_id', chat, 'text', { text }, uuid),
    review: (openId, draft, uuid) => create('open_id', openId, 'interactive', reviewCard(draft), uuid),
    reviewPrivate: (openId, draft, uuid) => create('open_id', openId, 'interactive', reviewCard(draft), uuid, true),
    reply: (messageId, text, uuid) => send(() => client.im.message.reply({
      path: { message_id: messageId },
      data: { msg_type: 'text', content: JSON.stringify({ text }), reply_in_thread: true, ...dedupeId(uuid) }
    }))
  };
}

// Only the private WS connection registers these handlers. The adapter exposes
// no HTTP event receiver. The roles persist action state and enforce ownership.
function eventHandlers(appId, { onMessage, onAction }) {
  return {
    'im.message.receive_v1': async data => {
      if (data.app_id !== appId) return;
      const event = normalizeMessage(data);
      if (event && onMessage) await onMessage(event);
    },
    'card.action.trigger': async data => {
      const event = data.app_id === appId && normalizeAction(data);
      if (!event || !onAction) return {};
      // Feishu expects a card ACK in three seconds. Edits and sends may involve
      // remote services. The ACK only acknowledges receipt, never publication.
      const processing = Promise.resolve().then(() => onAction(event)).then(
        result => ({ toast: { type: 'info', content: nonempty(result) ? result.slice(0, 120) : '已收到操作，请查看最新消息。' } }),
        () => ({ toast: { type: 'error', content: '操作未完成，请在私聊核对当前草稿。' } })
      );
      let timer;
      const delayed = new Promise(resolve => {
        timer = setTimeout(() => resolve({ toast: { type: 'info', content: '正在处理，请查看后续消息。' } }), 1500);
      });
      try { return await Promise.race([processing, delayed]); } finally { clearTimeout(timer); }
    }
  };
}

async function connect(config, handlers) {
  const { appId } = config;
  const appSecret = config.appSecret ?? process.env[config.appSecretEnv];
  if (!/^cli_[\da-f]{16}$/i.test(appId ?? '') || !nonempty(appSecret)) {
    throw new Error('请配置飞书 App ID 和对应的 App Secret 环境变量。');
  }
  const sdk = loadSdk(config.sdkRoot);
  // SDK diagnostics can include full message bodies and request credentials.
  const silent = () => {};
  const logger = { fatal: silent, error: silent, warn: silent, info: silent, debug: silent, trace: silent };
  const settings = { appId, appSecret, domain: sdk.Domain.Feishu, logger, loggerLevel: sdk.LoggerLevel.error };
  const client = new sdk.Client(settings);
  const dispatcher = new sdk.EventDispatcher({ logger }).register(eventHandlers(appId, handlers));
  let websocket;
  let timer;
  try {
    await new Promise((resolve, reject) => {
      const fail = () => reject(new Error('飞书长连接未建立，请核对网络、应用凭据和长连接订阅方式。'));
      timer = setTimeout(fail, 25000);
      websocket = new sdk.WSClient({ ...settings, onReady: resolve, onError: fail });
      websocket.start({ eventDispatcher: dispatcher }).catch(fail);
    });
  } catch (error) {
    websocket?.close({ force: true });
    throw error;
  } finally {
    clearTimeout(timer);
  }
  return { ...transport(client), close: () => websocket.close({ force: true }) };
}

module.exports = { connect, loadSdk, sdkVersion, normalizeMessage, normalizeAction, reviewCard, eventHandlers, transport };
