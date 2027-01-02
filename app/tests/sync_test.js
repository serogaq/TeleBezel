'use strict';
var assert = require('assert');
var protocol = require('../src/pkjs/lib/protocol.generated');
var syncModule = require('../src/pkjs/lib/sync');
var stackFactory = require('./helpers/stack');

var ok = stackFactory.ok;
var failure = stackFactory.failure;
var ACCOUNT = '00112233-4455-4677-8899-aabbccddeeff';
var OTHER = '10112233-4455-4677-8899-aabbccddeeff';
var CHAT = '-1009007199254740993';
var V = protocol.view;
var R = protocol.request;
var OP = protocol.page_op;

function chat(id, extra) {
  var value = {id: id, type: 'basic_group', title: 'Chat ' + id, is_marked_unread: false, unread_count: 0, unread_mention_count: 0,
    notifications: {use_default_mute_for: true, mute_for: 0}, positions: {main: {order: '1', is_pinned: false}},
    last_message: {id: '5', chat_id: id, sender: {type: 'user', id: '7', name: 'Ada', fallback: 'User 7'}, date: 1700000000, edit_date: 0,
      is_outgoing: false, author_signature: '', content: {kind: 'text', text: 'hello ' + id}}, can_send: {text: true, reason: null}};
  Object.keys(extra || {}).forEach(function(key) { value[key] = extra[key]; });
  return value;
}
function message(id, extra) {
  var value = {id: id, chat_id: CHAT, sender: {type: 'user', id: '7', name: 'Ada', fallback: 'User 7'}, date: 1700000000 + Number(id), edit_date: 0,
    is_outgoing: false, author_signature: '', content: {kind: 'text', text: 'Message ' + id}};
  Object.keys(extra || {}).forEach(function(key) { value[key] = extra[key]; });
  return value;
}
function page(items, extra) {
  var value = {items: items, stale: true, partial: false, has_more: true, next_cursor: 'n', retry_cursor: null, updates_cursor: 'read-cursor', observed_at: 1,
    source: 'tdlib_local', refresh: 'pending', connection: 'ready', local_exhausted: false, fallback_reason: null, unread: {chats: 1, messages: 2}};
  Object.keys(extra || {}).forEach(function(key) { value[key] = extra[key]; });
  return value;
}
function journal(events, extra) {
  var value = {events: events, cursor: 'c' + Math.random().toString(36).slice(2, 6), has_more: false, status: {connection: 'ready', proxy: false}};
  Object.keys(extra || {}).forEach(function(key) { value[key] = extra[key]; });
  return ok(value);
}
function settle(stack) {
  for (var round = 0; round < 10 && stack.sync.snapshot().inflight; ++round) {
    stack.sync.applied({INSTANCE: stack.link.instance(), BATCH_SEQ: stack.sync.snapshot().inflight, OUTCOME: protocol.outcome.applied});
  }
}
function records(batch, type) { return batch.records.filter(function(record) { return record.type === type; }); }

function opened(view) {
  var stack = stackFactory.create({inbox: 2048});
  stack.hello(0, 0);
  stack.interest({account: ACCOUNT, view: view || V.chats, chat: view >= V.history ? CHAT : ''});
  var first = stack.answer('updates', journal([]));
  assert.strictEqual(first.args[2].cursor, null, 'the cursor is taken before anything is read');
  if (stack.lastBatch()) { stack.ack(); }
  return stack;
}

function loadChats(stack, ids) {
  stack.request({REQUEST_KIND: R.chats, REQUEST_SEQ: 900 + stack.calls.length, ACCOUNT_ID: ACCOUNT, LIST: 0, PAGE_OP: OP.first, PAGE_LIMIT: 20, TEXT_LIMIT: 80});
  stack.answer('chats', ok(page(ids.map(function(id) { return chat(id); }))));
}

function loadHistory(stack, ids) {
  stack.request({REQUEST_KIND: R.history, REQUEST_SEQ: 900 + stack.calls.length, ACCOUNT_ID: ACCOUNT, ENTITY_ID: CHAT, PAGE_OP: OP.first, PAGE_LIMIT: 5,
    TEXT_LIMIT: 200});
  stack.answer('history', ok(page(ids.map(function(id) { return message(id); }))));
}

var quiet = opened(V.chats);
loadChats(quiet, ['1', '2', '3']);
quiet.advance(2000);
quiet.answer('updates', journal([]));
quiet.advance(10000);
assert.strictEqual(quiet.batches().length, 1, 'only the connection status crossed while nothing changed');
var statusOnly = quiet.batches()[0];
assert.deepStrictEqual(records(statusOnly, 'batch')[0].view, V.none);
quiet.advance(30000);
for (var spin = 0; spin < 20 && quiet.open('updates').length; ++spin) { quiet.answer('updates', journal([])); quiet.advance(5000); }
assert.strictEqual(quiet.batches().length, 1, 'no traffic from PKJS to the watch without changes');
assert.strictEqual(quiet.named('chats').length, 1, 'no reads without changes');

var moving = opened(V.chats);
loadChats(moving, ['1', '2', '3']);
moving.ack();
moving.advance(2000);
moving.answer('updates', journal([{type: 'chat_changed', chat_id: '3', field: 'last_message', sequence: 1},
  {type: 'chat_changed', chat_id: '9', field: 'new', sequence: 2}]));
var read = moving.open('chats')[0];
assert.deepStrictEqual(read.args[2], {list: 'main', limit: 20}, 'the visible part of the list is read again');
moving.answer('chats', ok(page([chat('3', {last_message: {id: '6', chat_id: '3', sender: {type: 'user', id: '7', name: 'Ada', fallback: 'User 7'}, date: 1700000100,
  edit_date: 0, is_outgoing: false, author_signature: '', content: {kind: 'text', text: 'news'}}}), chat('9'), chat('1'), chat('2')])));
var moved = moving.lastBatch();
assert.deepStrictEqual(records(moved, 'batch')[0].view, V.chats);
assert.deepStrictEqual(moved.records.slice(1).map(function(record) { return record.type === 'chat_at' ? 'at' + record.index : record.type === 'chat' ? record.id : record.type; }),
  ['at0', '3', 'at1', '9'], 'a moved chat and a new one are placed by index');
moving.ack();
assert.deepStrictEqual(moving.sync.snapshot().shadows['c|' + ACCOUNT + '|main'].ids, ['3', '9', '1', '2']);
moving.advance(2000);
moving.answer('updates', journal([{type: 'chat_changed', chat_id: '1', field: 'title', sequence: 3}]));
assert.strictEqual(moving.open('chats').length, 0, 'reads of one view keep three seconds apart');
moving.advance(3000);
moving.answer('chats', ok(page([chat('3', {last_message: {id: '6', chat_id: '3', sender: {type: 'user', id: '7', name: 'Ada', fallback: 'User 7'},
  date: 1700000100, edit_date: 0, is_outgoing: false, author_signature: '', content: {kind: 'text', text: 'news'}}}), chat('9'), chat('2')])));
var dropped = moving.lastBatch();
assert.deepStrictEqual(dropped.records.slice(1).map(function(record) { return record.type === 'remove' ? 'x' + record.id : record.type === 'chat_at' ? 'at' + record.index : record.type; }),
  ['at2', 'chat', 'x1'], 'a chat that left the list is removed');

var deferring = opened(V.chats);
loadChats(deferring, ['1', '2']);
deferring.ack();
deferring.advance(2000);
deferring.answer('updates', journal([{type: 'chat_changed', chat_id: '2', field: 'position', sequence: 1}]));
deferring.advance(3000);
deferring.answer('chats', ok(page([chat('2'), chat('1')])));
var deferred = deferring.lastBatch();
deferring.ack(protocol.outcome.deferred, deferred);
assert.strictEqual(deferring.batches().length, 2, 'a deferred batch waits before it is offered again');
deferring.advance(syncModule.DEFER_DELAY_MS);
var again = deferring.lastBatch();
assert.notStrictEqual(again.seq, deferred.seq);
assert.deepStrictEqual(again.records.slice(1), deferred.records.slice(1), 'the same operations are offered again');
deferring.ack(protocol.outcome.skipped, again);
assert.strictEqual(deferring.sync.snapshot().shadows['c|' + ACCOUNT + '|main'], undefined, 'a skipped view is forgotten');

var history = opened(V.history);
loadHistory(history, ['10', '9', '8', '7', '6']);
history.advance(2000);
history.answer('updates', journal([{type: 'message_deleted', chat_id: CHAT, message_id: '7', sequence: 1}]));
var removal = history.lastBatch();
assert.deepStrictEqual(records(removal, 'remove').map(function(record) { return record.id; }), ['7'], 'a deletion needs no read');
assert.strictEqual(history.named('history').length, 1);
history.ack();
history.advance(2000);
history.answer('updates', journal([{type: 'message_changed', chat_id: CHAT, message_id: '11', sequence: 2},
  {type: 'message_changed', chat_id: CHAT, message_id: '9', sequence: 3}]));
history.advance(3000);
var newest = history.open('history')[0];
assert.deepStrictEqual([newest.args[3].limit, newest.args[3].ids], [5, undefined], 'a new message reads the newest page');
history.answer('history', ok(page([message('11'), message('10'), message('9', {edit_date: 9, content: {kind: 'text', text: 'Edited'}}), message('8')])));
var upserts = history.lastBatch();
assert.deepStrictEqual(records(upserts, 'message').map(function(record) { return record.id; }), ['9', '11'], 'only changed and new messages cross');
history.ack();
history.advance(2000);
history.answer('updates', journal([{type: 'message_changed', chat_id: CHAT, message_id: '6', sequence: 4}]));
history.advance(3000);
var older = history.open('history')[0];
assert.deepStrictEqual([older.args[3].ids, older.args[3].limit], ['6', undefined], 'an edit below the newest page is read by id');
history.answer('history', ok({items: [message('6', {edit_date: 4, content: {kind: 'text', text: 'Old edit'}})], missing: [], partial: false,
  updates_cursor: 'u'}));
assert.deepStrictEqual(records(history.lastBatch(), 'message').map(function(record) { return [record.id, record.text]; }), [['6', 'Old edit']]);

var racing = opened(V.history);
loadHistory(racing, ['10', '9', '8']);
racing.advance(2000);
racing.answer('updates', journal([{type: 'message_changed', chat_id: CHAT, message_id: '11', sequence: 1}]));
racing.advance(3000);
var pending = racing.open('history')[0];
racing.advance(2000);
racing.answer('updates', journal([{type: 'message_changed', chat_id: CHAT, message_id: '12', sequence: 2}]));
pending.answered = true;
pending.callback(ok(page([message('11'), message('10'), message('9'), message('8')])));
racing.ack();
racing.advance(3000);
assert.strictEqual(racing.open('history').length, 1, 'an event during a read keeps the view dirty after the batch is applied');

var overflowing = opened(V.history);
loadHistory(overflowing, ['30', '29']);
overflowing.advance(2000);
var many = [];
for (var index = 1; index <= 20; ++index) { many.push({type: 'message_changed', chat_id: CHAT, message_id: String(index), sequence: index}); }
overflowing.answer('updates', journal(many));
overflowing.advance(3000);
var full = overflowing.open('history')[0];
assert.strictEqual(full.args[3].ids, undefined, 'too many changed ids read the whole view');

var paging = opened(V.chats);
loadChats(paging, ['1']);
paging.advance(2000);
paging.answer('updates', journal([], {has_more: true}));
assert.strictEqual(paging.open('updates').length, 1, 'an empty page with more behind it is followed at once');
paging.answer('updates', journal([], {has_more: true}));
paging.answer('updates', journal([], {has_more: true}));
paging.answer('updates', journal([], {has_more: true}));
assert.strictEqual(paging.open('updates').length, 0, 'after three pages the coordinator yields');
paging.advance(0);
assert.strictEqual(paging.open('updates').length, 1);

var tempo = opened(V.chats);
function gap(stack) {
  var before = stack.named('updates').length;
  var waited = 0;
  while (stack.named('updates').length === before && waited < 60000) {
    stack.advance(500);
    waited += 500;
  }
  stack.answer('updates', journal([]));
  return waited;
}
assert.strictEqual(gap(tempo), syncModule.TEMPO_ACTIVE_MS, 'the active account is polled every two seconds');
tempo.advance(31000);
tempo.answer('updates', journal([]));
assert.strictEqual(gap(tempo), syncModule.TEMPO_QUIET_MS, 'a quiet account slows down');
tempo.interest({account: ACCOUNT, view: V.chats, flags: protocol.sync_flag.focus | protocol.sync_flag.idle});
if (tempo.open('updates').length) { tempo.answer('updates', journal([])); }
assert.strictEqual(gap(tempo), syncModule.TEMPO_IDLE_MS, 'an idle watch is polled every fifteen seconds');
tempo.interest({account: ACCOUNT, view: V.chats, flags: 0});
if (tempo.open('updates').length) { tempo.answer('updates', journal([])); }
assert.strictEqual(gap(tempo), syncModule.TEMPO_BACKGROUND_MS, 'without focus the account is polled every thirty seconds');
tempo.interest({account: ACCOUNT, view: V.accounts, flags: protocol.sync_flag.focus});
if (tempo.open('updates').length) { tempo.answer('updates', journal([])); }
assert.strictEqual(gap(tempo), syncModule.TEMPO_QUIET_MS, 'the account list polls its selected account slowly');
tempo.interest({account: OTHER, view: V.chats});
assert.strictEqual(tempo.last('updates').args[1], OTHER, 'switching the account polls the new one');
tempo.answer('updates', journal([]));
tempo.advance(120000);
assert.ok(tempo.named('updates').every(function(call) { return call.answered || call.args[1] === OTHER; }), 'the previous account is no longer polled');

var failing = opened(V.chats);
failing.advance(2000);
failing.answer('updates', failure(0, 'network.unavailable'));
assert.strictEqual(failing.batches().length, 1, 'one failure does not report a stale view');
var waits = [];
[1, 2, 3].forEach(function() {
  var before = failing.named('updates').length;
  var waited = 0;
  while (failing.named('updates').length === before && waited < 120000) { failing.advance(100); waited += 100; }
  waits.push(waited);
  failing.answer('updates', failure(0, 'network.unavailable'));
});
assert.ok(waits[0] >= 800 && waits[0] <= 1300 && waits[1] >= 1600 && waits[1] <= 2500 && waits[2] >= 3200 && waits[2] <= 4900, 'errors back off: ' + waits);
var stale = records(failing.lastBatch(), 'status')[0];
assert.deepStrictEqual([stale.flags, stale.code], [protocol.status_flag.stale, protocol.result.backend_unavailable], 'repeated failures mark the view stale');
failing.ack();
failing.advance(10000);
failing.answer('updates', failure(429, 'rate_limit.exceeded', 20));
failing.ack();
var before = failing.named('updates').length;
failing.advance(19000);
assert.strictEqual(failing.named('updates').length, before, 'Retry-After is honoured');
failing.advance(2000);
failing.answer('updates', journal([]));
var fresh = records(failing.lastBatch(), 'status')[0];
assert.deepStrictEqual([fresh.flags, fresh.code], [0, protocol.result.ok], 'a successful poll clears the stale mark');

var lossy = opened(V.chats);
loadChats(lossy, ['1']);
lossy.advance(2000);
lossy.answer('updates', journal([{type: 'chat_changed', chat_id: '1', field: 'title', sequence: 1}]));
lossy.advance(3000);
lossy.answer('chats', ok(page([chat('1', {title: 'Renamed'})])));
var lostBatch = lossy.lastBatch();
lossy.advance(syncModule.ACK_TIMEOUT_MS);
assert.strictEqual(lossy.lastBatch().seq, lostBatch.seq, 'an unacknowledged batch is sent again with the same sequence');
assert.strictEqual(lossy.batches().length, 3);
lossy.hello(lossy.link.instance(), lostBatch.seq);
assert.strictEqual(lossy.sync.snapshot().inflight, 0, 'a reconnecting watch that applied the batch acknowledges it');
var unapplied = opened(V.chats);
loadChats(unapplied, ['1']);
unapplied.advance(2000);
unapplied.answer('updates', journal([{type: 'chat_changed', chat_id: '1', field: 'title', sequence: 1}]));
unapplied.advance(3000);
unapplied.answer('chats', ok(page([chat('1', {title: 'Renamed'})])));
var waiting = unapplied.lastBatch();
unapplied.hello(unapplied.link.instance(), waiting.seq - 1);
assert.strictEqual(unapplied.lastBatch().seq, waiting.seq, 'the same instance gets the unacknowledged batch again');
assert.strictEqual(unapplied.batches().length, 3);
unapplied.advance(syncModule.ACK_TIMEOUT_MS * 3);
assert.ok(unapplied.sync.snapshot().broken, 'a watch that never answers stops content polling');
var polls = unapplied.named('updates').length;
var probes = unapplied.batches().length;
unapplied.advance(60000);
assert.strictEqual(unapplied.named('updates').length, polls);
assert.ok(unapplied.batches().length > probes && unapplied.lastBatch().seq === waiting.seq, 'a broken link is probed with the same batch');
unapplied.ack(unapplied.lastBatch());
assert.ok(!unapplied.sync.snapshot().broken, 'an answer to a probe repairs the link without a hello');
assert.ok(unapplied.open('updates').length > 0 || unapplied.named('updates').length > polls, 'polling resumes');

var silent = opened(V.chats);
loadChats(silent, ['1']);
silent.advance(2000);
silent.answer('updates', journal([{type: 'chat_changed', chat_id: '1', field: 'title', sequence: 1}]));
silent.advance(3000);
silent.answer('chats', ok(page([chat('1', {title: 'Renamed'})])));
silent.advance(syncModule.ACK_TIMEOUT_MS * 3);
assert.ok(silent.sync.snapshot().broken);
var resent = silent.batches().length;
silent.interest({account: ACCOUNT, view: V.chats, flags: protocol.sync_flag.focus | protocol.sync_flag.idle});
assert.strictEqual(silent.batches().length, resent + 1, 'any message from the watch resends the pending batch at once');

var restarted = opened(V.chats);
loadChats(restarted, ['1', '2']);
restarted.ack();
restarted.hello(12345, 9);
var snapshot = restarted.sync.snapshot();
assert.deepStrictEqual([Object.keys(snapshot.shadows).length, snapshot.inflight, snapshot.jobs], [0, 0, 0], 'a new watch instance starts from nothing');
restarted.interest({account: ACCOUNT, view: V.chats});
loadChats(restarted, ['1']);
assert.ok(restarted.lastBatch() === null || restarted.lastBatch().seq >= 1);

var reset = opened(V.chats);
loadChats(reset, ['1', '2']);
reset.ack();
reset.advance(2000);
reset.answer('updates', journal([{type: 'chat_changed', chat_id: '2', field: 'title', sequence: 1}]));
reset.advance(3000);
var orphan = reset.open('chats')[0];
var batches = reset.batches().length;
reset.sync.reset();
orphan.answered = true;
orphan.callback(ok(page([chat('2', {title: 'Renamed'}), chat('1')])));
assert.strictEqual(reset.batches().length, batches, 'a read from before a reset reaches nothing');
assert.ok(orphan.aborted, 'a reset aborts the read in flight');

var large = opened(V.chats);
var many20 = [];
for (var item = 0; item < 20; ++item) { many20.push(String(100 + item)); }
loadChats(large, many20);
large.ack();
large.advance(2000);
large.answer('updates', journal([{type: 'chat_changed', chat_id: '100', field: 'title', sequence: 1}]));
large.advance(3000);
large.answer('chats', ok(page(many20.slice().reverse().map(function(id) { return chat(id, {title: new Array(60).join('Длинный заголовок ')}); }))));
var invalidated = records(large.lastBatch(), 'invalidate');
assert.strictEqual(invalidated.length, 1, 'a change too big for one message becomes an invalidation');
assert.deepStrictEqual([invalidated[0].view, invalidated[0].reason], [V.chats, protocol.invalidate.reload]);
large.ack();
assert.strictEqual(large.sync.snapshot().shadows['c|' + ACCOUNT + '|main'], undefined);

var leasing = stackFactory.create({inbox: 2048});
leasing.hello(0, 0);
leasing.interest({account: ACCOUNT, view: V.history, chat: CHAT});
assert.deepStrictEqual(leasing.last('renewInterest').args.slice(1, 3), [ACCOUNT, CHAT], 'an open chat is leased at once');
leasing.interest({account: ACCOUNT, view: V.reader, chat: CHAT, message: '9'});
assert.strictEqual(leasing.named('renewInterest').length, 1, 'the reader keeps the same lease');
leasing.advance(30000);
assert.strictEqual(leasing.named('renewInterest').length, 2, 'the lease is renewed every thirty seconds');
leasing.interest({account: ACCOUNT, view: V.chats});
assert.deepStrictEqual(leasing.last('releaseInterest').args.slice(1, 3), [ACCOUNT, CHAT], 'leaving the chat releases it');
leasing.advance(60000);
assert.strictEqual(leasing.named('renewInterest').length, 2);

var photos = opened(V.history);
loadHistory(photos, ['69']);
photos.interest({account: ACCOUNT, view: V.media, chat: CHAT, message: '69', index: 0});
photos.sync.pulledMedia({account: ACCOUNT, chat: CHAT, message: '69', index: 0, spec: {width: 260, height: 260, shape: 'round', budget: 28672, formats: 'p4,p2',
  reveal: false}, variant: 'v1'});
photos.advance(2000);
if (photos.open('updates').length) {
  photos.answer('updates', journal([{type: 'media_changed', chat_id: CHAT, message_id: '69', index: 0, state: 'ready', sequence: 1}]));
}
var ready = photos.batches().map(function(batch) { return records(batch, 'invalidate')[0]; }).filter(Boolean)[0];
assert.deepStrictEqual([ready.view, ready.reason, ready.message], [V.media, protocol.invalidate.ready, '69'], 'a finished download is announced');
settle(photos);
photos.advance(2000);
photos.answer('updates', journal([{type: 'message_changed', chat_id: CHAT, message_id: '69', sequence: 2}]));
settle(photos);
if (photos.open('history').length) { photos.answer('history', ok(page([message('69')]))); }
settle(photos);
var check = photos.open('media')[0];
assert.strictEqual(check.args[4].known_variant, 'v1', 'a changed message is checked against the image on screen');
photos.answer('media', ok({state: 'ready', index: 0, count: 1, item_message_id: '69', has_spoiler: false, variant: 'v2'}));
var changed = records(photos.lastBatch(), 'invalidate')[0];
assert.deepStrictEqual([changed.view, changed.reason], [V.media, protocol.invalidate.changed], 'a replaced attachment hides the old image');

var listing = stackFactory.create({inbox: 2048});
listing.hello(0, 0);
listing.request({REQUEST_KIND: R.bootstrap, REQUEST_SEQ: 1});
listing.answer('preferences', ok({default_account_id: null, chat_list: 'main'}));
listing.answer('accounts', ok([{id: ACCOUNT, label: 'A', lifecycle: 'active', runtime: {available: true, authorization_state: 'ready'}}]));
listing.interest({account: '', view: V.accounts});
listing.advance(60000);
listing.answer('accounts', ok([{id: ACCOUNT, label: 'A', lifecycle: 'active', runtime: {available: true, authorization_state: 'awaiting_code'}},
  {id: OTHER, label: 'B', lifecycle: 'active', runtime: {available: true, authorization_state: 'ready'}}]));
assert.deepStrictEqual(listing.forgotten, [ACCOUNT], 'an account that needs a new login is forgotten on the phone');
var accountOps = records(listing.lastBatch(), 'account');
assert.deepStrictEqual(accountOps.map(function(record) { return [record.id, record.state]; }),
  [[ACCOUNT, protocol.account_state.needs_login], [OTHER, protocol.account_state.ready]], 'the account list follows the server while it is on screen');
listing.ack();
listing.interest({account: ACCOUNT, view: V.chats});
var accountsCalls = listing.named('accounts').length;
listing.advance(180000);
assert.strictEqual(listing.named('accounts').length, accountsCalls, 'the account list is not polled while hidden');

var generations = stackFactory.create({inbox: 2048});
generations.hello(0, 0);
generations.request({REQUEST_KIND: R.bootstrap, REQUEST_SEQ: 1});
generations.answer('preferences', ok({default_account_id: null, chat_list: 'main'}));
generations.answer('accounts', ok([{id: ACCOUNT, label: 'A', lifecycle: 'active', authorization_generation: 3, runtime: {available: true, authorization_state: 'ready'}},
  {id: OTHER, label: 'B', lifecycle: 'active', authorization_generation: 1, runtime: {available: true, authorization_state: 'ready'}}]));
generations.interest({account: ACCOUNT, view: V.accounts});
generations.advance(60000);
generations.answer('accounts', ok([{id: ACCOUNT, label: 'A', lifecycle: 'active', authorization_generation: 4, runtime: {available: true, authorization_state: 'ready'}}]));
assert.deepStrictEqual(generations.forgotten.sort(), [ACCOUNT, OTHER].sort(), 'a new authorization and a removed account both drop what the phone held');
assert.ok(!generations.updates.primed(ACCOUNT), 'the cursor of the old authorization is gone');
var lostStatus = records(generations.lastBatch(), 'status')[0];
assert.strictEqual(lostStatus && lostStatus.code, protocol.result.account_needs_login, 'the watch closes the screens of the old authorization');

var logout = opened(V.chats);
logout.advance(syncModule.TEMPO_ACTIVE_MS);
logout.answer('updates', failure(409, 'authorization.invalid_state'));
logout.ack();
var statusBatches = logout.batches().length;
for (var attempt = 0; attempt < 3; ++attempt) {
  logout.advance(60000);
  if (logout.open('updates').length) { logout.answer('updates', failure(409, 'authorization.invalid_state')); }
}
assert.deepStrictEqual(logout.forgotten, [ACCOUNT], 'a logged out account is forgotten once');
assert.strictEqual(logout.batches().length, statusBatches, 'the watch is told about the logout once');

[0.999999999, 0.5].forEach(function(value) {
  var instance = syncModule.createLink(function() { return value; }).instance();
  assert.ok(instance > 0 && instance <= 0x7FFFFFFF, 'the instance travels as a signed 32-bit AppMessage integer');
});

var genPoll = opened(V.chats);
loadChats(genPoll, ['1']);
genPoll.advance(2000);
genPoll.answer('updates', journal([], {authorization_generation: 2}));
genPoll.advance(2000);
genPoll.answer('updates', journal([], {authorization_generation: 3}));
assert.deepStrictEqual(genPoll.forgotten, [ACCOUNT], 'authorization_generation change on /updates forgets the account immediately');
assert.strictEqual(records(genPoll.lastBatch(), 'status')[0].code, protocol.result.account_needs_login);

var missingOlder = opened(V.history);
loadHistory(missingOlder, ['10', '9', '8', '7', '6']);
missingOlder.advance(2000);
missingOlder.answer('updates', journal([{type: 'message_changed', chat_id: CHAT, message_id: '11', sequence: 1}]));
missingOlder.advance(3000);
missingOlder.answer('history', ok(page([message('11'), message('10'), message('9'), message('8')])));
missingOlder.ack();
missingOlder.advance(2000);
missingOlder.answer('updates', journal([{type: 'message_changed', chat_id: CHAT, message_id: '6', sequence: 2}]));
missingOlder.advance(3000);
missingOlder.answer('history', ok({items: [], missing: ['6'], partial: false, updates_cursor: 'u'}));
assert.deepStrictEqual(records(missingOlder.lastBatch(), 'remove').map(function(record) { return record.id; }), ['6'], 'missing older ids are removed from the watch');

var drifted = opened(V.chats);
loadChats(drifted, ['1', '2']);
drifted.ack();
drifted.advance(2000);
drifted.answer('updates', journal([{type: 'chat_changed', chat_id: '1', field: 'title', sequence: 1}]));
drifted.advance(3000);
drifted.answer('chats', ok(page([chat('1', {title: 'New'}), chat('2')])));
drifted.ack(protocol.outcome.applied, undefined, 5);
assert.strictEqual(drifted.sync.snapshot().shadows['c|' + ACCOUNT + '|main'], undefined, 'mismatched VIEW_LENGTH drops a drifted chat shadow');

var pulledOverDefer = opened(V.chats);
loadChats(pulledOverDefer, ['1', '2']);
pulledOverDefer.ack();
pulledOverDefer.advance(2000);
pulledOverDefer.answer('updates', journal([{type: 'chat_changed', chat_id: '2', field: 'position', sequence: 1}]));
pulledOverDefer.advance(3000);
pulledOverDefer.answer('chats', ok(page([chat('2'), chat('1')])));
var deferredBatch = pulledOverDefer.lastBatch();
pulledOverDefer.ack(protocol.outcome.deferred, deferredBatch);
var countBeforePull = pulledOverDefer.batches().length;
loadChats(pulledOverDefer, ['1', '2', '3']);
pulledOverDefer.advance(syncModule.DEFER_DELAY_MS + 100);
assert.strictEqual(pulledOverDefer.batches().length, countBeforePull, 'a fresh pull cancels a pending deferred batch');

process.stdout.write('PKJS sync tests passed\n');
