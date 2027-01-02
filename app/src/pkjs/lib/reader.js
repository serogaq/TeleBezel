'use strict';
var composeFactory = require('./compose');
var mediaTools = require('./media');
var message = require('./message');
var recordsModule = require('./records');

var ACCOUNT_PATTERN = recordsModule.ACCOUNT_PATTERN;
var CHAT_PATTERN = recordsModule.CHAT_PATTERN;
var MESSAGE_PATTERN = recordsModule.MESSAGE_PATTERN;
var RETRY_WINDOW_MS = 8000;
var RETRY_WAIT_LIMIT_S = 5;
var TEXT_CACHE_LIMIT = 300;
var TITLE_CACHE_LIMIT = 500;
var FULL_TEXT_LIMIT = 16384;
var MEDIA_WAIT_MS = 4000;
var MEDIA_POLL_MS = 1000;

function create(options) {
  var protocol = options.protocol;
  var codec = options.codec;
  var records = recordsModule.create(protocol, codec);
  var link = options.link;
  var sync = options.sync;
  var now = options.now || Date.now;
  var setTimer = options.setTimeout || setTimeout;
  var clearTimer = options.clearTimeout || clearTimeout;
  var inboxSize = 0;
  var slots = {};
  var chatCursors = {};
  var texts = {};
  var textOrder = [];
  var titles = {};
  var titleOrder = [];
  var mediaCache = mediaTools.createCache();
  var mediaStream = 0;

  function budget() {
    var size = inboxSize > 0 ? inboxSize : 2048;
    return Math.max(256, Math.min(size, 8192) - 96);
  }

  function report(sequence, code, detail) {
    if (code !== protocol.result.ok && options.log) { options.log('TeleBezel request ' + sequence + ' result ' + code + (detail ? ' (' + detail + ')' : '')); }
  }

  function respond(sequence, code, list, flags, retryAfter) {
    report(sequence, code, respond.detail);
    respond.detail = null;
    var chunks = code === protocol.result.ok ? codec.pack(list || [], budget()) : [[]];
    chunks.forEach(function(chunk, index) {
      var payload = {
        RESPONSE_KIND: protocol.response.data,
        REQUEST_SEQ: sequence,
        RESULT_CODE: code,
        CHUNK_INDEX: index,
        CHUNK_TOTAL: chunks.length,
        PAGE_FLAGS: flags || 0
      };
      if (chunk.length > 0) { payload.PAYLOAD = chunk; }
      if (retryAfter) { payload.RETRY_AFTER = Math.min(retryAfter, 3600); }
      options.transport.send(payload, sequence, 'urgent');
    });
  }

  function failureCode(result) {
    var code = result.code;
    var codes = protocol.result;
    if (code === 'config.invalid') { return codes.config_invalid; }
    if (code === 'auth.insufficient_scope') { return codes.wrong_token_type; }
    if (result.status === 401 || code === 'auth.unauthorized') { return codes.api_unauthorized; }
    if (code === 'authorization.invalid_state') { return codes.account_needs_login; }
    if (code === 'account.not_found' || code === 'account.gone') { return codes.account_gone; }
    if (code === 'chat.not_found') { return codes.chat_not_found; }
    if (code === 'rate_limit.exceeded') { return codes.rate_limited; }
    if (code === 'message.send_rate_limited') { return codes.send_rate_limited; }
    if (code === 'interest.limit_reached') { return codes.too_many_views; }
    if (code === 'message.cache_miss' || code === 'message.not_found') { return codes.message_unavailable; }
    if (result.action === 'resync') { return codes.cursor_lost; }
    if (code === 'network.unavailable') { return codes.backend_unavailable; }
    if (code === 'response.invalid') { return result.status >= 500 ? codes.backend_not_ready : codes.protocol_error; }
    if (result.action === 'retry') { return codes.busy; }
    if (result.status >= 500) { return codes.backend_unavailable; }
    return codes.protocol_error;
  }

  function stop(slot) {
    slot.cancelled = true;
    if (slot.handle) { slot.handle.abort(); }
    if (slot.timer) { clearTimer(slot.timer); }
  }

  function begin(slotName, sequence, account) {
    if (slotName && slots[slotName]) {
      stop(slots[slotName]);
      options.transport.cancel(slots[slotName].sequence);
    }
    var slot = {sequence: sequence, token: link.token(), started: now(), handle: null, timer: null, cancelled: false, account: account || null};
    if (slotName) { slots[slotName] = slot; }
    return slot;
  }

  function live(slotName, slot) {
    return !slot.cancelled && link.live(slot.token) && (!slotName || slots[slotName] === slot);
  }

  function finish(slotName, slot) { if (slotName && slots[slotName] === slot) { delete slots[slotName]; } }

  function call(slotName, slot, operation, done) {
    var retried = false;
    function attempt() {
      slot.timer = null;
      slot.handle = operation(function(result) {
        slot.handle = null;
        if (!live(slotName, slot)) { return; }
        if (!result.ok && result.action === 'retry' && !retried && result.code !== 'rate_limit.exceeded') {
          var wait = result.retryAfter === null || result.retryAfter === undefined ? 1 : result.retryAfter;
          if (wait <= RETRY_WAIT_LIMIT_S && now() - slot.started + wait * 1000 < RETRY_WINDOW_MS + RETRY_WAIT_LIMIT_S * 1000 &&
              now() - slot.started < RETRY_WINDOW_MS) {
            retried = true;
            slot.timer = setTimer(attempt, wait * 1000);
            return;
          }
        }
        try {
          done(result);
        } catch (error) {
          respond.detail = 'exception ' + (error && error.message ? error.message : String(error));
          respond(slot.sequence, protocol.result.protocol_error);
        }
      });
    }
    attempt();
  }

  function settingsOrFail(sequence) {
    var value = options.settings.load(options.storage);
    var valid = options.settings.validate(value);
    if (!valid.ok) {
      respond(sequence, valid.missing ? protocol.result.config_missing : protocol.result.config_invalid);
      return null;
    }
    return value;
  }

  function reject(sequence, payload, keys) {
    respond.detail = 'rejected ' + message.describe(payload, keys) + ' received ' + Object.keys(payload).sort().join(',');
    respond(sequence, protocol.result.protocol_error);
  }

  function fail(sequence, result) {
    respond.detail = 'http ' + result.status + ' ' + result.code;
    respond(sequence, failureCode(result), null, 0, result.code === 'rate_limit.exceeded' || result.code === 'interest.limit_reached' ? result.retryAfter || 5 : 0);
  }

  function prefsRecord(value, preferences) {
    return codec.prefs({
      defaultAccount: typeof preferences.default_account_id === 'string' ? preferences.default_account_id : '',
      chatList: value.showArchive && preferences.chat_list === 'archive' ? protocol.list.archive : protocol.list.main,
      host: value.address,
      showArchive: value.showArchive,
      unreadMode: value.unreadMode === 'messages' ? protocol.unread_mode.messages : protocol.unread_mode.chats,
      photoMode: value.photoMode === 'manual' ? protocol.photo_mode.manual : protocol.photo_mode.auto
    });
  }

  function bootstrap(sequence) {
    var slot = begin('bootstrap', sequence);
    var value = settingsOrFail(sequence);
    if (!value) { finish('bootstrap', slot); return; }
    call('bootstrap', slot, function(callback) { return options.api.preferences(value, callback); }, function(preferences) {
      if (!preferences.ok) { finish('bootstrap', slot); fail(sequence, preferences); return; }
      call('bootstrap', slot, function(callback) { return options.api.accounts(value, callback); }, function(accounts) {
        finish('bootstrap', slot);
        if (!accounts.ok) { fail(sequence, accounts); return; }
        if (!Array.isArray(accounts.data)) {
          respond.detail = 'accounts are not a list';
          respond(sequence, protocol.result.protocol_error);
          return;
        }
        var defaultAccount = typeof preferences.data.default_account_id === 'string' ? preferences.data.default_account_id : '';
        var items = records.accounts(accounts.data, defaultAccount);
        if (sync) { sync.pulledAccounts(items, defaultAccount); }
        respond(sequence, protocol.result.ok, [prefsRecord(value, preferences.data)].concat(items.map(function(item) { return item.bytes; })), 0);
      });
    });
  }

  function rememberTitle(account, chat, title) {
    var key = account + '|' + chat;
    if (!Object.prototype.hasOwnProperty.call(titles, key)) { titleOrder.push(key); }
    titles[key] = title;
    while (titleOrder.length > TITLE_CACHE_LIMIT) { delete titles[titleOrder.shift()]; }
  }

  function limits(payload, defaultPage, defaultText, maxText) {
    var page = Number.isInteger(payload.PAGE_LIMIT) ? payload.PAGE_LIMIT : defaultPage;
    var textLimit = Number.isInteger(payload.TEXT_LIMIT) ? payload.TEXT_LIMIT : defaultText;
    return {page: Math.max(1, Math.min(50, page)), text: Math.max(16, Math.min(maxText, textLimit))};
  }

  function chats(sequence, payload) {
    var ops = protocol.page_op;
    var account = payload.ACCOUNT_ID;
    var list = payload.LIST === protocol.list.archive ? 'archive' : 'main';
    var op = payload.PAGE_OP;
    if (!ACCOUNT_PATTERN.test(account || '')) { reject(sequence, payload, ['ACCOUNT_ID']); return; }
    var bounds = limits(payload, 20, 80, Math.max(16, Math.min(512, budget() - 200)));
    var key = account + '|' + list;
    var state = chatCursors[key] || {};
    var cursor = null;
    if (op === ops.next) {
      if (!state.next) { respond(sequence, protocol.result.cursor_lost); return; }
      cursor = state.next;
    } else if (op === ops.retry) {
      cursor = state.retry || null;
    } else if (op !== ops.first && op !== ops.refresh) {
      reject(sequence, payload, ['PAGE_OP']);
      return;
    }
    var value = settingsOrFail(sequence);
    if (!value) { return; }
    if (sync) { sync.limits({chatsText: bounds.text, chatsPage: bounds.page}); }
    var mark = sync ? sync.mark() : 0;
    var slot = begin('chats', sequence, account);
    call('chats', slot, function(callback) {
      return options.api.chats(value, account, {list: list, limit: bounds.page, cursor: cursor}, callback);
    }, function(result) {
      finish('chats', slot);
      if (!result.ok) {
        if (failureCode(result) === protocol.result.cursor_lost) { delete chatCursors[key]; }
        fail(sequence, result);
        return;
      }
      var data = result.data;
      if (options.updates) { options.updates.adopt(account, data.updates_cursor); }
      chatCursors[key] = {next: data.next_cursor || null, retry: data.partial ? data.retry_cursor || cursor : null};
      var summary = records.summary(data, sync ? sync.proxy(account) : false);
      var items = records.chats(Array.isArray(data.items) ? data.items : [], list, bounds.text);
      items.forEach(function(item) { rememberTitle(account, item.id, item.title); });
      if (sync) { sync.pulledChats(account, list, items, summary, cursor && (op === ops.next || op === ops.retry) ? ops.next : ops.first, mark); }
      respond(sequence, protocol.result.ok, [summary].concat(items.map(function(item) { return item.bytes; })), records.pageFlags(data));
    });
  }

  function remember(account, chat, item) {
    var key = account + '|' + chat + '|' + item.id;
    if (!Object.prototype.hasOwnProperty.call(texts, key)) { textOrder.push(key); }
    texts[key] = item;
    while (textOrder.length > TEXT_CACHE_LIMIT) { delete texts[textOrder.shift()]; }
  }

  function history(sequence, payload) {
    var ops = protocol.page_op;
    var account = payload.ACCOUNT_ID;
    var chat = payload.ENTITY_ID;
    var op = payload.PAGE_OP;
    if (!ACCOUNT_PATTERN.test(account || '') || !CHAT_PATTERN.test(chat || '')) { reject(sequence, payload, ['ACCOUNT_ID', 'ENTITY_ID']); return; }
    var bounds = limits(payload, 20, 300, Math.max(16, Math.min(1024, budget() - 200)));
    var params = {view_id: options.leases.viewId(), limit: bounds.page};
    var older = op === ops.next || op === ops.retry || op === ops.recheck;
    if (older) {
      if (!MESSAGE_PATTERN.test(payload.MESSAGE_ID || '')) { respond(sequence, protocol.result.cursor_lost); return; }
      params.before_message_id = payload.MESSAGE_ID;
    } else if (op !== ops.first && op !== ops.refresh) {
      reject(sequence, payload, ['PAGE_OP']);
      return;
    }
    var value = settingsOrFail(sequence);
    if (!value) { return; }
    if (sync) { sync.limits({historyText: bounds.text, historyPage: bounds.page}); }
    var mark = sync ? sync.mark() : 0;
    var slot = begin('history', sequence, account);
    call('history', slot, function(callback) { return options.api.history(value, account, chat, params, callback); }, function(result) {
      finish('history', slot);
      if (!result.ok) {
        fail(sequence, result);
        return;
      }
      var data = result.data;
      if (options.updates) { options.updates.adopt(account, data.updates_cursor); }
      var items = (Array.isArray(data.items) ? data.items : []).filter(function(item) { return item && MESSAGE_PATTERN.test(item.id); });
      items.forEach(function(item) { remember(account, chat, item); });
      var built = records.messages(items, chat, bounds.text);
      if (sync) { sync.pulledHistory(account, chat, built, older ? ops.next : op, mark); }
      respond(sequence, protocol.result.ok, built.map(function(item) { return item.bytes; }), records.pageFlags(data));
    });
  }

  function fullText(sequence, payload) {
    var account = payload.ACCOUNT_ID;
    var chat = payload.ENTITY_ID;
    var id = payload.MESSAGE_ID;
    if (!ACCOUNT_PATTERN.test(account || '') || !CHAT_PATTERN.test(chat || '') || !MESSAGE_PATTERN.test(id || '')) {
      reject(sequence, payload, ['ACCOUNT_ID', 'ENTITY_ID', 'MESSAGE_ID']);
      return;
    }
    var limit = Math.max(16, Math.min(FULL_TEXT_LIMIT, Number.isInteger(payload.TEXT_LIMIT) ? payload.TEXT_LIMIT : 4096));
    function send(item) {
      var encoded = options.text.encode(records.describe(item, chat).text, limit);
      var parts = options.text.splitUtf8(encoded.bytes, budget() - 8);
      respond(sequence, protocol.result.ok, parts.map(codec.text), encoded.truncated ? protocol.flag.truncated : 0);
    }
    var cached = texts[account + '|' + chat + '|' + id];
    var slot = begin('message', sequence, account);
    if (cached) { finish('message', slot); send(cached); return; }
    var value = settingsOrFail(sequence);
    if (!value) { finish('message', slot); return; }
    call('message', slot, function(callback) {
      return options.api.message(value, account, chat, id, {view_id: options.leases.viewId()}, callback);
    }, function(result) {
      finish('message', slot);
      if (!result.ok) {
        fail(sequence, result);
        return;
      }
      if (!result.data.item || typeof result.data.item !== 'object') { respond(sequence, protocol.result.protocol_error); return; }
      remember(account, chat, result.data.item);
      send(result.data.item);
    });
  }

  function sendMedia(sequence, info, bytes, offset) {
    var source = mediaTools.stream(codec, info, bytes, offset, budget());
    var index = 0;
    options.transport.stream(sequence, function() {
      var payload = source.next();
      if (!payload) { return null; }
      return {RESPONSE_KIND: protocol.response.data, REQUEST_SEQ: sequence, RESULT_CODE: protocol.result.ok, CHUNK_INDEX: index++,
        CHUNK_TOTAL: source.total, PAGE_FLAGS: 0, PAYLOAD: payload};
    });
  }

  function mediaState(name) {
    return Object.prototype.hasOwnProperty.call(protocol.media_state, name) ? protocol.media_state[name] : protocol.media_state.unavailable;
  }

  function media(sequence, payload) {
    var account = payload.ACCOUNT_ID;
    var chat = payload.ENTITY_ID;
    var id = payload.MESSAGE_ID;
    var spec = mediaTools.parseSpec(protocol, payload.MEDIA_SPEC);
    var index = Number.isInteger(payload.MEDIA_INDEX) ? payload.MEDIA_INDEX : 0;
    var offset = Number.isInteger(payload.MEDIA_OFFSET) && payload.MEDIA_OFFSET > 0 ? payload.MEDIA_OFFSET : 0;
    var tag = Number.isInteger(payload.MEDIA_TAG) ? payload.MEDIA_TAG >>> 0 : 0;
    if (!ACCOUNT_PATTERN.test(account || '') || !CHAT_PATTERN.test(chat || '') || !MESSAGE_PATTERN.test(id || '') || !spec ||
        index < 0 || index >= protocol.limit.album_items) {
      reject(sequence, payload, ['ACCOUNT_ID', 'ENTITY_ID', 'MESSAGE_ID', 'MEDIA_SPEC', 'MEDIA_INDEX']);
      return;
    }
    var value = settingsOrFail(sequence);
    if (!value) { return; }
    var key = [composeFactory.fingerprint(value), account, chat, id, index, spec.width, spec.height, spec.shape, spec.budget, spec.formats,
      spec.reveal ? 1 : 0].join('|');
    if (mediaStream && mediaStream !== sequence) { options.transport.cancel(mediaStream); }
    mediaStream = sequence;
    var slot = begin('media', sequence, account);
    var cached = mediaCache.get(key);
    var params = {index: index, width: spec.width, height: spec.height, shape: spec.shape, budget: spec.budget, formats: spec.formats,
      reveal: spec.reveal ? 1 : 0};
    if (cached && cached.variant) { params.known_variant = cached.variant; }
    function shown(variant, itemId) {
      if (sync) { sync.pulledMedia({account: account, chat: chat, message: id, item: itemId || '', index: index, spec: spec, variant: variant}); }
    }
    function request() {
      call('media', slot, function(callback) { return options.api.media(value, account, chat, id, params, callback); }, function(result) {
        if (!result.ok) {
          finish('media', slot);
          fail(sequence, result);
          return;
        }
        var data = result.data;
        if (data.unchanged === true && cached && data.variant === cached.variant) {
          finish('media', slot);
          shown(cached.variant, cached.info.item);
          sendMedia(sequence, cached.info, cached.bytes, offset && cached.info.tag === tag && offset < cached.bytes.length ? offset : 0);
          return;
        }
        var state = mediaState(data.state);
        var retryAfter = Number.isInteger(data.retry_after) && data.retry_after > 0 ? Math.min(data.retry_after, 30) : 1;
        var waiting = state === protocol.media_state.downloading || state === protocol.media_state.preparing;
        if (waiting && now() - slot.started + retryAfter * 1000 <= MEDIA_WAIT_MS) {
          slot.timer = setTimer(request, Math.max(MEDIA_POLL_MS, Math.min(retryAfter * 1000, MEDIA_WAIT_MS)));
          return;
        }
        finish('media', slot);
        var info = {state: state, index: Number.isInteger(data.index) ? data.index : index, count: Number.isInteger(data.count) ? data.count : 1,
          flags: data.has_spoiler === true ? protocol.media_flag.spoiler : 0, tag: 0, total: 0, retryAfter: waiting ? retryAfter : 0,
          item: MESSAGE_PATTERN.test(data.item_message_id || '') ? data.item_message_id : ''};
        if (state !== protocol.media_state.ready) {
          if (!waiting) { mediaCache.drop(key); }
          sendMedia(sequence, info, [], 0);
          return;
        }
        var rendition = data.rendition && typeof data.rendition === 'object' ? data.rendition : {};
        var bytes = mediaTools.decodeBase64(rendition.bytes_base64);
        if (!bytes || bytes.length < 22 || !Number.isInteger(rendition.tag)) {
          respond.detail = 'invalid rendition';
          respond(sequence, protocol.result.protocol_error);
          return;
        }
        info.tag = rendition.tag >>> 0;
        info.total = bytes.length;
        var variant = typeof data.variant === 'string' ? data.variant : null;
        mediaCache.put({key: key, info: info, bytes: bytes, variant: variant});
        shown(variant, info.item);
        sendMedia(sequence, info, bytes, offset && info.tag === tag && cached && cached.variant === variant && offset < bytes.length ? offset : 0);
      });
    }
    request();
  }

  function mediaCancel(sequence) {
    var slot = slots.media;
    if (slot) {
      stop(slot);
      delete slots.media;
    }
    if (mediaStream) { options.transport.cancel(mediaStream); }
    mediaStream = 0;
    respond(sequence, protocol.result.ok, [], 0);
  }

  function setDefault(sequence, payload) {
    var account = payload.ACCOUNT_ID;
    if (account && !ACCOUNT_PATTERN.test(account)) { reject(sequence, payload, ['ACCOUNT_ID']); return; }
    var value = settingsOrFail(sequence);
    if (!value) { return; }
    var slot = begin(null, sequence);
    call(null, slot, function(callback) {
      return options.api.updatePreferences(value, {default_account_id: account || null}, callback);
    }, function(result) {
      if (!result.ok) { fail(sequence, result); return; }
      respond(sequence, protocol.result.ok, [], 0);
    });
  }

  function handle(raw) {
    var payload = message.normalize(raw);
    try {
      dispatch(payload);
    } catch (error) {
      respond.detail = 'exception ' + (error && error.message ? error.message : String(error));
      respond(payload.REQUEST_SEQ, protocol.result.protocol_error);
    }
  }

  function dispatch(payload) {
    var sequence = payload.REQUEST_SEQ;
    var kinds = protocol.request;
    switch (payload.REQUEST_KIND) {
      case kinds.bootstrap: bootstrap(sequence); break;
      case kinds.chats: chats(sequence, payload); break;
      case kinds.history: history(sequence, payload); break;
      case kinds.message: fullText(sequence, payload); break;
      case kinds.set_default: setDefault(sequence, payload); break;
      case kinds.templates: compose.templates(sequence, payload); break;
      case kinds.draft: compose.draft(sequence, payload); break;
      case kinds.send: compose.send(sequence, payload); break;
      case kinds.send_check: compose.sendCheck(sequence, payload); break;
      case kinds.draft_discard: compose.discard(sequence, payload); break;
      case kinds.media: media(sequence, payload); break;
      case kinds.media_cancel: mediaCancel(sequence); break;
      default: reject(sequence, payload, ['REQUEST_KIND']);
    }
  }

  function reset() {
    Object.keys(slots).forEach(function(name) {
      stop(slots[name]);
      options.transport.cancel(slots[name].sequence);
    });
    slots = {};
    chatCursors = {};
    texts = {};
    textOrder = [];
    titles = {};
    titleOrder = [];
    mediaCache.clear();
    if (mediaStream) { options.transport.cancel(mediaStream); }
    mediaStream = 0;
  }

  function forgetAccount(account) {
    Object.keys(slots).forEach(function(name) {
      if (slots[name].account === account) {
        stop(slots[name]);
        options.transport.cancel(slots[name].sequence);
        if (mediaStream === slots[name].sequence) { mediaStream = 0; }
        delete slots[name];
      }
    });
    Object.keys(chatCursors).forEach(function(key) { if (key.indexOf(account + '|') === 0) { delete chatCursors[key]; } });
    Object.keys(texts).forEach(function(key) { if (key.indexOf(account + '|') === 0) { delete texts[key]; } });
    textOrder = textOrder.filter(function(key) { return key.indexOf(account + '|') !== 0; });
    Object.keys(titles).forEach(function(key) { if (key.indexOf(account + '|') === 0) { delete titles[key]; } });
    titleOrder = titleOrder.filter(function(key) { return key.indexOf(account + '|') !== 0; });
    var value = options.settings.load(options.storage);
    mediaCache.forget(composeFactory.fingerprint(value) + '|' + account + '|');
    compose.forgetAccount(account);
  }

  var compose = composeFactory.create({
    api: options.api,
    settings: options.settings,
    storage: options.storage,
    protocol: protocol,
    codec: codec,
    text: options.text,
    transport: options.transport,
    link: link,
    poll: function(account, done) { if (sync) { sync.poll(account, done); } else { done({ok: false}); } },
    primed: function(account) { return sync ? sync.primed(account) : true; },
    deliver: sync ? sync.deliver : null,
    now: now,
    setTimeout: setTimer,
    clearTimeout: clearTimer,
    random: options.random,
    log: options.log,
    budget: budget,
    failureCode: failureCode,
    reject: reject,
    title: function(account, chat) { return titles[account + '|' + chat] || ''; }
  });
  if (sync) { sync.attach(compose); }

  return {
    handle: handle,
    reset: reset,
    compose: compose,
    forgetAccount: forgetAccount,
    rememberTitle: rememberTitle,
    remember: remember,
    failureCode: failureCode,
    prefsRecord: prefsRecord,
    setInboxSize: function(size) { inboxSize = size; },
    budget: budget
  };
}

module.exports = {create: create};
