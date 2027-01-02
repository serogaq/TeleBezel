'use strict';
var protocol = require('../../src/pkjs/lib/protocol.generated');
var settings = require('../../src/pkjs/lib/settings');
var text = require('../../src/pkjs/lib/text');
var codecFactory = require('../../src/pkjs/lib/codec');
var leasesFactory = require('../../src/pkjs/lib/leases');
var transportFactory = require('../../src/pkjs/lib/transport');
var readerFactory = require('../../src/pkjs/lib/reader');
var updatesFactory = require('../../src/pkjs/lib/updates');
var syncFactory = require('../../src/pkjs/lib/sync');
var recordsFactory = require('../../src/pkjs/lib/records');
var decode = require('./decode');

var NAMES = ['preferences', 'accounts', 'chats', 'history', 'updates', 'message', 'media', 'renewInterest', 'releaseInterest', 'updatePreferences',
  'quickReplies', 'sendMessage', 'sendStatus', 'lookupSend'];

function memoryStorage() {
  var memory = {};
  var storage = {
    failing: false,
    getItem: function(key) { return Object.prototype.hasOwnProperty.call(memory, key) ? memory[key] : null; },
    setItem: function(key, value) {
      if (storage.failing) { throw new Error('quota'); }
      memory[key] = String(value);
    },
    removeItem: function(key) { delete memory[key]; },
    memory: memory
  };
  return storage;
}

function create(options) {
  options = options || {};
  var storage = options.storage || memoryStorage();
  if (options.configured !== false && !options.storage) {
    settings.save(storage, {address: 'tg.example:443', ssl: true, token: 'tb_' + new Array(44).join('a')});
  }
  var messages = [];
  var acked = options.ack !== false;
  var pending = [];
  var pebble = {
    sendAppMessage: function(message, success, failure) {
      messages.push(message);
      if (acked) { success(); } else { pending.push({success: success, failure: failure}); }
    }
  };
  var calls = [];
  var clock = {now: 1000, timers: []};
  var random = options.random || (function() {
    var seed = 7;
    return function() {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647;
    };
  })();
  function api(name) {
    return function() {
      var args = Array.prototype.slice.call(arguments);
      var call = {name: name, args: args, callback: args[args.length - 1], aborted: false, answered: false};
      calls.push(call);
      return {abort: function() { call.aborted = true; }};
    };
  }
  var fakeApi = {};
  NAMES.forEach(function(name) { fakeApi[name] = api(name); });
  function setTimer(callback, delay) {
    var timer = {callback: callback, at: clock.now + (delay || 0)};
    clock.timers.push(timer);
    return timer;
  }
  function clearTimer(timer) { clock.timers = clock.timers.filter(function(item) { return item !== timer; }); }
  var codec = codecFactory.create(protocol);
  var transport = transportFactory.create(pebble, {now: function() { return clock.now; }, setTimeout: setTimer, clearTimeout: clearTimer});
  var link = syncFactory.createLink(random);
  var leases = leasesFactory.create(storage, function() { return 0.5; }, {setTimeout: setTimer, clearTimeout: clearTimer});
  var updates = updatesFactory.create({api: fakeApi});
  var reader = null;
  var forgotten = [];
  var sync = options.sync === false ? null : syncFactory.create({api: fakeApi, settings: settings, storage: storage, protocol: protocol, codec: codec,
    records: recordsFactory.create(protocol, codec), link: link, transport: transport, leases: leases, updates: updates, now: function() { return clock.now; },
    setTimeout: setTimer, clearTimeout: clearTimer, random: random, log: options.log,
    budget: function() { return reader.budget(); }, failureCode: function(result) { return reader.failureCode(result); },
    remember: function(account, chat, item) { reader.remember(account, chat, item); },
    title: function(account, chat, title) { reader.rememberTitle(account, chat, title); },
    forget: function(account) { forgotten.push(account); reader.forgetAccount(account); }});
  reader = readerFactory.create({api: fakeApi, settings: settings, storage: storage, protocol: protocol, codec: codec, text: text, transport: transport,
    leases: leases, updates: updates, link: link, sync: sync, now: function() { return clock.now; }, setTimeout: setTimer, clearTimeout: clearTimer,
    random: random, log: options.log});
  reader.setInboxSize(options.inbox || 512);
  var stack = {
    protocol: protocol, codec: codec, reader: reader, sync: sync, link: link, transport: transport, leases: leases, updates: updates, storage: storage,
    calls: calls, messages: messages, clock: clock, settings: settings, forgotten: forgotten,
    request: function(payload) { reader.handle(payload); },
    named: function(name) { return calls.filter(function(call) { return call.name === name; }); },
    last: function(name) { var list = stack.named(name); return list[list.length - 1]; },
    open: function(name) { return calls.filter(function(call) { return call.name === name && !call.answered && !call.aborted; }); },
    reply: function(name, result, index) {
      var matching = calls.filter(function(call) { return call.name === name; });
      var call = matching[index === undefined ? matching.length - 1 : index];
      call.answered = true;
      call.callback(result);
    },
    answer: function(name, result) {
      var call = stack.open(name)[0];
      if (!call) { throw new Error('no open ' + name + ' call'); }
      call.answered = true;
      call.callback(result);
      return call;
    },
    advance: function(ms) {
      var target = clock.now + ms;
      while (true) {
        var due = clock.timers.filter(function(timer) { return timer.at <= target; }).sort(function(left, right) { return left.at - right.at; })[0];
        if (!due) { break; }
        clock.timers = clock.timers.filter(function(timer) { return timer !== due; });
        clock.now = Math.max(clock.now, due.at);
        due.callback();
      }
      clock.now = target;
    },
    response: function(sequence) { return decode.collect(protocol, messages, sequence); },
    batches: function() {
      return messages.filter(function(message) { return message.RESPONSE_KIND === protocol.response.batch; }).map(function(message) {
        return {seq: message.REQUEST_SEQ, records: decode.decode(protocol, message.PAYLOAD)};
      });
    },
    lastBatch: function() { var list = stack.batches(); return list[list.length - 1] || null; },
    flush: function() {
      while (pending.length) { pending.shift().success(); }
    },
    nack: function() { pending.shift().failure(); },
    ackOne: function() { pending.shift().success(); },
    hello: function(instance, seq) { return sync.hello(instance || 0, seq || 0); },
    interest: function(value) {
      sync.interest({ACCOUNT_ID: value.account || '', LIST: value.list === 'archive' ? protocol.list.archive : protocol.list.main, ENTITY_ID: value.chat || '',
        VIEW: value.view, MESSAGE_ID: value.message || '', MEDIA_INDEX: value.index || 0,
        SYNC_FLAGS: value.flags === undefined ? protocol.sync_flag.focus : value.flags});
    },
    ack: function(outcome, batch, viewLength) {
      var target = batch || stack.lastBatch();
      var payload = {INSTANCE: link.instance(), BATCH_SEQ: target.seq, OUTCOME: outcome === undefined ? protocol.outcome.applied : outcome};
      if (viewLength !== undefined) { payload.VIEW_LENGTH = viewLength; }
      sync.applied(payload);
    }
  };
  return stack;
}

function ok(data) { return {ok: true, status: 200, data: data}; }
function failure(status, code, retryAfter) {
  var apiModule = require('../../src/pkjs/lib/api');
  return {ok: false, status: status, code: code, retryAfter: retryAfter === undefined ? null : retryAfter, action: apiModule.classify(protocol, status, code),
    data: null};
}

module.exports = {create: create, ok: ok, failure: failure, memoryStorage: memoryStorage};
