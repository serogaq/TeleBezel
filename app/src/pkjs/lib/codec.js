'use strict';
var text = require('./text');

function Writer() { this.bytes = []; }
Writer.prototype.u8 = function(value) { this.bytes.push(value & 0xFF); return this; };
Writer.prototype.u16 = function(value) {
  var clamped = Math.max(0, Math.min(0xFFFF, Math.floor(value) || 0));
  this.bytes.push(clamped & 0xFF, (clamped >> 8) & 0xFF);
  return this;
};
Writer.prototype.u32 = function(value) {
  var clamped = Math.max(0, Math.min(0xFFFFFFFF, Math.floor(value) || 0));
  this.bytes.push(clamped & 0xFF, (clamped >>> 8) & 0xFF, (clamped >>> 16) & 0xFF, (clamped >>> 24) & 0xFF);
  return this;
};
Writer.prototype.raw8 = function(bytes) {
  var length = Math.min(bytes.length, 255);
  this.u8(length);
  for (var index = 0; index < length; ++index) { this.bytes.push(bytes[index]); }
  return this;
};
Writer.prototype.raw16 = function(bytes) {
  this.u16(bytes.length);
  for (var index = 0; index < bytes.length; ++index) { this.bytes.push(bytes[index]); }
  return this;
};
Writer.prototype.str8 = function(value, limit, options) {
  return this.raw8(text.encode(value, Math.min(limit || 255, 255), options).bytes);
};
Writer.prototype.ascii8 = function(value) {
  var bytes = [];
  var source = typeof value === 'string' ? value : '';
  for (var index = 0; index < source.length && index < 255; ++index) { bytes.push(source.charCodeAt(index) & 0x7F); }
  return this.raw8(bytes);
};

function record(type, body) {
  var writer = new Writer();
  writer.u8(type).u16(body.length);
  writer.bytes = writer.bytes.concat(body);
  return writer.bytes;
}

function create(protocol) {
  var types = protocol.record;
  return {
    account: function(value) {
      var body = new Writer()
        .ascii8(value.id).str8(value.name, 48, {singleLine: true}).u8(value.state).u8(value.flags);
      return record(types.account, body.bytes);
    },
    prefs: function(value) {
      var body = new Writer().ascii8(value.defaultAccount).u8(value.chatList).str8(value.host, 64, {singleLine: true})
        .u8(value.showArchive ? 1 : 0).u8(value.unreadMode).u8(value.photoMode || 0);
      return record(types.prefs, body.bytes);
    },
    summary: function(value) {
      var body = new Writer().u8(value.connection).u8(value.proxy ? 1 : 0).u32(value.unreadChats).u32(value.unreadMessages);
      return record(types.summary, body.bytes);
    },
    status: function(value) {
      return record(types.status, new Writer().u8(value.connection).u8(value.proxy ? 1 : 0).u8(value.flags || 0).u8(value.code || 0).bytes);
    },
    batch: function(value) {
      return record(types.batch, new Writer().u32(value.instance).ascii8(value.account || '').u8(value.view).u8(value.list || 0)
        .ascii8(value.chat || '').bytes);
    },
    chatAt: function(index) { return record(types.chat_at, new Writer().u16(index).bytes); },
    remove: function(id) { return record(types.remove, new Writer().ascii8(id).bytes); },
    invalidate: function(value) {
      return record(types.invalidate, new Writer().u8(value.view).u8(value.reason || 0).ascii8(value.chat || '').ascii8(value.message || '')
        .u8(value.index || 0).bytes);
    },
    chat: function(value, textLimit) {
      var body = new Writer()
        .ascii8(value.id).str8(value.title, 64, {singleLine: true}).u8(value.type).u8(value.flags).u16(value.unread)
        .u32(value.lastDate).u8(value.previewKind).u8(value.previewAction).u16(value.previewDuration)
        .str8(value.previewSender, 32, {singleLine: true}).str8(value.previewExtra, 48, {singleLine: true});
      body.raw16(text.encode(value.previewText, textLimit, {singleLine: true}).bytes);
      body.u8(value.send || 0);
      return record(types.chat, body.bytes);
    },
    message: function(value, textLimit) {
      var encoded = text.encode(value.text, textLimit);
      var flags = value.flags | (encoded.truncated ? protocol.message_flag.truncated : 0);
      var body = new Writer()
        .ascii8(value.id).u32(value.date).u8(flags).u8(value.kind).u8(value.action).u16(value.duration)
        .str8(value.sender, 32, {singleLine: true}).str8(value.extra, 48, {singleLine: true});
      body.raw16(encoded.bytes);
      body.ascii8(value.replyId || '').str8(value.replySender, 32, {singleLine: true}).str8(value.replyText, 64, {singleLine: true});
      body.str8(value.forwardFrom, 48, {singleLine: true});
      body.u8(value.media || 0).u32(value.album || 0).u8(value.mediaCount || 0).str8(value.signature, 32, {singleLine: true});
      return record(types.message, body.bytes);
    },
    templates: function(value) {
      return record(types.templates, new Writer().u32(value.revision).u8(value.count).u8(value.flags).bytes);
    },
    template: function(value, previewLimit) {
      var body = new Writer().u8(value.index).u16(value.length).str8(value.preview, Math.min(previewLimit || 48, 96), {singleLine: true});
      return record(types.template, body.bytes);
    },
    draft: function(value) {
      return record(types.draft, new Writer().u32(value.id).u16(value.bytes).u16(value.units).u8(value.flags).bytes);
    },
    sendState: function(value, restored) {
      var body = new Writer().u32(value.draftId).u8(value.state).u8(value.code).u16(value.retryAfter).u8(value.flags)
        .ascii8(value.account).ascii8(value.chat).ascii8(value.message || '').str8(value.title, 32, {singleLine: true})
        .str8(value.preview, 40, {singleLine: true});
      return record(restored ? types.pending_send : types.send_state, body.bytes);
    },
    text: function(bytes) { return record(types.text, new Writer().raw16(bytes).bytes); },
    mediaInfo: function(value) {
      var body = new Writer().u8(value.state).u8(value.index).u8(value.count).u8(value.flags || 0).u32(value.tag || 0).u32(value.total || 0)
        .u16(value.retryAfter || 0).ascii8(value.item || '');
      return record(types.media_info, body.bytes);
    },
    mediaData: function(offset, bytes) {
      var body = new Writer().u32(offset);
      for (var index = 0; index < bytes.length; ++index) { body.bytes.push(bytes[index]); }
      return record(types.media_data, body.bytes);
    },
    pack: function(records, budget) {
      var chunks = [];
      var current = [];
      records.forEach(function(item) {
        if (current.length > 0 && current.length + item.length > budget) {
          chunks.push(current);
          current = [];
        }
        current = current.concat(item);
      });
      if (current.length > 0 || chunks.length === 0) { chunks.push(current); }
      return chunks;
    }
  };
}

module.exports = {create: create, Writer: Writer};
