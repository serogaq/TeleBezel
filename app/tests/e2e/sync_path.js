'use strict';
var assert = require('assert');
var childProcess = require('child_process');
var path = require('path');
var readline = require('readline');
var protocol = require('../../src/pkjs/lib/protocol.generated');
var e2e = require('./harness');
var mockApi = require('./mock_api');

var root = path.resolve(__dirname, '../..');
var binary = path.join(root, 'build', 'watch_replay');
childProcess.execFileSync(process.env.CC || 'cc', ['-std=c99', '-Wall', '-Wextra', '-Werror', '-Isrc/c', 'tests/watch_replay.c', 'src/c/sync.c', 'src/c/chats.c',
  'src/c/history.c', 'src/c/session.c', 'src/c/scratch.c', 'src/c/request_layer.c', 'src/c/codec.c', 'src/c/text.c', 'src/c/errors.c', '-o', binary],
{cwd: root, stdio: 'inherit'});

var CHAT = '-1009007199254740993';
var R = protocol.request;

function hex(bytes) { return Buffer.from(bytes || []).toString('hex'); }

function watch(phone) {
  var child = childProcess.spawn(binary, [], {stdio: ['pipe', 'pipe', 'inherit']});
  var lines = readline.createInterface({input: child.stdout});
  var seen = 0;
  var outputs = [];
  var device = {phone: phone, outputs: outputs, acks: [], records: [], messages: [], renewed: [], states: []};
  function write(line) { child.stdin.write(line + '\n'); }
  lines.on('line', function(line) {
    var value = JSON.parse(line);
    outputs.push(value);
    if (value.request !== undefined) {
      device.phone.raw({REQUEST_KIND: value.kind, REQUEST_SEQ: value.request, ACCOUNT_ID: value.account, ENTITY_ID: value.chat, MESSAGE_ID: value.message,
        PAGE_OP: value.page_op, LIST: value.list, PAGE_LIMIT: value.page_limit, TEXT_LIMIT: value.text_limit, INSTANCE: value.instance, BATCH_SEQ: value.batch,
        INBOX_SIZE: 2048});
    } else if (value.ack !== undefined) {
      device.acks.push(value);
      device.phone.raw({REQUEST_KIND: R.applied, REQUEST_SEQ: 1, INSTANCE: value.instance, BATCH_SEQ: value.ack, OUTCOME: value.outcome, VIEW_LENGTH: value.length});
    } else if (value.record !== undefined) {
      device.records.push(value);
    } else if (value.message !== undefined) {
      device.messages.push(value);
    } else if (value.renewed !== undefined) {
      device.renewed.push(value.renewed);
    } else if (value.state) {
      device.states.push(value.state);
    }
  });
  var pump = setInterval(function() {
    var messages = device.phone.messages;
    for (; seen < messages.length; ++seen) {
      var message = messages[seen];
      if (message.RESPONSE_KIND === protocol.response.ready) { write('ready ' + message.REQUEST_SEQ + ' ' + (message.INSTANCE >>> 0)); }
      else if (message.RESPONSE_KIND === protocol.response.batch) { write('batch ' + message.REQUEST_SEQ + ' ' + hex(message.PAYLOAD)); }
      else if (message.RESPONSE_KIND === protocol.response.data) {
        write(['data', message.REQUEST_SEQ, message.RESULT_CODE, message.PAGE_FLAGS || 0, message.CHUNK_INDEX, message.CHUNK_TOTAL].join(' ') +
          (message.PAYLOAD && message.PAYLOAD.length ? ' ' + hex(message.PAYLOAD) : ''));
      }
    }
  }, 5);
  device.command = write;
  device.attach = function(next) {
    device.phone = next;
    seen = 0;
  };
  device.state = function() {
    var count = device.states.length;
    write('state');
    return e2e.waitFor(function() { return device.states.length > count ? device.states[device.states.length - 1] : null; }, 5000, 'watch state');
  };
  device.until = function(check, label, timeout) {
    return e2e.waitFor(function() {
      var count = device.states.length;
      write('state');
      return device.states.length > count && check(device.states[device.states.length - 1]) ? device.states[device.states.length - 1] : null;
    }, timeout || 15000, label);
  };
  device.close = function() {
    clearInterval(pump);
    child.stdin.end();
    child.kill();
  };
  return device;
}

function poll(device, check, label, timeout) {
  return new Promise(function(resolve, reject) {
    var started = Date.now();
    (function step() {
      device.state().then(function(value) {
        if (check(value)) { resolve(value); return; }
        if (Date.now() - started > (timeout || 15000)) { reject(new Error('timeout waiting for ' + label + ': ' + JSON.stringify(value))); return; }
        setTimeout(step, 100);
      }, reject);
    })();
  });
}

function ids(list) { return list.map(function(item) { return item.id; }); }

function run() {
  var mock = mockApi.create();
  var memory = {};
  return new Promise(function(resolve) { mock.listen(0, resolve); }).then(function(port) {
    var address = '127.0.0.1:' + port;
    var phone = e2e.create(address, mockApi.TOKEN, {memory: memory});
    var device = watch(phone);
    var initial = null;
    device.command('start');
    return poll(device, function(value) { return value.accounts === 2; }, 'bootstrap').then(function() {
      device.command('chats ' + mockApi.FIRST);
      return poll(device, function(value) { return value.chats.length === 20; }, 'the first chat page');
    }).then(function(value) {
      initial = value;
      phone.interest({account: mockApi.FIRST, view: protocol.view.chats});
      return new Promise(function(resolve) { setTimeout(resolve, 2500); });
    }).then(function() {
      var quiet = phone.batches().length;
      return new Promise(function(resolve) { setTimeout(resolve, 2500); }).then(function() {
        assert.ok(phone.batches().length === quiet, 'an unchanged account sends nothing to the watch');
      });
    }).then(function() {
      mock.control({action: 'rename', chat: '43', title: 'Борис Новый'});
      mock.control({action: 'add', chat: '42', text: 'Свежее сообщение'});
      return poll(device, function(value) { return value.chats[0].id === '42' && value.chats.some(function(chat) { return chat.title === 'Борис Новый'; }); },
        'chat list changes', 20000);
    }).then(function(value) {
      assert.strictEqual(value.chats[0].preview, 'Свежее сообщение', 'the new last message moved its chat to the top');
      assert.deepStrictEqual(ids(value.chats).slice(1, 4), ids(initial.chats).filter(function(id) { return id !== '42'; }).slice(0, 3),
        'the other chats kept their order');
      assert.strictEqual(value.chats.length, initial.chats.length, 'no chat was lost or duplicated');
      device.command('history ' + mockApi.FIRST + ' ' + CHAT);
      phone.interest({account: mockApi.FIRST, view: protocol.view.history, chat: CHAT});
      return poll(device, function(state) { return state.history.length > 0; }, 'the newest history page');
    }).then(function(value) {
      assert.strictEqual(value.history[value.history.length - 1].id, '70');
      mock.control({action: 'add', chat: CHAT, id: 71, text: 'Только что'});
      mock.control({action: 'edit', chat: CHAT, id: '69', text: 'Исправленная подпись'});
      mock.control({action: 'delete', chat: CHAT, id: '68'});
      return poll(device, function(state) {
        var last = state.history[state.history.length - 1];
        var edited = state.history.filter(function(item) { return item.id === '69'; })[0];
        return last.id === '71' && edited && edited.text === 'Исправленная подпись' && !state.history.some(function(item) { return item.id === '68'; });
      }, 'history changes', 20000);
    }).then(function(value) {
      assert.ok(device.messages.some(function(item) { return item.message === '68' && item.removed; }), 'the reader would hear about the deletion');
      assert.ok(!value.truncated, 'following the end keeps the newest messages');
      assert.ok(device.acks.every(function(item) { return item.outcome === protocol.outcome.applied || item.outcome === protocol.outcome.skipped; }),
        'every batch was applied: ' + JSON.stringify(device.acks));
      device.command('older');
      return poll(device, function(state) { return state.history.some(function(item) { return item.id === '40'; }); }, 'an older page');
    }).then(function() {
      var olderRead = mock.log.filter(function(entry) { return entry.query && entry.query.before_message_id; });
      assert.ok(olderRead.length > 0, 'an older page is anchored on the oldest message the watch holds');
      mock.control({action: 'edit', chat: CHAT, id: '40', text: 'Старая правка'});
      return poll(device, function(state) {
        var old = state.history.filter(function(item) { return item.id === '40'; })[0];
        return old && old.text === 'Старая правка';
      }, 'an edit of an older message', 20000);
    }).then(function() {
      var idsRead = mock.log.filter(function(entry) { return entry.query && entry.query.ids; });
      assert.ok(idsRead.some(function(entry) { return entry.query.ids.split(',').indexOf('40') !== -1; }), 'an older edit is read by id');
      var reads = mock.log.filter(function(entry) { return /\/messages$/.test(entry.path) && entry.method === 'GET'; });
      assert.ok(reads.every(function(entry) { return !entry.query.cursor || entry.query.view_id; }));
      phone.interest({account: mockApi.FIRST, view: protocol.view.chats});
      return poll(device, function(state) { return state.chats[0].id === CHAT && state.chats[0].preview === 'Только что'; },
        'the chat list catches up with changes made while it was hidden', 20000);
    }).then(function() {
      phone.interest({account: mockApi.FIRST, view: protocol.view.history, chat: CHAT});
      return device.state();
    }).then(function(before) {
      phone.sync.reset();
      var restarted = e2e.create(address, mockApi.TOKEN, {memory: memory});
      device.attach(restarted);
      device.command('reconnect');
      return e2e.waitFor(function() { return device.renewed.length ? device.renewed : null; }, 5000, 'a new PKJS instance').then(function() {
        assert.strictEqual(device.renewed[0], restarted.link.instance() >>> 0);
        device.command('refresh');
        restarted.interest({account: mockApi.FIRST, view: protocol.view.history, chat: CHAT});
        mock.control({action: 'add', chat: CHAT, id: 72, text: 'После перезапуска'});
        return poll(device, function(state) { return state.history[state.history.length - 1].id === '72'; }, 'changes after a PKJS restart', 20000);
      }).then(function(after) {
        assert.deepStrictEqual(ids(after.history).filter(function(id) { return id !== '72'; }).slice(-5), ids(before.history).slice(-5),
          'the history the watch held survived the restart');
        restarted.sync.reset();
      });
    }).then(function() {
      device.close();
      return new Promise(function(resolve) { mock.close(resolve); });
    }, function(error) {
      device.close();
      return new Promise(function(resolve) { mock.close(resolve); }).then(function() { throw error; });
    });
  });
}

run().then(function() {
  process.stdout.write('PKJS to watch end-to-end sync path passed\n');
  process.exit(0);
}, function(error) {
  process.stderr.write((error && error.stack) || String(error));
  process.stderr.write('\n');
  process.exit(1);
});
