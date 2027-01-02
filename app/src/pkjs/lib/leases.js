'use strict';
var STORAGE_KEY = 'telebezel.view.v1';
var UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
var RENEW_MS = 30000;

function uuid(random) {
  var hex = '';
  for (var index = 0; index < 32; ++index) {
    var value = Math.floor(random() * 16);
    if (index === 12) { value = 4; }
    if (index === 16) { value = 8 + (value & 3); }
    hex += value.toString(16);
  }
  return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20);
}

function create(storage, random, options) {
  random = random || Math.random;
  options = options || {};
  var setTimer = options.setTimeout || setTimeout;
  var clearTimer = options.clearTimeout || clearTimeout;
  var active = null;
  var fallbackId = null;

  function viewId() {
    var stored = null;
    try { stored = storage.getItem(STORAGE_KEY); } catch (_error) { stored = null; }
    if (typeof stored === 'string' && UUID_PATTERN.test(stored)) {
      fallbackId = stored;
      return stored;
    }
    var created = fallbackId || uuid(random);
    fallbackId = created;
    try { storage.setItem(STORAGE_KEY, created); } catch (_error) { return created; }
    return created;
  }

  function same(left, account, chat) { return Boolean(left) && left.account === account && left.chat === chat; }

  function stop(release) {
    if (!active) { return; }
    var previous = active;
    active = null;
    if (previous.timer) { clearTimer(previous.timer); }
    if (release) { release(previous); }
  }

  function arm(lease) {
    lease.timer = setTimer(function() {
      if (active !== lease) { return; }
      lease.renew(lease);
      arm(lease);
    }, RENEW_MS);
  }

  return {
    viewId: viewId,
    hold: function(account, chat, renew, release) {
      if (same(active, account, chat)) { return false; }
      stop(release);
      active = {account: account, chat: chat, renew: renew, timer: null};
      renew(active);
      arm(active);
      return true;
    },
    release: stop,
    reset: function() { stop(null); },
    active: function() { return active ? {account: active.account, chat: active.chat} : null; }
  };
}

module.exports = {create: create, uuid: uuid, STORAGE_KEY: STORAGE_KEY, RENEW_MS: RENEW_MS};
