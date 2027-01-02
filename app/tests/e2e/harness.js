'use strict';
var protocol = require('../../src/pkjs/lib/protocol.generated');
var settings = require('../../src/pkjs/lib/settings');
var text = require('../../src/pkjs/lib/text');
var codec = require('../../src/pkjs/lib/codec').create(protocol);
var compose = require('../../src/pkjs/lib/compose');
var apiFactory = require('../../src/pkjs/lib/api');
var transportFactory = require('../../src/pkjs/lib/transport');
var leasesFactory = require('../../src/pkjs/lib/leases');
var readerFactory = require('../../src/pkjs/lib/reader');
var runtimeFactory = require('../../src/pkjs/lib/runtime');
var updatesFactory = require('../../src/pkjs/lib/updates');
var recordsFactory = require('../../src/pkjs/lib/records');
var syncFactory = require('../../src/pkjs/lib/sync');
var XMLHttpRequest = require('../helpers/xhr');
var decode = require('../helpers/decode');

function waitFor(check, timeout, label) {
  return new Promise(function(resolve, reject) {
    var started = Date.now();
    (function poll() {
      var value = check();
      if (value) { resolve(value); return; }
      if (Date.now() - started > timeout) { reject(new Error('timeout waiting for ' + label)); return; }
      setTimeout(poll, 20);
    })();
  });
}

function create(address, token, options) {
  options = options || {};
  var memory = options.memory || {};
  var storage = {getItem: function(key) { return Object.prototype.hasOwnProperty.call(memory, key) ? memory[key] : null; },
    setItem: function(key, value) { memory[key] = String(value); }, removeItem: function(key) { delete memory[key]; }};
  if (!options.memory || !memory[settings.STORAGE_KEY]) { settings.save(storage, {address: address, ssl: false, token: token}); }
  var events = {};
  var messages = [];
  var logs = [];
  var harness = null;
  var pebble = {
    addEventListener: function(name, callback) { events[name] = callback; },
    sendAppMessage: function(message, success) {
      messages.push(message);
      setImmediate(function() {
        success();
        if (message.RESPONSE_KIND === protocol.response.batch && harness.watch) { harness.watch(message); }
      });
    },
    openURL: function() {}
  };
  var log = function(line) { logs.push(line); };
  var api = apiFactory.create(XMLHttpRequest, settings, protocol, Date.now, log);
  var transport = transportFactory.create(pebble);
  var link = syncFactory.createLink();
  var leases = leasesFactory.create(storage);
  var updates = updatesFactory.create({api: api});
  var reader = null;
  var sync = syncFactory.create({api: api, settings: settings, storage: storage, protocol: protocol, codec: codec, records: recordsFactory.create(protocol, codec),
    link: link, transport: transport, leases: leases, updates: updates, log: log, budget: function() { return reader.budget(); },
    failureCode: function(result) { return reader.failureCode(result); }, remember: function(account, chat, item) { reader.remember(account, chat, item); },
    title: function(account, chat, title) { reader.rememberTitle(account, chat, title); }});
  reader = readerFactory.create({api: api, settings: settings, storage: storage, protocol: protocol, codec: codec, text: text, transport: transport,
    leases: leases, updates: updates, link: link, sync: sync, log: log});
  runtimeFactory.create({Pebble: pebble, Clay: function() {}, storage: storage, protocol: protocol, settings: settings, transport: transport, reader: reader,
    api: api, sync: sync, link: link, namespace: compose.namespace, configPage: {build: function() { return []; }}, localization: {resolve: function() { return {}; }},
    locales: {en: {}}, getLocale: function() { return 'en'; }}).register();
  events.ready();
  var sequence = 0;
  function send(payload) {
    payload.REQUEST_SEQ = ++sequence;
    events.appmessage({payload: payload});
    return sequence;
  }
  function request(payload, timeout) {
    var current = send(payload);
    return waitFor(function() {
      var response = decode.collect(protocol, messages, current);
      return response && response.chunks.length === response.chunks[0].CHUNK_TOTAL ? response : null;
    }, timeout || 30000, 'request ' + current);
  }
  function batches() {
    return messages.filter(function(message) { return message.RESPONSE_KIND === protocol.response.batch; });
  }
  harness = {
    request: request, send: send, messages: messages, logs: logs, storage: storage, memory: memory, link: link, sync: sync, waitFor: waitFor,
    batches: batches,
    raw: function(payload) { events.appmessage({payload: payload}); },
    watch: null,
    hello: function(instance, batch) {
      var current = send({REQUEST_KIND: protocol.request.hello, INBOX_SIZE: options.inbox || 2048, INSTANCE: instance || 0, BATCH_SEQ: batch || 0});
      return waitFor(function() {
        return messages.filter(function(message) { return message.RESPONSE_KIND === protocol.response.ready && message.REQUEST_SEQ === current; })[0];
      }, 2000, 'ready');
    },
    interest: function(value) {
      send({REQUEST_KIND: protocol.request.interest, ACCOUNT_ID: value.account || '', LIST: value.list || 0, ENTITY_ID: value.chat || '',
        VIEW: value.view, MESSAGE_ID: value.message || '', MEDIA_INDEX: value.index || 0, SYNC_FLAGS: value.flags === undefined ? protocol.sync_flag.focus : value.flags});
    },
    ack: function(message, outcome, length) {
      send({REQUEST_KIND: protocol.request.applied, INSTANCE: link.instance(), BATCH_SEQ: message.REQUEST_SEQ,
        OUTCOME: outcome === undefined ? protocol.outcome.applied : outcome, VIEW_LENGTH: length || 0});
    },
    autoAck: function() {
      harness.watch = function(message) { harness.ack(message); };
    }
  };
  return harness;
}

module.exports = {create: create, waitFor: waitFor, decode: decode};
