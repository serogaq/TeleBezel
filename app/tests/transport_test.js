'use strict';
var assert = require('assert');
var transport = require('../src/pkjs/lib/transport');

function fakePebble() {
  var pending = [];
  return {
    sent: [],
    pending: pending,
    sendAppMessage: function(message, success, failure) { this.sent.push(message); pending.push({success: success, failure: failure}); },
    ack: function() { pending.shift().success(); },
    nack: function() { pending.shift().failure(); }
  };
}

function idle(options) {
  options = options || {};
  options.setTimeout = function() { return null; };
  options.clearTimeout = function() {};
  return options;
}

var pebble = fakePebble();
var queue = transport.create(pebble, idle());
queue.send({id: 1}, 7);
queue.send({id: 2}, 7);
queue.send({id: 3}, 8);
assert.strictEqual(pebble.sent.length, 1, 'only one AppMessage may be in flight');
pebble.ack();
assert.strictEqual(pebble.sent[1].id, 2);
pebble.nack();
assert.strictEqual(pebble.sent[2].id, 2, 'a rejected chunk is retried');
pebble.nack();
assert.strictEqual(pebble.sent[3].id, 2);
pebble.nack();
assert.strictEqual(pebble.sent[4].id, 3, 'after the retry budget the stream is dropped');
pebble.ack();
assert.strictEqual(queue.pending(), 0);

queue.send({id: 4}, 9);
queue.send({id: 5}, 9);
queue.send({id: 6}, 10);
queue.cancel(9);
pebble.ack();
assert.strictEqual(pebble.sent[pebble.sent.length - 1].id, 6, 'a cancelled stream keeps only its in-flight chunk');
pebble.ack();
assert.strictEqual(queue.pending(), 0);

function chunks(prefix, count) {
  var produced = 0;
  return function() {
    if (produced >= count) { return null; }
    ++produced;
    return {id: prefix + produced};
  };
}

var lanes = fakePebble();
var clock = {now: 0};
var laned = transport.create(lanes, idle({now: function() { return clock.now; }}));
laned.stream(20, chunks('m', 3));
laned.send({id: 'push'}, 0);
laned.send({id: 'reply'}, 21);
assert.strictEqual(lanes.sent[0].id, 'm1');
lanes.ack();
assert.strictEqual(lanes.sent[1].id, 'push', 'an urgent message overtakes queued media chunks');
lanes.ack();
assert.strictEqual(lanes.sent[2].id, 'reply', 'a reply overtakes queued media chunks');
lanes.ack();
assert.strictEqual(lanes.sent[3].id, 'm2', 'chunks are cut lazily, one at a time');
lanes.nack();
assert.strictEqual(lanes.sent[4].id, 'm2', 'a rejected media chunk is retried in order');
laned.send({id: 'late'}, 22);
laned.cancel(20);
lanes.ack();
assert.strictEqual(lanes.sent[5].id, 'late', 'cancelling media drops its queued chunks');
lanes.ack();
assert.strictEqual(laned.pending(), 0);

var fair = fakePebble();
var fairClock = {now: 0};
var shared = transport.create(fair, idle({now: function() { return fairClock.now; }}));
shared.stream(30, chunks('img', 10));
for (var batch = 0; batch < 10; ++batch) { shared.send({id: 'sync' + batch}, null, 'sync'); }
fair.ack();
var order = [];
for (var step = 0; step < 12; ++step) {
  order.push(fair.sent[fair.sent.length - 1].id);
  fair.ack();
}
assert.deepStrictEqual(order.slice(0, 6), ['sync0', 'sync1', 'sync2', 'sync3', 'img2', 'sync4'], 'four sync messages are followed by one media chunk');
var slow = fakePebble();
var slowClock = {now: 0};
var timed = transport.create(slow, idle({now: function() { return slowClock.now; }}));
timed.send({id: 's1'}, null, 'sync');
timed.stream(31, chunks('i', 3));
timed.send({id: 's2'}, null, 'sync');
slowClock.now = 1200;
slow.ack();
assert.strictEqual(slow.sent[1].id, 'i1', 'after a second of sync traffic a media chunk goes out');
slow.ack();
assert.strictEqual(slow.sent[2].id, 's2');
var urgentWait = fakePebble();
var queue2 = transport.create(urgentWait, idle({now: function() { return 0; }}));
queue2.stream(40, chunks('big', 50));
queue2.send({id: 'result'}, 41);
assert.strictEqual(urgentWait.sent.length, 1);
urgentWait.ack();
assert.strictEqual(urgentWait.sent[1].id, 'result', 'an urgent answer waits for at most one media chunk');

var reported = [];
var failing = fakePebble();
var reporting = transport.create(failing, idle());
reporting.send({id: 'batch'}, null, 'sync', function(ok) { reported.push(ok); });
failing.nack();
failing.nack();
failing.nack();
assert.deepStrictEqual(reported, [false], 'a message that never got through is reported');
reporting.send({id: 'next'}, null, 'sync', function(ok) { reported.push(ok); });
failing.ack();
assert.deepStrictEqual(reported, [false, true]);

var timers = [];
var silent = fakePebble();
var guarded = transport.create(silent, {setTimeout: function(callback) { timers.push(callback); return callback; },
  clearTimeout: function(callback) { timers = timers.filter(function(item) { return item !== callback; }); }});
var outcomes = [];
guarded.send({id: 'lost'}, null, 'sync', function(ok) { outcomes.push(ok); });
guarded.send({id: 'after'}, null, 'sync', function(ok) { outcomes.push(ok); });
timers.shift()();
timers.shift()();
timers.shift()();
assert.deepStrictEqual(outcomes, [false], 'a send that never hears back is given up after the watchdog');
assert.strictEqual(silent.sent[silent.sent.length - 1].id, 'after', 'the queue moves on');
silent.pending[0].success();
silent.pending[silent.pending.length - 1].success();
assert.deepStrictEqual(outcomes, [false, true], 'a late callback of an abandoned send is ignored');

process.stdout.write('PKJS transport tests passed\n');
