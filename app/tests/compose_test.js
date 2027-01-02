'use strict';
var assert = require('assert');
var protocol = require('../src/pkjs/lib/protocol.generated');
var settings = require('../src/pkjs/lib/settings');
var text = require('../src/pkjs/lib/text');
var compose = require('../src/pkjs/lib/compose');
var apiModule = require('../src/pkjs/lib/api');
var stackFactory = require('./helpers/stack');

var ACCOUNT = '00112233-4455-4677-8899-aabbccddeeff';
var CHAT = '-1009007199254740993';
var R = protocol.request;
var TOKEN = 'tb_' + new Array(44).join('a');

function harness(shared) {
  var storage = shared ? shared.storage : undefined;
  var logs = [];
  var stack = stackFactory.create({storage: storage, inbox: 2048, log: function(line) { logs.push(line); }});
  if (!shared) { settings.save(stack.storage, {address: 'tg.example:443', ssl: true, token: TOKEN}); }
  var sequence = 0;
  stack.logs = logs;
  stack.memory = stack.storage.memory;
  stack.request = function(payload) { payload.REQUEST_SEQ = ++sequence; stack.reader.handle(payload); return sequence; };
  stack.reply = function(name, result) { return stack.answer(name, result); };
  stack.pushed = function() {
    var found = [];
    stack.batches().forEach(function(batch) { found = found.concat(batch.records.filter(function(item) { return item.type !== 'batch'; })); });
    return found;
  };
  return stack;
}
function ok(data) { return {ok: true, status: 200, data: data}; }
function failure(status, code, retryAfter) {
  return {ok: false, status: status, code: code, retryAfter: retryAfter === undefined ? null : retryAfter, action: apiModule.classify(protocol, status, code), data: null};
}
function operation(state, extra) {
  var value = {id: 'op-1', state: state, chat_id: CHAT, reply_to_message_id: null, message_id: state === 'sent' ? '900' : null, error: null,
    retryable: false, reply_dropped: false};
  Object.keys(extra || {}).forEach(function(key) { value[key] = extra[key]; });
  return ok({operation: value});
}
function bytes(value) { return Array.prototype.slice.call(Buffer.from(value, 'utf8')); }
function draftFrom(h, textValue, reply) {
  var id = h.request({REQUEST_KIND: R.draft, ACCOUNT_ID: ACCOUNT, ENTITY_ID: CHAT, MESSAGE_ID: reply || '', PAYLOAD: bytes(textValue), TEXT_LIMIT: 512});
  return h.response(id);
}
function primed(h) {
  h.reply('updates', ok({events: [], cursor: 'c0', has_more: false, status: {connection: 'ready', proxy: false}}));
}

assert.strictEqual(compose.canonical('  Hi\r\nthere\u0007​  '), 'Hi\nthere​');
assert.strictEqual(compose.canonical('é'), 'é');

var templates = harness();
var listing = templates.request({REQUEST_KIND: R.templates, PAGE_OP: 0, TEXT_LIMIT: 20});
templates.reply('quickReplies', ok({items: [{id: 'a', text: 'On my way', position: 0}, {id: 'b', text: 'Позвоню позже, сейчас на встрече', position: 1}], revision: 7}));
var list = templates.response(listing);
assert.deepStrictEqual(list.records[0], {type: 'templates', revision: 7, count: 2, flags: 0});
assert.strictEqual(list.records[2].length, Buffer.byteLength('Позвоню позже, сейчас на встрече'));
assert.ok(Buffer.byteLength(list.records[2].preview) <= 20);
var stale = templates.request({REQUEST_KIND: R.templates, PAGE_OP: 4});
templates.reply('quickReplies', failure(0, 'network.unavailable'));
assert.strictEqual(templates.response(stale).flags & protocol.flag.stale, protocol.flag.stale, 'a failed refresh serves the last snapshot as stale');
assert.strictEqual(templates.response(stale).records[0].flags, 1);
var chosen = templates.request({REQUEST_KIND: R.draft, ACCOUNT_ID: ACCOUNT, ENTITY_ID: CHAT, TEMPLATE_INDEX: 1, TEMPLATES_REV: 7});
var picked = templates.response(chosen);
assert.strictEqual(picked.records[0].type, 'draft');
assert.strictEqual(text.decodeUtf8(picked.records[1].bytes), 'Позвоню позже, сейчас на встрече');
var outdated = templates.request({REQUEST_KIND: R.draft, ACCOUNT_ID: ACCOUNT, ENTITY_ID: CHAT, TEMPLATE_INDEX: 0, TEMPLATES_REV: 6});
assert.strictEqual(templates.response(outdated).code, protocol.result.cursor_lost, 'a template chosen from an older list is refused');

var sending = harness();
var created = draftFrom(sending, 'Привет\r\nс часов', '55');
var draftId = created.records[0].id;
assert.strictEqual(text.decodeUtf8(created.records[1].bytes), 'Привет\nс часов');
var first = sending.request({REQUEST_KIND: R.send, ACCOUNT_ID: ACCOUNT, ENTITY_ID: CHAT, MESSAGE_ID: '55', DRAFT_ID: draftId, ATTEMPT: 0});
primed(sending);
var post = sending.named('sendMessage')[0];
assert.deepStrictEqual(post.args[3], {text: 'Привет\nс часов', reply_to_message_id: '55'});
var key = post.args[4];
assert.ok(/^tbs-/.test(key));
var repeat = sending.request({REQUEST_KIND: R.send, ACCOUNT_ID: ACCOUNT, ENTITY_ID: CHAT, MESSAGE_ID: '55', DRAFT_ID: draftId, ATTEMPT: 0});
assert.strictEqual(sending.named('sendMessage').length, 1, 'a repeated send of the same attempt is not posted twice');
sending.reply('sendMessage', operation('sent'));
[first, repeat].forEach(function(id) {
  var state = sending.response(id).records[0];
  assert.strictEqual(state.type, 'send_state');
  assert.strictEqual(state.state, protocol.send_state.sent);
  assert.strictEqual(state.message, '900');
  assert.strictEqual(state.draftId, draftId);
});
var receipts = JSON.parse(sending.memory['telebezel-sends']);
assert.strictEqual(receipts.length, 1, 'a delivered result is kept as a receipt');
assert.deepStrictEqual([receipts[0].receipt, receipts[0].text, receipts[0].title, receipts[0].state, receipts[0].delivered], [true, '', '', 'sent', 'sent'],
  'a receipt keeps no message text');
var wrong = sending.request({REQUEST_KIND: R.send, ACCOUNT_ID: ACCOUNT, ENTITY_ID: '42', MESSAGE_ID: '55', DRAFT_ID: draftId, ATTEMPT: 1});
assert.strictEqual(sending.response(wrong).code, protocol.result.protocol_error, 'a send aimed elsewhere than the draft is refused');
assert.ok(sending.logs.join('\n').indexOf('Привет') === -1, 'message text never reaches the log');

var lost = harness();
var lostDraft = draftFrom(lost, 'Maybe lost').records[0].id;
var lostSend = lost.request({REQUEST_KIND: R.send, ACCOUNT_ID: ACCOUNT, ENTITY_ID: CHAT, DRAFT_ID: lostDraft, ATTEMPT: 0});
primed(lost);
lost.reply('sendMessage', failure(0, 'network.unavailable'));
lost.advance(1000);
lost.reply('sendMessage', failure(504, 'response.invalid'));
lost.advance(2000);
var keys = lost.named('sendMessage').map(function(call) { return call.args[4]; });
assert.strictEqual(keys.length, 3);
assert.ok(keys[0] === keys[1] && keys[1] === keys[2], 'every retry of a lost response reuses the idempotency key');
lost.reply('sendMessage', failure(0, 'network.unavailable'));
var unknown = lost.response(lostSend).records[0];
assert.strictEqual(unknown.state, protocol.send_state.unknown);
assert.strictEqual(unknown.code, protocol.result.send_unknown);
var checking = lost.request({REQUEST_KIND: R.send_check, DRAFT_ID: lostDraft});
assert.strictEqual(lost.named('sendMessage').length, 3, 'checking an unknown result never posts again');
assert.deepStrictEqual(lost.named('lookupSend')[0].args.slice(1, 3), [ACCOUNT, keys[0]], 'a send without an operation is looked up by its key');
lost.reply('lookupSend', failure(404, 'operation.not_found'));
assert.strictEqual(lost.response(checking).records[0].state, protocol.send_state.unknown, 'not found resolves nothing');
var checkingAgain = lost.request({REQUEST_KIND: R.send_check, DRAFT_ID: lostDraft});
lost.reply('lookupSend', operation('sent'));
assert.strictEqual(lost.response(checkingAgain).records[0].state, protocol.send_state.sent);
assert.strictEqual(lost.named('sendMessage').length, 3);

var refused = harness();
var refusedDraft = draftFrom(refused, 'No rights').records[0].id;
var forbidden = refused.request({REQUEST_KIND: R.send, ACCOUNT_ID: ACCOUNT, ENTITY_ID: CHAT, DRAFT_ID: refusedDraft, ATTEMPT: 0});
primed(refused);
refused.reply('sendMessage', failure(403, 'auth.insufficient_scope'));
assert.strictEqual(refused.response(forbidden).code, protocol.result.wrong_token_type);
var limited = refused.request({REQUEST_KIND: R.send, ACCOUNT_ID: ACCOUNT, ENTITY_ID: CHAT, DRAFT_ID: refusedDraft, ATTEMPT: 1});
refused.reply('sendMessage', failure(429, 'message.send_rate_limited', 30));
var limitedState = refused.response(limited).records[0];
assert.deepStrictEqual([limitedState.state, limitedState.code, limitedState.retryAfter, limitedState.flags & protocol.send_flag.retryable],
  [protocol.send_state.failed, protocol.result.send_rate_limited, 30, protocol.send_flag.retryable]);
var denied = refused.request({REQUEST_KIND: R.send, ACCOUNT_ID: ACCOUNT, ENTITY_ID: CHAT, DRAFT_ID: refusedDraft, ATTEMPT: 2});
refused.reply('sendMessage', operation('failed', {error: {code: 'message.reply_unavailable', retry_after: null}}));
assert.strictEqual(refused.response(denied).records[0].code, protocol.result.reply_unavailable);
var blocked = refused.request({REQUEST_KIND: R.send, ACCOUNT_ID: ACCOUNT, ENTITY_ID: CHAT, DRAFT_ID: refusedDraft, ATTEMPT: 3});
refused.reply('sendMessage', failure(403, 'message.send_forbidden'));
var blockedState = refused.response(blocked).records[0];
assert.deepStrictEqual([blockedState.state, blockedState.code, blockedState.flags & protocol.send_flag.retryable],
  [protocol.send_state.failed, protocol.result.send_forbidden, 0], 'a refused send is a result, not a token problem');
var hugeDraft = refused.request({REQUEST_KIND: R.draft, ACCOUNT_ID: ACCOUNT, ENTITY_ID: CHAT, PAYLOAD: bytes(new Array(1026).join('a'))});
assert.strictEqual(refused.response(hugeDraft).code, protocol.result.text_too_long, 'dictation longer than the watch buffer is refused, not cut');
var gone = refused.request({REQUEST_KIND: R.send, ACCOUNT_ID: ACCOUNT, ENTITY_ID: CHAT, DRAFT_ID: 99999, ATTEMPT: 0});
assert.strictEqual(refused.response(gone).code, protocol.result.draft_lost);

var later = harness();
later.hello(0, 0);
var laterDraft = draftFrom(later, 'Late result').records[0].id;
var laterSend = later.request({REQUEST_KIND: R.send, ACCOUNT_ID: ACCOUNT, ENTITY_ID: CHAT, DRAFT_ID: laterDraft, ATTEMPT: 0});
primed(later);
later.reply('sendMessage', operation('pending', {temporary_message_id: '1000000'}));
assert.strictEqual(later.response(laterSend).records[0].state, protocol.send_state.pending);
var busyDraft = draftFrom(later, 'Second').records[0].id;
later.advance(2000);
var poll = later.named('updates')[1];
assert.deepStrictEqual(poll.args[2], {cursor: 'c0'}, 'tracking reuses the cursor taken before sending');
later.reply('updates', ok({events: [{type: 'send_changed', sequence: 3, operation_id: 'op-1', chat_id: CHAT, message_id: '901', temporary_message_id: '1000000',
  state: 'sent', retryable: false, reply_dropped: true, error: null}], cursor: 'c1', has_more: false, status: {connection: 'ready', proxy: false}}));
var pushed = later.pushed();
assert.strictEqual(pushed.length, 1);
assert.deepStrictEqual([pushed[0].type, pushed[0].state, pushed[0].message, pushed[0].flags & protocol.send_flag.reply_dropped],
  ['send_state', protocol.send_state.sent, '901', protocol.send_flag.reply_dropped]);
var beforeAck = JSON.parse(later.memory['telebezel-sends']).filter(function(entry) { return entry.draftId === laterDraft; })[0];
assert.strictEqual(beforeAck.receipt, false, 'a result stays complete until the watch applied it');
assert.strictEqual(beforeAck.text, 'Late result');
later.ack();
var afterAck = JSON.parse(later.memory['telebezel-sends']).filter(function(entry) { return entry.draftId === laterDraft; })[0];
assert.deepStrictEqual([afterAck.receipt, afterAck.text], [true, ''], 'an applied result becomes a receipt');
later.advance(60000);
assert.strictEqual(later.named('updates').length, 2, 'tracking stops once nothing is pending');
assert.ok(busyDraft > laterDraft);

var restart = harness();
var restartDraft = draftFrom(restart, 'Across restart').records[0].id;
restart.request({REQUEST_KIND: R.send, ACCOUNT_ID: ACCOUNT, ENTITY_ID: CHAT, DRAFT_ID: restartDraft, ATTEMPT: 0});
primed(restart);
restart.reply('sendMessage', operation('pending'));
var stored = JSON.parse(restart.memory['telebezel-sends']);
assert.strictEqual(stored.length, 1);
assert.strictEqual(stored[0].operationId, 'op-1');
var reopened = harness(restart);
reopened.hello(0, 0);
var restored = reopened.pushed().filter(function(item) { return item.type === 'pending_send'; });
assert.strictEqual(restored.length, 1, 'an open send is delivered again after a restart');
assert.deepStrictEqual([restored[0].draftId, restored[0].state, restored[0].flags & protocol.send_flag.restored, restored[0].preview],
  [restartDraft, protocol.send_state.pending, protocol.send_flag.restored, 'Across restart']);
reopened.ack();
reopened.advance(2000);
reopened.reply('updates', ok({events: [], cursor: 'r1', has_more: false, status: {connection: 'ready', proxy: false}}));
assert.strictEqual(reopened.named('sendStatus').length, 1, 'a journal restarted without a cursor is reconciled once through the send status');
reopened.reply('sendStatus', operation('failed', {error: {code: 'message.send_forbidden', retry_after: null}}));
var failedPush = reopened.pushed().filter(function(item) { return item.type === 'send_state'; });
assert.strictEqual(failedPush[0].code, protocol.result.send_forbidden);
reopened.ack();
var retry = reopened.request({REQUEST_KIND: R.send, ACCOUNT_ID: ACCOUNT, ENTITY_ID: CHAT, DRAFT_ID: restartDraft, ATTEMPT: 1});
assert.strictEqual(reopened.named('sendMessage')[0].args[3].text, 'Across restart', 'a restored draft can be sent again as a new attempt');
assert.notStrictEqual(reopened.named('sendMessage')[0].args[4], stored[0].key);
reopened.reply('sendMessage', operation('sent', {id: 'op-2'}));
assert.strictEqual(reopened.response(retry).records[0].state, protocol.send_state.sent);
var discard = reopened.request({REQUEST_KIND: R.draft_discard, DRAFT_ID: restartDraft});
assert.strictEqual(reopened.response(discard).code, protocol.result.ok);
assert.ok(JSON.parse(reopened.memory['telebezel-sends']).every(function(entry) { return entry.receipt && entry.text === ''; }));

var prepared = harness();
var preparedDraft = draftFrom(prepared, 'Prepared before a restart').records[0].id;
var resumed = harness(prepared);
var resumedSend = resumed.request({REQUEST_KIND: R.send, ACCOUNT_ID: ACCOUNT, ENTITY_ID: CHAT, DRAFT_ID: preparedDraft, ATTEMPT: 0});
assert.strictEqual(resumed.named('sendMessage').length, 0, 'a restored draft is never sent by itself');
primed(resumed);
assert.strictEqual(resumed.named('sendMessage')[0].args[3].text, 'Prepared before a restart', 'the prepared draft survives a PKJS restart');
resumed.reply('sendMessage', operation('sent'));
assert.strictEqual(resumed.response(resumedSend).records[0].state, protocol.send_state.sent);

var full = harness();
var stamp = 1000;
var entries = [];
for (var index = 0; index < compose.ENTRY_LIMIT; ++index) {
  entries.push({draftId: 500 + index, attempt: 0, key: 'tbs-full-' + index, operationId: 'op-f' + index, state: 'pending', account: ACCOUNT, chat: CHAT,
    reply: '', title: '', text: 'Pending ' + index, created: stamp, tracked: stamp, fingerprint: compose.fingerprint(settings.load(full.storage)),
    delivered: null, receipt: false});
}
full.storage.setItem('telebezel-sends', JSON.stringify(entries));
var fullDraft = draftFrom(full, 'One too many').records[0].id;
var refusedFull = full.request({REQUEST_KIND: R.send, ACCOUNT_ID: ACCOUNT, ENTITY_ID: CHAT, DRAFT_ID: fullDraft, ATTEMPT: 0});
assert.strictEqual(full.response(refusedFull).code, protocol.result.send_queue_full, 'unconfirmed sends are never evicted');
assert.strictEqual(full.named('sendMessage').length, 0);
entries[0].receipt = true;
entries[0].state = 'sent';
entries[0].text = '';
var spare = harness();
settings.save(spare.storage, settings.load(full.storage));
spare.storage.setItem('telebezel-sends', JSON.stringify(entries));
var spareDraft = draftFrom(spare, 'Fits after a receipt').records[0].id;
spare.request({REQUEST_KIND: R.send, ACCOUNT_ID: ACCOUNT, ENTITY_ID: CHAT, DRAFT_ID: spareDraft, ATTEMPT: 0});
primed(spare);
assert.strictEqual(spare.named('sendMessage').length, 1, 'an old receipt makes room');

var broken = harness();
var brokenDraft = draftFrom(broken, 'Cannot be saved').records[0].id;
broken.storage.failing = true;
var unsaved = broken.request({REQUEST_KIND: R.send, ACCOUNT_ID: ACCOUNT, ENTITY_ID: CHAT, DRAFT_ID: brokenDraft, ATTEMPT: 0});
assert.strictEqual(broken.response(unsaved).code, protocol.result.storage_unavailable, 'a send that cannot be stored is not started');
assert.strictEqual(broken.named('sendMessage').length, 0);

var switching = harness();
var switchDraft = draftFrom(switching, 'Pending').records[0].id;
switching.request({REQUEST_KIND: R.send, ACCOUNT_ID: ACCOUNT, ENTITY_ID: CHAT, DRAFT_ID: switchDraft, ATTEMPT: 0});
primed(switching);
switching.reply('sendMessage', operation('pending'));
switching.reader.compose.reset(settings.load(switching.storage), false);
assert.ok(switching.memory['telebezel-sends'], 'a reset against the same server keeps tracking');
settings.save(switching.storage, {address: 'other.example:443', ssl: true, token: TOKEN});
switching.reader.compose.reset(settings.load(switching.storage), true);
assert.strictEqual(switching.memory['telebezel-sends'], undefined, 'another server forgets pending sends');
assert.strictEqual(switching.memory['telebezel-draft'], undefined, 'another server forgets the prepared draft');

var rateAfterLost = harness();
rateAfterLost.hello(0, 0);
var rateDraft = draftFrom(rateAfterLost, 'Ambiguous then 429').records[0].id;
assert.strictEqual(JSON.parse(rateAfterLost.memory['telebezel-draft']).title, '', 'chat titles are not persisted in localStorage');
var rateSend = rateAfterLost.request({REQUEST_KIND: R.send, ACCOUNT_ID: ACCOUNT, ENTITY_ID: CHAT, DRAFT_ID: rateDraft, ATTEMPT: 0});
primed(rateAfterLost);
rateAfterLost.reply('sendMessage', failure(504, 'response.invalid'));
rateAfterLost.advance(1000);
rateAfterLost.reply('sendMessage', failure(429, 'message.send_rate_limited', 15));
var rateState = rateAfterLost.response(rateSend).records[0];
assert.strictEqual(rateState.state, protocol.send_state.unknown, 'a 429 after a lost response stays unknown and never offers retry as failed');
rateAfterLost.advance(2000);
rateAfterLost.reply('updates', ok({events: [], cursor: 'c1', has_more: false, status: {connection: 'ready', proxy: false}}));
assert.strictEqual(rateAfterLost.named('lookupSend').length, 1, 'periodic tracking resolves an unknown send by key without resync');
rateAfterLost.reply('lookupSend', operation('sent', {id: 'op-lost', message_id: '902'}));
assert.strictEqual(rateAfterLost.pushed().filter(function(item) { return item.type === 'send_state' && item.state === protocol.send_state.sent; }).length, 1);

process.stdout.write('PKJS compose tests passed\n');
