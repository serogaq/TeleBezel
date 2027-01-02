'use strict';
var accountInfo = require('./accounts');
var mediaTools = require('./media');

var ACCOUNT_PATTERN = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;
var CHAT_PATTERN = /^-?[1-9][0-9]{0,18}$/;
var MESSAGE_PATTERN = /^[1-9][0-9]{0,18}$/;
var NEEDS_LOGIN = ['awaiting_phone_number', 'awaiting_code', 'awaiting_password', 'awaiting_email_address',
  'awaiting_email_code', 'awaiting_qr_confirmation', 'registration_required', 'premium_purchase_required', 'closed',
  'error', 'logging_out'];

function compareId(left, right) {
  var a = String(left);
  var b = String(right);
  var negativeA = a.charAt(0) === '-';
  var negativeB = b.charAt(0) === '-';
  if (negativeA !== negativeB) { return negativeA ? -1 : 1; }
  var sign = negativeA ? -1 : 1;
  if (negativeA) { a = a.slice(1); b = b.slice(1); }
  if (a.length !== b.length) { return a.length < b.length ? -sign : sign; }
  return a === b ? 0 : (a < b ? -sign : sign);
}

function hash(bytes) {
  var first = 5381;
  var second = 2166136261;
  for (var index = 0; index < bytes.length; ++index) {
    first = ((first * 33) ^ bytes[index]) >>> 0;
    second = Math.imul(second ^ bytes[index], 16777619) >>> 0;
  }
  return first.toString(16) + ':' + second.toString(16) + ':' + bytes.length;
}

function create(protocol, codec) {
  function describe(message, chatId) {
    var content = message && message.content ? message.content : {};
    var kind = Object.prototype.hasOwnProperty.call(protocol.kind, content.kind) ? protocol.kind[content.kind] : protocol.kind.unsupported;
    var sender = '';
    if (message && typeof message.author_signature === 'string' && message.author_signature) {
      sender = message.author_signature;
    } else if (message && message.sender && !(message.sender.type === 'chat' && message.sender.id === chatId)) {
      sender = message.sender.name || message.sender.fallback || '';
    }
    return {
      kind: kind,
      action: Object.prototype.hasOwnProperty.call(protocol.action, content.action) ? protocol.action[content.action] : protocol.action.none,
      duration: Number.isInteger(content.duration) ? content.duration : 0,
      text: typeof content.text === 'string' ? content.text : '',
      extra: typeof content.title === 'string' && content.title ? content.title : typeof content.emoji === 'string' ? content.emoji : '',
      sender: sender
    };
  }

  function chat(value, list, textLimit) {
    var flags = protocol.chat_flag;
    var bits = 0;
    var notifications = value.notifications || {};
    if (notifications.use_default_mute_for === false && notifications.mute_for > 0) { bits |= flags.muted; }
    if (value.positions && value.positions[list] && value.positions[list].is_pinned) { bits |= flags.pinned; }
    if (value.is_marked_unread) { bits |= flags.marked_unread; }
    if (value.unread_mention_count > 0) { bits |= flags.mention; }
    var last = value.last_message;
    var preview = last ? describe(last, value.id) : {kind: protocol.kind.none, action: 0, duration: 0, text: '', extra: '', sender: ''};
    if (last && last.is_outgoing) { bits |= flags.preview_outgoing; }
    if (value.is_saved_messages === true) { bits |= flags.saved; }
    var sendable = value.can_send && typeof value.can_send === 'object' ? value.can_send : {};
    var send = protocol.can_send.unknown;
    if (sendable.text === true) { send = protocol.can_send.allowed; }
    else if (sendable.text === false) {
      send = Object.prototype.hasOwnProperty.call(protocol.can_send, sendable.reason) ? protocol.can_send[sendable.reason] : protocol.can_send.read_only;
    }
    return codec.chat({
      id: value.id,
      title: typeof value.title === 'string' ? value.title : '',
      type: Object.prototype.hasOwnProperty.call(protocol.chat_type, value.type) ? protocol.chat_type[value.type] : protocol.chat_type.unknown,
      flags: bits,
      unread: value.unread_count,
      lastDate: last ? last.date : 0,
      previewKind: preview.kind,
      previewAction: preview.action,
      previewDuration: preview.duration,
      previewSender: last && last.is_outgoing ? '' : preview.sender,
      previewExtra: preview.extra,
      previewText: preview.text,
      send: send
    }, textLimit);
  }

  function forwardName(origin) {
    if (!origin || typeof origin !== 'object') { return ''; }
    var name = typeof origin.name === 'string' && origin.name ? origin.name : typeof origin.fallback === 'string' ? origin.fallback : '';
    var signature = typeof origin.signature === 'string' ? origin.signature : '';
    return name && signature ? name + ' · ' + signature : name || signature;
  }

  function message(value, chatId, textLimit, grouped) {
    var described = describe(value, chatId);
    var mediaFlags = mediaTools.flags(protocol, value) | (grouped && grouped.spoiler ? protocol.media_flag.spoiler : 0);
    var flags = protocol.message_flag;
    var reply = value.reply_to && typeof value.reply_to === 'object' && MESSAGE_PATTERN.test(value.reply_to.message_id || '') ? value.reply_to : null;
    return codec.message({
      id: value.id,
      date: value.date,
      flags: (value.is_outgoing ? flags.outgoing : 0) | (value.edit_date > 0 ? flags.edited : 0) |
        (value.sending_state === 'pending' ? flags.pending : 0) | (value.sending_state === 'failed' ? flags.failed : 0) |
        (reply ? flags.reply : 0),
      replyId: reply ? reply.message_id : '',
      replySender: reply && typeof reply.sender_name === 'string' ? reply.sender_name : '',
      replyText: reply && typeof reply.text === 'string' ? reply.text : '',
      forwardFrom: forwardName(value.forward_from),
      kind: described.kind,
      action: described.action,
      duration: described.duration,
      sender: described.sender,
      extra: described.extra,
      text: described.text,
      media: mediaFlags,
      album: mediaTools.albumKey(value.content && value.content.media ? value.content.media.album_id : null),
      mediaCount: grouped ? grouped.count : mediaTools.inner(value.content && value.content.media),
      signature: typeof value.author_signature === 'string' ? value.author_signature : ''
    }, textLimit);
  }

  function messages(items, chatId, textLimit) {
    return mediaTools.group(items.filter(function(item) { return item && MESSAGE_PATTERN.test(item.id); })).map(function(entry) {
      var bytes = message(entry.message, chatId, textLimit, entry);
      return {id: entry.message.id, bytes: bytes, hash: hash(bytes)};
    });
  }

  function chats(items, list, textLimit) {
    return items.filter(function(item) { return item && CHAT_PATTERN.test(item.id); }).map(function(item) {
      var bytes = chat(item, list, textLimit);
      return {id: item.id, bytes: bytes, hash: hash(bytes), title: typeof item.title === 'string' ? item.title : ''};
    });
  }

  function connectionState(name) {
    var states = protocol.connection;
    if (name === 'ready') { return states.ready; }
    if (name === 'updating') { return states.updating; }
    return states.connecting;
  }

  function counter(value) { return Number.isInteger(value) && value > 0 ? value : 0; }

  function summary(data, proxy) {
    var unread = data.unread && typeof data.unread === 'object' ? data.unread : {};
    return codec.summary({connection: connectionState(data.connection), proxy: proxy === true, unreadChats: counter(unread.chats),
      unreadMessages: counter(unread.messages)});
  }

  function accountState(value) {
    var states = protocol.account_state;
    var runtime = value.runtime || {};
    if (value.lifecycle === 'removing' || value.lifecycle === 'removed') { return states.removing; }
    if (value.lifecycle === 'logout_pending') { return states.logging_out; }
    if (value.lifecycle !== 'active' || !runtime.available) { return states.connecting; }
    if (runtime.authorization_state === 'ready') { return states.ready; }
    if (NEEDS_LOGIN.indexOf(runtime.authorization_state) !== -1) { return states.needs_login; }
    return states.connecting;
  }

  function accounts(list, defaultAccount) {
    return list.filter(function(value) { return value && ACCOUNT_PATTERN.test(value.id); }).slice(0, 8).map(function(value) {
      var bytes = codec.account({id: value.id, name: accountInfo.name(value), state: accountState(value),
        flags: value.id === defaultAccount ? protocol.account_flag.default : 0});
      return {id: value.id, bytes: bytes, hash: hash(bytes), ready: accountState(value) === protocol.account_state.ready,
        generation: typeof value.authorization_generation === 'number' ? value.authorization_generation : null};
    });
  }

  function pageFlags(data) {
    var flags = protocol.flag;
    var value = 0;
    if (data.has_more === true) { value |= flags.has_more; }
    if (data.has_more === null || data.has_more === undefined) { value |= flags.has_more_unknown; }
    if (data.partial === true) { value |= flags.partial; }
    if (data.local_exhausted === true) { value |= flags.local_exhausted; }
    if (data.refresh === 'queued' || data.refresh === 'pending') { value |= flags.refresh_pending; }
    if (typeof data.connection === 'string' && data.connection !== 'ready') { value |= flags.connection_not_ready; }
    return value;
  }

  return {describe: describe, chat: chat, message: message, messages: messages, chats: chats, summary: summary, accounts: accounts,
    accountState: accountState, connectionState: connectionState, pageFlags: pageFlags};
}

module.exports = {create: create, compareId: compareId, hash: hash, ACCOUNT_PATTERN: ACCOUNT_PATTERN, CHAT_PATTERN: CHAT_PATTERN,
  MESSAGE_PATTERN: MESSAGE_PATTERN};
