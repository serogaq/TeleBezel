'use strict';
var diff = require('./diff');
var recordsModule = require('./records');

var TEMPO_ACTIVE_MS = 2000;
var TEMPO_QUIET_MS = 5000;
var TEMPO_IDLE_MS = 15000;
var TEMPO_BACKGROUND_MS = 30000;
var QUIET_AFTER_MS = 30000;
var BACKOFF_MS = [1000, 2000, 4000, 8000, 15000, 30000];
var PAGES_BEFORE_YIELD = 3;
var READ_SPACING_MS = 3000;
var READ_BUDGET = 30;
var READ_WINDOW_MS = 60000;
var ACK_TIMEOUT_MS = 5000;
var ACK_ATTEMPTS = 3;
var PROBE_MS = 15000;
var DEFER_DELAY_MS = 1000;
var DIRTY_IDS = 16;
var CHATS_WINDOW = 50;
var ACCOUNTS_INTERVAL_MS = 60000;
var STALE_AFTER_FAILURES = 2;

function createLink(random) {
  random = random || Math.random;
  var epoch = 0;
  var generation = 0;
  var instance = 0;
  function fresh() {
    var value = 0;
    while (!value) { value = Math.floor(random() * 0x7FFFFFFF); }
    return value;
  }
  instance = fresh();
  return {
    instance: function() { return instance; },
    generation: function() { return generation; },
    hello: function() { return ++generation; },
    token: function() { return epoch; },
    live: function(token) { return token === epoch; },
    reset: function() { ++epoch; }
  };
}

function create(options) {
  var protocol = options.protocol;
  var codec = options.codec;
  var records = options.records || recordsModule.create(protocol, codec);
  var link = options.link;
  var now = options.now || Date.now;
  var setTimer = options.setTimeout || setTimeout;
  var clearTimer = options.clearTimeout || clearTimeout;
  var random = options.random || Math.random;
  var views = protocol.view;
  var compose = null;
  var interest = null;
  var connected = false;
  var accounts = {};
  var shadows = {};
  var jobs = [];
  var inflight = null;
  var deferred = null;
  var seq = 0;
  var marks = 0;
  var reading = null;
  var readAt = {};
  var readLog = [];
  var readTimer = null;
  var accountsTimer = null;
  var accountsDefault = '';
  var known = {};
  var gone = {};
  var broken = false;
  var media = null;
  var limits = {chatsText: 100, chatsPage: 20, historyText: 360, historyPage: 20};

  function log(line) { if (options.log) { options.log('TeleBezel sync ' + line); } }

  function settings() {
    var value = options.settings.load(options.storage);
    return options.settings.validate(value).ok ? value : null;
  }

  function listName(value) { return value === protocol.list.archive || value === 'archive' ? 'archive' : 'main'; }
  function chatsKey(account, list) { return 'c|' + account + '|' + listName(list); }
  function historyKey(account, chat) { return 'h|' + account + '|' + chat; }

  function state(account) {
    if (!accounts[account]) {
      accounts[account] = {timer: null, errors: 0, pages: 0, lastChange: now(), status: null, sent: '', dirty: {}, started: false};
    }
    return accounts[account];
  }

  function dirtyOf(account, key) {
    var found = state(account).dirty;
    if (!found[key]) { found[key] = {ids: {}, count: 0, all: false, summary: false, removes: {}, mark: 0}; }
    return found[key];
  }

  function touch(account, key) {
    var entry = dirtyOf(account, key);
    entry.mark = ++marks;
    state(account).lastChange = now();
    return entry;
  }

  function clearDirty(account, key, mark) {
    var found = accounts[account] && accounts[account].dirty[key];
    if (found && found.mark <= mark) { delete accounts[account].dirty[key]; }
  }

  function visible() {
    if (!interest || !interest.account) { return null; }
    if (interest.view === views.chats) { return chatsKey(interest.account, interest.list); }
    if (interest.view >= views.history && interest.chat) { return historyKey(interest.account, interest.chat); }
    return null;
  }

  function tempo(account) {
    if (!interest || interest.account !== account) { return null; }
    if (!(interest.flags & protocol.sync_flag.focus)) { return TEMPO_BACKGROUND_MS; }
    if (interest.flags & protocol.sync_flag.idle) { return TEMPO_IDLE_MS; }
    if (interest.view < views.chats) { return TEMPO_QUIET_MS; }
    return now() - state(account).lastChange > QUIET_AFTER_MS ? TEMPO_QUIET_MS : TEMPO_ACTIVE_MS;
  }

  function backoff(account, retryAfter) {
    var entry = state(account);
    var base = BACKOFF_MS[Math.min(entry.errors - 1, BACKOFF_MS.length - 1)];
    var jitter = Math.floor(base * 0.2 * (random() * 2 - 1));
    return Math.max(base + jitter, (retryAfter || 0) * 1000);
  }

  function schedule(account, delay) {
    var entry = state(account);
    if (entry.timer) { clearTimer(entry.timer); }
    entry.timer = null;
    if (delay === null || delay === undefined) { return; }
    var token = link.token();
    entry.timer = setTimer(function() {
      entry.timer = null;
      if (!link.live(token)) { return; }
      loop(account);
    }, delay);
  }

  function loop(account) {
    if (!interest || interest.account !== account || broken || !connected) { return; }
    poll(account, function(outcome) {
      if (!interest || interest.account !== account) { return; }
      var entry = state(account);
      if (!outcome.ok) {
        schedule(account, backoff(account, outcome.result && outcome.result.retryAfter));
        return;
      }
      if (outcome.hasMore && entry.pages < PAGES_BEFORE_YIELD) {
        ++entry.pages;
        loop(account);
        return;
      }
      if (outcome.hasMore) {
        entry.pages = 0;
        schedule(account, 0);
        return;
      }
      entry.pages = 0;
      schedule(account, tempo(account));
    });
  }

  function poll(account, done) {
    var value = settings();
    if (!value) {
      if (done) { done({ok: false, result: {status: 0, code: 'config.invalid'}}); }
      return;
    }
    var token = link.token();
    options.updates.poll(value, account, function(outcome) {
      if (!link.live(token)) { return; }
      handle(account, outcome);
      if (done) { done(outcome); }
    });
  }

  function statusOp(account, connection, proxy, code) {
    var entry = state(account);
    var stale = code !== protocol.result.ok;
    var key = [connection, proxy ? 1 : 0, stale ? 1 : 0, code].join('|');
    if (entry.sent === key || !interest || interest.account !== account) { return; }
    entry.sent = key;
    enqueue({key: 's|' + account, view: views.none, account: account, ops: [codec.status({connection: records.connectionState(connection),
      proxy: proxy, flags: stale ? protocol.status_flag.stale : 0, code: code})]});
  }

  function failed(account, result) {
    var errors = ++state(account).errors;
    var code = options.failureCode(result);
    var gone = code === protocol.result.account_gone || code === protocol.result.account_needs_login;
    if (errors < STALE_AFTER_FAILURES && !gone) { return; }
    var status = state(account).status || {connection: 'connecting', proxy: false};
    if (gone) {
      lost(account);
      state(account).errors = errors;
      state(account).status = status;
    }
    statusOp(account, status.connection, status.proxy, code);
  }

  function clearDeferred(predicate) {
    if (!deferred || (predicate && !predicate(deferred.job))) { return; }
    if (deferred.timer) { clearTimer(deferred.timer); }
    deferred = null;
  }

  function forget(account) {
    Object.keys(shadows).forEach(function(key) { if (key.indexOf('|' + account + '|') !== -1) { delete shadows[key]; } });
    if (accounts[account] && accounts[account].timer) { clearTimer(accounts[account].timer); }
    delete accounts[account];
    jobs = jobs.filter(function(job) { return job.account !== account; });
    clearDeferred(function(job) { return job.account === account; });
    if (inflight && inflight.job.account === account) {
      if (inflight.timer) { clearTimer(inflight.timer); }
      options.transport.cancel('b|' + inflight.seq);
      inflight = null;
    }
    if (reading && reading.account === account) {
      if (reading.handle && typeof reading.handle.abort === 'function') { reading.handle.abort(); }
      reading = null;
    }
    if (media && media.account === account) { media = null; }
    options.updates.forget(account);
  }

  function lost(account) {
    if (gone[account]) { return; }
    gone[account] = true;
    forget(account);
    var lease = options.leases.active();
    if (lease && lease.account === account) {
      var value = settings();
      options.leases.release(function(held) { if (value) { options.api.releaseInterest(value, held.account, held.chat, options.leases.viewId(), function() {}); } });
    }
    if (options.forget) { options.forget(account); }
  }

  function observeAccounts(items) {
    var seen = {};
    items.forEach(function(item) {
      seen[item.id] = true;
      var previous = known[item.id];
      if (previous && (!item.ready || (previous.generation !== null && item.generation !== null && previous.generation !== item.generation))) {
        lost(item.id);
        if (interest && interest.account === item.id) {
          statusOp(item.id, 'connecting', false, protocol.result.account_needs_login);
        }
      }
      known[item.id] = item.ready ? {generation: item.generation} : null;
    });
    Object.keys(known).forEach(function(account) {
      if (seen[account]) { return; }
      if (known[account]) {
        lost(account);
        if (interest && interest.account === account) { statusOp(account, 'connecting', false, protocol.result.account_gone); }
      }
      delete known[account];
    });
  }

  function handle(account, outcome) {
    var entry = state(account);
    if (!outcome.ok) {
      failed(account, outcome.result);
      return;
    }
    if (outcome.authorizationGeneration !== null && outcome.authorizationGeneration !== undefined) {
      var prevKnown = known[account];
      if (prevKnown && prevKnown.generation !== null && prevKnown.generation !== outcome.authorizationGeneration) {
        lost(account);
        known[account] = {generation: outcome.authorizationGeneration};
        if (interest && interest.account === account) { statusOp(account, 'connecting', false, protocol.result.account_needs_login); }
        return;
      }
      known[account] = {generation: outcome.authorizationGeneration};
    }
    entry.errors = 0;
    delete gone[account];
    if (outcome.resynced && entry.started) { invalidateAccount(account); }
    entry.started = true;
    var sends = [];
    var connection = outcome.status && typeof outcome.status.connection === 'string' ? outcome.status.connection : null;
    outcome.events.forEach(function(event) {
      if (!event || typeof event !== 'object') { return; }
      switch (event.type) {
        case 'send_changed': sends.push(event); break;
        case 'connection_changed': connection = typeof event.connection === 'string' ? event.connection : connection; break;
        case 'chat_changed': markChats(account, null, event.chat_id); break;
        case 'unread_changed': markChats(account, event.list, null); break;
        case 'message_changed': markMessage(account, event.chat_id, event.message_id); break;
        case 'message_deleted': markRemoved(account, event.chat_id, event.message_id); break;
        case 'media_changed': mediaChanged(account, event); break;
        default: unknown(account);
      }
    });
    if (compose && (sends.length || outcome.resynced)) {
      compose.consume(account, sends, outcome.resynced).forEach(function(change) {
        if (change.state === 'sent' && change.temporary && change.temporary !== change.message) { markRemoved(account, change.chat, change.temporary); }
      });
    }
    var proxy = outcome.status && outcome.status.proxy === true;
    entry.status = {connection: connection || (entry.status ? entry.status.connection : 'connecting'), proxy: proxy};
    statusOp(account, entry.status.connection, proxy, protocol.result.ok);
    pump();
  }

  function shadowKeys(account, prefix) {
    return Object.keys(shadows).filter(function(key) { return key.indexOf(prefix + '|' + account + '|') === 0; });
  }

  function markChats(account, list, chat) {
    var keys = list ? [chatsKey(account, list)] : shadowKeys(account, 'c');
    keys.forEach(function(key) {
      if (!shadows[key]) { return; }
      var entry = touch(account, key);
      if (!chat) { entry.summary = true; return; }
      if (!entry.ids[chat]) {
        entry.ids[chat] = true;
        if (++entry.count > DIRTY_IDS) { entry.all = true; }
      }
    });
  }

  function markMessage(account, chat, message) {
    var key = historyKey(account, chat);
    if (!shadows[key] || !recordsModule.MESSAGE_PATTERN.test(message || '')) { return; }
    var entry = touch(account, key);
    delete entry.removes[message];
    if (!entry.ids[message]) {
      entry.ids[message] = true;
      if (++entry.count > DIRTY_IDS) { entry.all = true; }
    }
    if (media && media.account === account && media.chat === chat && (media.message === message || media.item === message)) { media.check = true; }
  }

  function markRemoved(account, chat, message) {
    var key = historyKey(account, chat);
    var shadow = shadows[key];
    if (!shadow || !recordsModule.MESSAGE_PATTERN.test(message || '')) { return; }
    var entry = touch(account, key);
    if (entry.ids[message]) {
      delete entry.ids[message];
      --entry.count;
    }
    entry.removes[message] = true;
  }

  function mediaChanged(account, event) {
    if (!media || media.account !== account || media.chat !== event.chat_id || media.message !== event.message_id || media.index !== event.index) { return; }
    enqueue({key: 'm|' + account, view: views.media, account: account, chat: media.chat, ops: [codec.invalidate({view: views.media,
      reason: protocol.invalidate.ready, chat: media.chat, message: media.message, index: media.index})]});
  }

  function unknown(account) {
    var key = visible();
    if (!key || !interest || interest.account !== account || !shadows[key]) { return; }
    touch(account, key).all = true;
  }

  function invalidateAccount(account) {
    Object.keys(shadows).forEach(function(key) {
      if (key.indexOf('|' + account + '|') === -1) { return; }
      touch(account, key).all = true;
    });
  }

  function viewBusy(key) {
    return (inflight && inflight.job.key === key) || (deferred && deferred.job.key === key) || jobs.some(function(job) { return job.key === key; });
  }

  function pump() {
    pumpJobs();
    pumpReads();
  }

  function pumpReads() {
    if (reading || broken || !connected || !interest) { return; }
    var key = visible();
    var mediaKey = media && media.check && interest.view >= views.reader ? 'm' : null;
    if (mediaKey && !viewBusy('m|' + interest.account)) { startMediaCheck(); return; }
    if (!key || viewBusy(key)) { return; }
    var entry = accounts[interest.account] && accounts[interest.account].dirty[key];
    if (!entry) { return; }
    if (!shadows[key]) {
      delete accounts[interest.account].dirty[key];
      return;
    }
    var removes = Object.keys(entry.removes);
    if (removes.length && !entry.all && !entry.summary && entry.count <= 0) {
      var removal = diff.removal(codec, shadows[key], removes);
      removal.shadow.floor = shadows[key].floor;
      var parts = key.split('|');
      var mark = entry.mark;
      if (!removal.ops.length) { clearDirty(interest.account, key, mark); return; }
      enqueue({key: key, view: views.history, account: parts[1], chat: parts[2], ops: removal.ops, shadow: removal.shadow, mark: mark});
      return;
    }
    var waited = now() - (readAt[key] || 0);
    if (waited < READ_SPACING_MS) {
      later(READ_SPACING_MS - waited);
      return;
    }
    readLog = readLog.filter(function(at) { return now() - at < READ_WINDOW_MS; });
    if (readLog.length >= READ_BUDGET) {
      later(READ_WINDOW_MS - (now() - readLog[0]));
      return;
    }
    readAt[key] = now();
    readLog.push(now());
    if (key.charAt(0) === 'c') { readChats(key, entry); }
    else { readHistory(key, entry); }
  }

  function later(delay) {
    if (readTimer) { clearTimer(readTimer); }
    var token = link.token();
    readTimer = setTimer(function() {
      readTimer = null;
      if (link.live(token)) { pumpReads(); }
    }, Math.max(0, delay));
  }

  function readFailed(result) {
    reading = null;
    log('read failed ' + (result && result.code));
    later(READ_SPACING_MS);
  }

  function readChats(key, entry) {
    var parts = key.split('|');
    var account = parts[1];
    var list = parts[2];
    var shadow = shadows[key];
    var mark = entry.mark;
    var value = settings();
    if (!value) { return; }
    if (shadow.ids.length > CHATS_WINDOW) {
      enqueue({key: key, view: views.chats, account: account, list: list, ops: [codec.invalidate({view: views.chats, reason: protocol.invalidate.reload})],
        shadow: null, mark: mark});
      return;
    }
    var token = link.token();
    reading = {key: key, account: account};
    reading.handle = options.api.chats(value, account, {list: list, limit: Math.min(CHATS_WINDOW, Math.max(limits.chatsPage, shadow.ids.length))},
      function(result) {
        if (!link.live(token) || !reading || reading.key !== key) { return; }
        if (!result.ok) { readFailed(result); return; }
        var data = result.data;
        options.updates.adopt(account, data.updates_cursor);
        var current = shadows[key];
        if (!current) { reading = null; pump(); return; }
        var proxy = state(account).status ? state(account).status.proxy : false;
        var summary = records.summary(data, proxy);
        var items = records.chats(Array.isArray(data.items) ? data.items : [], list, limits.chatsText);
        items.forEach(function(item) { if (options.title) { options.title(account, item.id, item.title); } });
        var changes = diff.chatOps(codec, current, items, {bytes: summary, hash: recordsModule.hash(summary)}, data.partial === true);
        reading = null;
        if (!changes.ops.length) {
          if (data.partial !== true) { clearDirty(account, key, mark); }
          pump();
          return;
        }
        enqueue({key: key, view: views.chats, account: account, list: list, ops: changes.ops, shadow: changes.shadow, mark: data.partial === true ? undefined : mark});
        pump();
      });
  }

  function readHistory(key, entry) {
    var parts = key.split('|');
    var account = parts[1];
    var chat = parts[2];
    var shadow = shadows[key];
    var mark = entry.mark;
    var value = settings();
    if (!value) { return; }
    var floor = shadow.floor || null;
    var ids = Object.keys(entry.ids);
    var older = ids.filter(function(id) { return shadow.hash[id] !== undefined && floor !== null && recordsModule.compareId(id, floor) < 0; }).slice(0, 20);
    var newest = entry.all || ids.some(function(id) { return older.indexOf(id) === -1 && (floor === null || recordsModule.compareId(id, floor) >= 0); }) ||
      (!older.length && Object.keys(entry.removes).length === 0);
    var token = link.token();
    var page = null;
    var complete = false;
    var extra = [];
    var missingIds = [];
    var olderPartial = false;
    reading = {key: key, account: account};
    function current() { return link.live(token) && reading && reading.key === key; }
    function done() {
      var base = shadows[key];
      reading = null;
      if (!base) { pump(); return; }
      var changes = diff.historyOps(codec, base, page, complete, extra);
      var toRemove = Object.keys(entry.removes).concat(missingIds).filter(function(id) { return changes.shadow.hash[id] !== undefined; });
      var removal = diff.removal(codec, changes.shadow, toRemove);
      var ops = changes.ops.concat(removal.ops);
      var next = removal.shadow;
      next.floor = page && page.length ? diff.oldest(page) : base.floor;
      var clearMark = olderPartial ? undefined : mark;
      if (!ops.length) {
        shadows[key] = next;
        if (clearMark !== undefined) { clearDirty(account, key, clearMark); }
        pump();
        return;
      }
      enqueue({key: key, view: views.history, account: account, chat: chat, ops: ops, shadow: next, mark: clearMark});
      pump();
    }
    function fetchOlder() {
      if (!older.length) { done(); return; }
      reading.handle = options.api.history(value, account, chat, {view_id: options.leases.viewId(), ids: older.join(',')}, function(result) {
        if (!current()) { return; }
        if (!result.ok) { readFailed(result); return; }
        options.updates.adopt(account, result.data.updates_cursor);
        var found = Array.isArray(result.data.items) ? result.data.items : [];
        if (Array.isArray(result.data.missing)) {
          missingIds = result.data.missing.filter(function(id) { return recordsModule.MESSAGE_PATTERN.test(id || ''); });
        }
        olderPartial = result.data.partial === true;
        if (options.remember) { found.forEach(function(item) { options.remember(account, chat, item); }); }
        extra = records.messages(found, chat, limits.historyText);
        done();
      });
    }
    if (!newest) { fetchOlder(); return; }
    reading.handle = options.api.history(value, account, chat, {view_id: options.leases.viewId(), limit: limits.historyPage}, function(result) {
      if (!current()) { return; }
      if (!result.ok) { readFailed(result); return; }
      var data = result.data;
      options.updates.adopt(account, data.updates_cursor);
      var items = Array.isArray(data.items) ? data.items : [];
      if (options.remember) { items.forEach(function(item) { options.remember(account, chat, item); }); }
      page = records.messages(items, chat, limits.historyText);
      complete = data.partial !== true;
      fetchOlder();
    });
  }

  function startMediaCheck() {
    var target = media;
    target.check = false;
    var value = settings();
    if (!value || !target.variant) { return; }
    var token = link.token();
    reading = {key: 'm', account: target.account};
    var params = {index: target.index, width: target.spec.width, height: target.spec.height, shape: target.spec.shape, budget: target.spec.budget,
      formats: target.spec.formats, reveal: target.spec.reveal ? 1 : 0, known_variant: target.variant};
    reading.handle = options.api.media(value, target.account, target.chat, target.message, params, function(result) {
      if (!link.live(token) || !reading || reading.key !== 'm') { return; }
      reading = null;
      if (!result.ok) {
        if (media === target && (result.status === 404 || result.code === 'message.not_found' || result.code === 'message.cache_miss')) {
          target.variant = null;
          enqueue({key: 'm|' + target.account, view: views.media, account: target.account, chat: target.chat, ops: [codec.invalidate({view: views.media,
            reason: protocol.invalidate.changed, chat: target.chat, message: target.message, index: target.index})]});
        }
        pump();
        return;
      }
      if (result.data.unchanged === true || media !== target) { pump(); return; }
      target.variant = null;
      enqueue({key: 'm|' + target.account, view: views.media, account: target.account, chat: target.chat, ops: [codec.invalidate({view: views.media,
        reason: protocol.invalidate.changed, chat: target.chat, message: target.message, index: target.index})]});
      pump();
    });
  }

  function enqueue(job) {
    if (job.urgent) {
      var at = 0;
      while (at < jobs.length && jobs[at].urgent) { ++at; }
      jobs.splice(at, 0, job);
    } else {
      jobs.push(job);
    }
    pumpJobs();
  }

  function flatten(ops) {
    var bytes = [];
    ops.forEach(function(op) { for (var index = 0; index < op.length; ++index) { bytes.push(op[index]); } });
    return bytes;
  }

  function header(job) {
    return codec.batch({instance: link.instance(), account: job.account || '', view: job.view, list: listName(job.list) === 'archive' ? 1 : 0,
      chat: job.chat || ''});
  }

  function fit(job) {
    var budget = options.budget();
    var head = header(job);
    if (head.length + diff.size(job.ops) <= budget) { return job; }
    if (job.view === views.chats || job.view === views.history) {
      job.ops = [codec.invalidate({view: job.view, reason: protocol.invalidate.reload, chat: job.chat || ''})];
      job.shadow = null;
      return job;
    }
    var taken = [];
    var used = head.length;
    while (job.ops.length && (taken.length === 0 || used + job.ops[0].length <= budget)) {
      used += job.ops[0].length;
      taken.push(job.ops.shift());
    }
    if (job.ops.length) {
      jobs.unshift({key: job.key, view: job.view, account: job.account, chat: job.chat, list: job.list, ops: job.ops, urgent: job.urgent, done: job.done});
      job.done = null;
    }
    job.ops = taken;
    return job;
  }

  function merge(job) {
    if (job.view !== views.none) { return job; }
    var budget = options.budget() - header(job).length;
    var size = diff.size(job.ops);
    var done = job.done ? [job.done] : [];
    while (jobs.length && jobs[0].view === views.none && jobs[0].account === job.account && size + diff.size(jobs[0].ops) <= budget) {
      var next = jobs.shift();
      size += diff.size(next.ops);
      job.ops = job.ops.concat(next.ops);
      job.urgent = job.urgent || next.urgent;
      if (next.done) { done.push(next.done); }
    }
    job.done = done.length ? function(outcome) { done.forEach(function(callback) { callback(outcome); }); } : null;
    return job;
  }

  function pumpJobs() {
    if (inflight || !connected || broken || !jobs.length) { return; }
    var job = fit(merge(jobs.shift()));
    seq = seq % 65535 + 1;
    var payload = header(job).concat(flatten(job.ops));
    inflight = {seq: seq, job: job, attempts: 0, timer: null, message: {RESPONSE_KIND: protocol.response.batch, REQUEST_SEQ: seq,
      RESULT_CODE: protocol.result.ok, CHUNK_INDEX: 0, CHUNK_TOTAL: 1, PAGE_FLAGS: 0, PAYLOAD: payload}};
    transmit();
  }

  function transmit() {
    var current = inflight;
    ++current.attempts;
    var token = link.token();
    options.transport.send(current.message, 'b|' + current.seq, current.job.urgent ? 'urgent' : 'sync', null);
    current.timer = setTimer(function() {
      current.timer = null;
      if (!link.live(token) || inflight !== current) { return; }
      if (current.attempts >= ACK_ATTEMPTS) {
        if (!broken) { log('batch ' + current.seq + ' was not acknowledged'); }
        broken = true;
        current.attempts = 0;
        current.timer = setTimer(function() {
          current.timer = null;
          if (link.live(token) && inflight === current) { transmit(); }
        }, PROBE_MS);
        return;
      }
      transmit();
    }, ACK_TIMEOUT_MS);
  }

  function settle(job, outcome, viewLength) {
    var outcomes = protocol.outcome;
    if (outcome === outcomes.deferred) {
      clearDeferred();
      var token = link.token();
      deferred = {job: job, timer: setTimer(function() {
        deferred = null;
        if (!link.live(token)) { return; }
        jobs.unshift(job);
        pump();
      }, DEFER_DELAY_MS)};
      return;
    }
    if (job.shadow !== undefined && job.key) {
      var drifted = outcome === outcomes.applied && job.view === views.chats && job.shadow && job.shadow.ids &&
        Number.isInteger(viewLength) && viewLength !== job.shadow.ids.length;
      if (outcome === outcomes.applied && job.shadow && !drifted) { shadows[job.key] = job.shadow; }
      else if (outcome !== outcomes.applied || job.shadow === null || drifted) { delete shadows[job.key]; }
    }
    if (job.mark !== undefined) { clearDirty(job.account, job.key, job.mark); }
    if (job.done) {
      job.done(outcome === outcomes.applied ? 'applied' : outcome === outcomes.skipped ? 'skipped' : 'rejected');
    }
  }

  function applied(payload) {
    if (!inflight || (payload.INSTANCE >>> 0) !== link.instance() || payload.BATCH_SEQ !== inflight.seq) { return; }
    var current = inflight;
    inflight = null;
    if (current.timer) { clearTimer(current.timer); }
    options.transport.cancel('b|' + current.seq);
    broken = false;
    settle(current.job, payload.OUTCOME, payload.VIEW_LENGTH);
    pump();
    if (interest && interest.account && !state(interest.account).timer && !options.updates.busy(interest.account)) { loop(interest.account); }
  }

  function dropView() {
    jobs = jobs.filter(function(job) { return job.view === views.none; });
    clearDeferred();
    if (inflight) {
      if (inflight.timer) { clearTimer(inflight.timer); }
      options.transport.cancel('b|' + inflight.seq);
      inflight = null;
    }
    shadows = {};
    Object.keys(accounts).forEach(function(account) {
      accounts[account].dirty = {};
      accounts[account].sent = '';
    });
    media = null;
    seq = 0;
  }

  function hello(instance, watchSeq) {
    link.hello();
    connected = true;
    broken = false;
    if ((instance >>> 0) === link.instance()) {
      if (inflight) {
        if (inflight.seq === watchSeq) {
          applied({INSTANCE: instance, BATCH_SEQ: watchSeq, OUTCOME: protocol.outcome.applied});
        } else {
          if (inflight.timer) { clearTimer(inflight.timer); }
          inflight.attempts = 0;
          transmit();
        }
      }
      pump();
      return link.instance();
    }
    jobs = [];
    dropView();
    if (compose) { compose.restore(); }
    return link.instance();
  }

  function holdLease() {
    var value = settings();
    if (!interest || !value || !interest.account || !interest.chat || interest.view < views.history) {
      options.leases.release(function(lease) { if (value) { options.api.releaseInterest(value, lease.account, lease.chat, options.leases.viewId(), function() {}); } });
      return;
    }
    var token = link.token();
    options.leases.hold(interest.account, interest.chat, function(lease) {
      if (!link.live(token)) { return; }
      options.api.renewInterest(value, lease.account, lease.chat, options.leases.viewId(), function() {});
    }, function(lease) {
      options.api.releaseInterest(value, lease.account, lease.chat, options.leases.viewId(), function() {});
    });
  }

  function accountsDue() {
    if (!interest) { return false; }
    if (interest.view === views.accounts) { return true; }
    return Boolean(compose) && compose.accounts().some(function(account) { return account !== interest.account; });
  }

  function armAccounts() {
    if (accountsTimer) { clearTimer(accountsTimer); }
    accountsTimer = null;
    if (!accountsDue() || !shadows.a) { return; }
    var token = link.token();
    accountsTimer = setTimer(function() {
      accountsTimer = null;
      if (!link.live(token)) { return; }
      refreshAccounts(function() { armAccounts(); });
    }, ACCOUNTS_INTERVAL_MS);
  }

  function refreshAccounts(done) {
    var value = settings();
    if (!value || !shadows.a) { done(); return; }
    var token = link.token();
    options.api.accounts(value, function(result) {
      if (!link.live(token)) { return; }
      if (result.ok && Array.isArray(result.data) && shadows.a) {
        var items = records.accounts(result.data, accountsDefault);
        observeAccounts(items);
        var shadow = shadows.a;
        var ops = [];
        var hashes = {};
        items.forEach(function(item) {
          hashes[item.id] = item.hash;
          if (shadow.hash[item.id] !== item.hash) { ops.push(item.bytes); }
        });
        shadow.ids.forEach(function(id) { if (hashes[id] === undefined) { ops.push(codec.remove(id)); } });
        if (ops.length) {
          enqueue({key: 'a', view: views.accounts, account: '', ops: ops, shadow: diff.chatShadow(items, null), mark: undefined});
        }
      }
      done();
    });
  }

  function setInterest(payload) {
    var account = recordsModule.ACCOUNT_PATTERN.test(payload.ACCOUNT_ID || '') ? payload.ACCOUNT_ID : '';
    var chat = recordsModule.CHAT_PATTERN.test(payload.ENTITY_ID || '') ? payload.ENTITY_ID : '';
    var next = {account: account, list: listName(payload.LIST), chat: chat, view: Number.isInteger(payload.VIEW) ? payload.VIEW : views.none,
      message: recordsModule.MESSAGE_PATTERN.test(payload.MESSAGE_ID || '') ? payload.MESSAGE_ID : '',
      index: Number.isInteger(payload.MEDIA_INDEX) ? payload.MEDIA_INDEX : 0, flags: Number.isInteger(payload.SYNC_FLAGS) ? payload.SYNC_FLAGS : 0};
    var previous = interest;
    interest = next;
    connected = true;
    if (broken && inflight) {
      if (inflight.timer) { clearTimer(inflight.timer); }
      inflight.attempts = 0;
      transmit();
    }
    if (media && (media.account !== next.account || media.chat !== next.chat || media.message !== next.message || next.view < views.reader)) { media = null; }
    holdLease();
    if (previous && previous.account && previous.account !== next.account) { schedule(previous.account, null); }
    if (next.account) {
      var entry = state(next.account);
      var wanted = tempo(next.account);
      var faster = !previous || previous.account !== next.account || previous.flags !== next.flags || previous.view !== next.view;
      if (faster && !options.updates.busy(next.account) && !(entry.errors > 0 && entry.timer)) {
        if (!options.updates.primed(next.account) || !entry.timer || (wanted !== null && wanted <= TEMPO_ACTIVE_MS)) { loop(next.account); }
        else { schedule(next.account, wanted); }
      }
    }
    armAccounts();
    pump();
  }

  function pulledChats(account, list, items, summary, op, mark) {
    var key = chatsKey(account, list);
    jobs = jobs.filter(function(job) { return job.key !== key; });
    clearDeferred(function(job) { return job.key === key; });
    if (op === protocol.page_op.next) {
      var shadow = shadows[key];
      if (!shadow) { return; }
      items.forEach(function(item) {
        if (shadow.hash[item.id] !== undefined) { return; }
        shadow.ids.push(item.id);
        shadow.hash[item.id] = item.hash;
      });
      return;
    }
    shadows[key] = diff.chatShadow(items, summary ? recordsModule.hash(summary) : null);
    clearDirty(account, key, mark);
  }

  function pulledHistory(account, chat, items, op, mark) {
    var key = historyKey(account, chat);
    var ops = protocol.page_op;
    jobs = jobs.filter(function(job) { return job.key !== key; });
    clearDeferred(function(job) { return job.key === key; });
    if (op === ops.first || !shadows[key]) {
      if (op !== ops.first && op !== ops.refresh) { return; }
      shadows[key] = diff.historyShadow(items);
      shadows[key].floor = diff.oldest(items);
      clearDirty(account, key, mark);
      return;
    }
    var shadow = shadows[key];
    if (op === ops.refresh) {
      var floor = diff.oldest(items);
      if (floor !== null) {
        Object.keys(shadow.hash).forEach(function(id) { if (recordsModule.compareId(id, floor) >= 0) { delete shadow.hash[id]; } });
        shadow.floor = floor;
      }
    }
    items.forEach(function(item) { shadow.hash[item.id] = item.hash; });
    if (op === ops.refresh) { clearDirty(account, key, mark); }
  }

  function pulledAccounts(items, defaultAccount) {
    accountsDefault = defaultAccount || '';
    observeAccounts(items);
    shadows.a = diff.chatShadow(items, null);
    armAccounts();
  }

  function pulledMedia(value) {
    media = value && value.variant ? {account: value.account, chat: value.chat, message: value.message, item: value.item || '', index: value.index,
      spec: value.spec, variant: value.variant, check: false} : media;
  }

  function deliver(record, done) {
    enqueue({key: '', view: views.none, account: '', ops: [record], urgent: true, done: done});
  }

  function preferences(record) {
    enqueue({key: '', view: views.none, account: '', ops: [record], urgent: true});
  }

  function reset() {
    link.reset();
    Object.keys(accounts).forEach(function(account) { if (accounts[account].timer) { clearTimer(accounts[account].timer); } });
    if (readTimer) { clearTimer(readTimer); }
    if (accountsTimer) { clearTimer(accountsTimer); }
    if (reading && reading.handle && typeof reading.handle.abort === 'function') { reading.handle.abort(); }
    clearDeferred();
    if (inflight) {
      if (inflight.timer) { clearTimer(inflight.timer); }
      options.transport.cancel('b|' + inflight.seq);
    }
    readTimer = null;
    accountsTimer = null;
    reading = null;
    inflight = null;
    jobs = [];
    accounts = {};
    known = {};
    gone = {};
    shadows = {};
    media = null;
    interest = null;
    readAt = {};
    readLog = [];
    broken = false;
    seq = 0;
    options.updates.reset();
    options.leases.reset();
  }

  return {
    attach: function(value) { compose = value; },
    hello: hello,
    interest: setInterest,
    applied: applied,
    poll: function(account, done) { poll(account, done); },
    primed: function(account) { return options.updates.primed(account); },
    proxy: function(account) { return Boolean(accounts[account] && accounts[account].status && accounts[account].status.proxy); },
    mark: function() { return marks; },
    limits: function(update) {
      Object.keys(update).forEach(function(key) { if (Number.isInteger(update[key]) && update[key] > 0) { limits[key] = update[key]; } });
    },
    pulledChats: pulledChats,
    pulledHistory: pulledHistory,
    pulledAccounts: pulledAccounts,
    pulledMedia: pulledMedia,
    deliver: deliver,
    preferences: preferences,
    forgetAccount: forget,
    reset: reset,
    snapshot: function() {
      return {interest: interest, shadows: shadows, jobs: jobs.length, inflight: inflight ? inflight.seq : 0, broken: broken, reading: reading ? reading.key : null,
        accounts: accounts, media: media};
    }
  };
}

module.exports = {create: create, createLink: createLink, ACK_TIMEOUT_MS: ACK_TIMEOUT_MS, PROBE_MS: PROBE_MS, READ_SPACING_MS: READ_SPACING_MS, TEMPO_ACTIVE_MS: TEMPO_ACTIVE_MS,
  TEMPO_QUIET_MS: TEMPO_QUIET_MS, TEMPO_IDLE_MS: TEMPO_IDLE_MS, TEMPO_BACKGROUND_MS: TEMPO_BACKGROUND_MS, DEFER_DELAY_MS: DEFER_DELAY_MS};
