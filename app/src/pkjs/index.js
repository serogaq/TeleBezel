'use strict';
var Clay = require('@rebble/clay');
var protocol = require('./lib/protocol.generated');
var settings = require('./lib/settings');
var text = require('./lib/text');
var codec = require('./lib/codec').create(protocol);
var compose = require('./lib/compose');
var syncFactory = require('./lib/sync');
function log(line) { console.log(line); }
var api = require('./lib/api').create(XMLHttpRequest, settings, protocol, Date.now, log);
var transport = require('./lib/transport').create(Pebble);
var link = syncFactory.createLink();
var leases = require('./lib/leases').create(localStorage);
var updates = require('./lib/updates').create({api: api});
var records = require('./lib/records').create(protocol, codec);
var reader = null;
var sync = syncFactory.create({api: api, settings: settings, storage: localStorage, protocol: protocol, codec: codec, records: records, link: link,
  transport: transport, leases: leases, updates: updates, log: log, budget: function() { return reader.budget(); },
  failureCode: function(result) { return reader.failureCode(result); }, remember: function(account, chat, item) { reader.remember(account, chat, item); },
  title: function(account, chat, title) { reader.rememberTitle(account, chat, title); }, forget: function(account) { reader.forgetAccount(account); }});
reader = require('./lib/reader').create({api: api, settings: settings, storage: localStorage, protocol: protocol, codec: codec, text: text,
  transport: transport, leases: leases, updates: updates, link: link, sync: sync, log: log});
require('./lib/runtime').create({Pebble: Pebble, Clay: Clay, storage: localStorage, protocol: protocol, settings: settings, transport: transport, reader: reader,
  api: api, sync: sync, link: link, namespace: compose.namespace, configPage: require('./lib/config-page'), localization: require('./lib/localization'),
  locales: require('./lib/settings-locales.generated'), getLocale: function() { return typeof navigator !== 'undefined' && navigator.language ? navigator.language : 'en'; }}).register();
