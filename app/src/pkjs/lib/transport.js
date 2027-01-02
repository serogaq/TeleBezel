'use strict';
var DEFAULT_RETRIES = 2;
var SYNC_RUN = 4;
var SYNC_WINDOW_MS = 1000;
var SEND_TIMEOUT_MS = 10000;

function create(Pebble, options) {
  options = options || {};
  var now = options.now || Date.now;
  var setTimer = options.setTimeout || setTimeout;
  var clearTimer = options.clearTimeout || clearTimeout;
  var urgent = [];
  var sync = [];
  var streams = [];
  var current = null;
  var syncRun = 0;
  var syncSince = 0;

  function item(message, stream, lane) {
    return {message: message, stream: stream === undefined ? null : stream, retries: DEFAULT_RETRIES, lane: lane, dropped: false};
  }

  function nextChunk() {
    while (streams.length) {
      var stream = streams[0];
      var retried = stream.retry !== null;
      var message = retried ? stream.retry : stream.next();
      stream.retry = null;
      if (message) {
        return {message: message, stream: stream.id, retries: retried ? stream.retries : DEFAULT_RETRIES, lane: 'bulk', dropped: false, owner: stream};
      }
      streams.shift();
    }
    return null;
  }

  function choose() {
    if (urgent.length) { return urgent.shift(); }
    var mediaDue = streams.length && (syncRun >= SYNC_RUN || (syncRun > 0 && now() - syncSince >= SYNC_WINDOW_MS));
    if (sync.length && !mediaDue) {
      if (syncRun === 0) { syncSince = now(); }
      ++syncRun;
      return sync.shift();
    }
    var chunk = nextChunk();
    if (chunk) {
      syncRun = 0;
      return chunk;
    }
    if (sync.length) {
      if (syncRun === 0) { syncSince = now(); }
      ++syncRun;
      return sync.shift();
    }
    return null;
  }

  function pump() {
    if (current) { return; }
    var chosen = choose();
    if (!chosen) {
      syncRun = 0;
      return;
    }
    current = chosen;
    var settled = false;
    var watchdog = null;
    function settle() {
      if (settled) { return false; }
      settled = true;
      if (watchdog) { clearTimer(watchdog); }
      current = null;
      return true;
    }
    function failed() {
      if (!settle()) { return; }
      if (!chosen.dropped) {
        if (chosen.retries > 0) {
          --chosen.retries;
          if (chosen.owner) { chosen.owner.retry = chosen.message; chosen.owner.retries = chosen.retries; }
          else { (chosen.lane === 'sync' ? sync : urgent).unshift(chosen); }
        } else {
          if (chosen.done) { chosen.done(false); }
          drop(chosen.stream);
        }
      }
      pump();
    }
    watchdog = setTimer(failed, SEND_TIMEOUT_MS);
    Pebble.sendAppMessage(chosen.message, function() {
      if (!settle()) { return; }
      if (chosen.done) { chosen.done(true); }
      pump();
    }, failed);
  }

  function drop(stream) {
    if (stream === null || stream === undefined) { return; }
    function keep(entry) { return entry.stream !== stream; }
    urgent = urgent.filter(keep);
    sync = sync.filter(keep);
    streams = streams.filter(function(entry) { return entry.id !== stream; });
    if (current && current.stream === stream) { current.dropped = true; }
  }

  function send(message, stream, lane, done) {
    var entry = item(message, stream, lane === 'sync' ? 'sync' : 'urgent');
    entry.done = done || null;
    (entry.lane === 'sync' ? sync : urgent).push(entry);
    pump();
  }

  function stream(id, next) {
    streams.push({id: id, next: next, retry: null, retries: 0});
    pump();
  }

  return {
    send: send,
    stream: stream,
    cancel: drop,
    pending: function() { return urgent.length + sync.length + streams.length + (current ? 1 : 0); },
    queued: function(lane) { return lane === 'sync' ? sync.length : lane === 'bulk' ? streams.length : urgent.length; }
  };
}

module.exports = {create: create, SYNC_RUN: SYNC_RUN, SYNC_WINDOW_MS: SYNC_WINDOW_MS, SEND_TIMEOUT_MS: SEND_TIMEOUT_MS};
