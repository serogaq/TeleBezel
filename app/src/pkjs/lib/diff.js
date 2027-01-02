'use strict';
var records = require('./records');

function chatShadow(items, summary) {
  var shadow = {ids: [], hash: {}, summary: summary || null};
  items.forEach(function(item) {
    if (shadow.hash[item.id] !== undefined) { return; }
    shadow.ids.push(item.id);
    shadow.hash[item.id] = item.hash;
  });
  return shadow;
}

function chatOps(codec, shadow, target, summary, partial) {
  var ids = shadow.ids.slice();
  var hashes = {};
  Object.keys(shadow.hash).forEach(function(id) { hashes[id] = shadow.hash[id]; });
  var ops = [];
  var summaryHash = shadow.summary;
  if (summary && summary.hash !== shadow.summary) {
    ops.push(summary.bytes);
    summaryHash = summary.hash;
  }
  var seen = {};
  var unique = target.filter(function(item) {
    if (seen[item.id]) { return false; }
    seen[item.id] = true;
    return true;
  });
  unique.forEach(function(item, index) {
    var at = ids.indexOf(item.id);
    if (at === index) {
      if (hashes[item.id] !== item.hash) { ops.push(item.bytes); }
    } else {
      ops.push(codec.chatAt(index));
      ops.push(item.bytes);
      if (at >= 0) { ids.splice(at, 1); }
      ids.splice(index, 0, item.id);
    }
    hashes[item.id] = item.hash;
  });
  if (!partial) {
    ids.slice(unique.length).forEach(function(id) {
      ops.push(codec.remove(id));
      delete hashes[id];
    });
    ids = ids.slice(0, unique.length);
  }
  return {ops: ops, shadow: {ids: ids, hash: hashes, summary: summaryHash}};
}

function historyShadow(items) {
  var shadow = {hash: {}};
  items.forEach(function(item) { shadow.hash[item.id] = item.hash; });
  return shadow;
}

function oldest(items) {
  var found = null;
  items.forEach(function(item) {
    if (found === null || records.compareId(item.id, found) < 0) { found = item.id; }
  });
  return found;
}

function historyOps(codec, shadow, page, complete, extra) {
  var hashes = {};
  Object.keys(shadow.hash).forEach(function(id) { hashes[id] = shadow.hash[id]; });
  var ops = [];
  var removed = [];
  if (page) {
    var floor = oldest(page);
    var present = {};
    page.forEach(function(item) { present[item.id] = true; });
    if (complete && floor !== null) {
      Object.keys(hashes).filter(function(id) { return records.compareId(id, floor) >= 0 && !present[id]; }).sort(records.compareId)
        .forEach(function(id) {
          ops.push(codec.remove(id));
          removed.push(id);
          delete hashes[id];
        });
    }
    page.slice().sort(function(left, right) { return records.compareId(left.id, right.id); }).forEach(function(item) {
      if (hashes[item.id] !== item.hash) { ops.push(item.bytes); }
      hashes[item.id] = item.hash;
    });
  }
  (extra || []).forEach(function(item) {
    if (hashes[item.id] === undefined || hashes[item.id] === item.hash) { return; }
    ops.push(item.bytes);
    hashes[item.id] = item.hash;
  });
  return {ops: ops, removed: removed, shadow: {hash: hashes}};
}

function removal(codec, shadow, ids) {
  var hashes = {};
  Object.keys(shadow.hash).forEach(function(id) { hashes[id] = shadow.hash[id]; });
  var ops = [];
  ids.forEach(function(id) {
    if (hashes[id] === undefined) { return; }
    ops.push(codec.remove(id));
    delete hashes[id];
  });
  return {ops: ops, shadow: {hash: hashes}};
}

function size(ops) { return ops.reduce(function(total, op) { return total + op.length; }, 0); }

module.exports = {chatShadow: chatShadow, chatOps: chatOps, historyShadow: historyShadow, historyOps: historyOps, removal: removal, size: size,
  oldest: oldest};
