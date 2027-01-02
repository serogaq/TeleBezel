'use strict';

function create(options) {
  var cursors = {};
  var waiting = {};

  function poll(value, account, callback) {
    var batch = waiting[account];
    if (batch) {
      batch.callbacks.push(callback);
      return;
    }
    batch = waiting[account] = {callbacks: [callback], handle: null};
    var resynced = !cursors[account];
    function deliver(outcome) {
      if (waiting[account] !== batch) { return; }
      delete waiting[account];
      batch.callbacks.forEach(function(done) { done(outcome); });
    }
    function attempt() {
      var cursor = cursors[account] || null;
      batch.handle = options.api.updates(value, account, {cursor: cursor}, function(result) {
        if (waiting[account] !== batch) { return; }
        if (!result.ok && result.action === 'resync' && cursor) {
          delete cursors[account];
          resynced = true;
          attempt();
          return;
        }
        if (!result.ok) {
          deliver({ok: false, result: result, events: [], resynced: resynced, hasMore: false, status: null, authorizationGeneration: null});
          return;
        }
        var data = result.data;
        if (typeof data.cursor === 'string' && data.cursor) { cursors[account] = data.cursor; }
        deliver({ok: true, result: result, events: Array.isArray(data.events) ? data.events : [], resynced: resynced, hasMore: data.has_more === true,
          status: data.status && typeof data.status === 'object' ? data.status : null,
          authorizationGeneration: Number.isInteger(data.authorization_generation) ? data.authorization_generation : null});
      });
    }
    attempt();
  }

  function drop(account) {
    var batch = waiting[account];
    if (batch && batch.handle && typeof batch.handle.abort === 'function') { batch.handle.abort(); }
    delete waiting[account];
  }

  return {
    poll: poll,
    primed: function(account) { return Boolean(cursors[account]); },
    adopt: function(account, cursor) {
      if (!cursors[account] && typeof cursor === 'string' && cursor) { cursors[account] = cursor; }
    },
    forget: function(account) {
      drop(account);
      delete cursors[account];
    },
    busy: function(account) { return Boolean(waiting[account]); },
    reset: function() {
      Object.keys(waiting).forEach(drop);
      cursors = {};
      waiting = {};
    }
  };
}

module.exports = {create: create};
