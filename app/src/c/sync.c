#include "sync.h"
#include <string.h>
#include "generated/protocol.h"
#include "text.h"

void tb_sync_init(TbSync *sync, TbSession *session, TbChats *chats, TbHistory *history, TbSyncPorts ports) {
  sync->session = session;
  sync->chats = chats;
  sync->history = history;
  sync->ports = ports;
}

static bool same(TbSpan span, const char *value) { return span.length == strlen(value) && memcmp(span.data, value, span.length) == 0; }

static bool present(const TbSync *sync, const TbBatchRecord *header) {
  switch (header->view) {
    case TB_VIEW_NONE: return true;
    case TB_VIEW_ACCOUNTS: return sync->session->loaded;
    case TB_VIEW_CHATS: return sync->chats->loaded && same(header->account, sync->chats->account) && header->list == sync->chats->list;
    case TB_VIEW_HISTORY:
    case TB_VIEW_MEDIA:
      return sync->history->loaded && same(header->account, sync->history->account) && same(header->chat, sync->history->chat);
    default: return false;
  }
}

typedef union {
  TbChatRecord chat;
  TbMessageRecord message;
  TbSummaryRecord summary;
  TbInvalidateRecord invalidate;
  TbSpan id;
  uint16_t index;
} TbSyncRecord;

static __attribute__((noinline)) int step(TbSync *sync, uint8_t view, uint8_t type, TbCursor *body, bool commit, int *position, int *count) {
  TbSyncRecord record;
  char id[TB_ACCOUNT_ID_SIZE];
  switch (type) {
    case TB_RECORD_CHAT_AT:
      if (view != TB_VIEW_CHATS || !tb_codec_chat_at(body, &record.index)) { return 0; }
      if (!commit && record.index > *count) { return 0; }
      *position = record.index;
      return 2;
    case TB_RECORD_CHAT:
      if (view != TB_VIEW_CHATS || !tb_codec_chat(body, &record.chat) || !tb_copy_id(id, TB_TELEGRAM_ID_SIZE, record.chat.id, true)) { return 0; }
      if (commit) { return tb_chats_upsert(sync->chats, &record.chat, *position) ? 1 : 3; }
      if (tb_chats_find(sync->chats, id) < 0 && ++*count > sync->chats->config.capacity) { return 0; }
      return 1;
    case TB_RECORD_SUMMARY:
      if (view != TB_VIEW_CHATS || !tb_codec_summary(body, &record.summary)) { return 0; }
      if (commit) { tb_chats_summary(sync->chats, &record.summary); }
      return 1;
    case TB_RECORD_MESSAGE:
      if (view != TB_VIEW_HISTORY || !tb_codec_message(body, &record.message) || !tb_copy_id(id, TB_TELEGRAM_ID_SIZE, record.message.id, false)) { return 0; }
      if (commit) {
        if (!tb_history_upsert(sync->history, &record.message)) { return 3; }
        sync->ports.message(sync->ports.context, id, false);
      }
      return 1;
    case TB_RECORD_REMOVE:
      if ((view != TB_VIEW_CHATS && view != TB_VIEW_HISTORY && view != TB_VIEW_ACCOUNTS) || !tb_codec_remove(body, &record.id)) { return 0; }
      tb_copy_span(id, sizeof(id), record.id);
      if (!commit) {
        if (view == TB_VIEW_CHATS && tb_chats_find(sync->chats, id) >= 0 && *count > 0) { --*count; }
        return 1;
      }
      if (view == TB_VIEW_CHATS) { tb_chats_remove(sync->chats, id); }
      else if (view == TB_VIEW_HISTORY) {
        tb_history_remove(sync->history, id);
        sync->ports.message(sync->ports.context, id, true);
      } else { tb_session_remove(sync->session, id); }
      return 1;
    case TB_RECORD_INVALIDATE:
      if (!tb_codec_invalidate(body, &record.invalidate)) { return 0; }
      if (!commit) { return 1; }
      if (record.invalidate.reason != TB_INVALIDATE_RELOAD) { sync->ports.invalidate(sync->ports.context, &record.invalidate); }
      else if (view == TB_VIEW_CHATS) { tb_chats_refresh(sync->chats); }
      else if (view == TB_VIEW_HISTORY) { tb_history_refresh(sync->history); }
      return 1;
    default:
      if (view != TB_VIEW_NONE && view != TB_VIEW_ACCOUNTS) { return 0; }
      return 4;
  }
}

static bool walk(TbSync *sync, uint8_t view, const uint8_t *payload, uint16_t length, uint16_t start, bool commit) {
  TbCursor cursor;
  tb_cursor_init(&cursor, payload, length);
  cursor.offset = start;
  int position = -1;
  int count = sync->chats->count;
  bool ok = true;
  while (cursor.offset < cursor.length) {
    uint8_t type = 0;
    TbCursor body;
    if (!tb_codec_next(&cursor, &type, &body)) { return false; }
    if (position >= 0 && type != TB_RECORD_CHAT) { return false; }
    const int result = step(sync, view, type, &body, commit, &position, &count);
    if (result == 0) { return false; }
    if (result == 2) { continue; }
    if (result == 3) { ok = false; }
    if (result == 4 && commit) { sync->ports.record(sync->ports.context, type, body.data, body.length); }
    position = -1;
  }
  return ok && position < 0;
}

static uint16_t length_of(const TbSync *sync, uint8_t view) {
  if (view == TB_VIEW_CHATS) { return sync->chats->count; }
  if (view == TB_VIEW_HISTORY) { return sync->history->count; }
  if (view == TB_VIEW_ACCOUNTS) { return sync->session->count; }
  return 0;
}

void tb_sync_batch(TbSync *sync, uint16_t sequence, const uint8_t *payload, uint16_t length) {
  TbCursor cursor;
  tb_cursor_init(&cursor, payload, length);
  uint8_t type = 0;
  TbCursor body;
  TbBatchRecord header;
  if (!tb_codec_next(&cursor, &type, &body) || type != TB_RECORD_BATCH || !tb_codec_batch(&body, &header)) { return; }
  TbSession *session = sync->session;
  if (header.instance != session->instance) {
    tb_session_reconnect(session);
    return;
  }
  if (sequence == session->batch) {
    sync->ports.ack(sync->ports.context, sequence, session->outcome, length_of(sync, header.view));
    return;
  }
  sync->account = header.account;
  uint8_t outcome = TB_OUTCOME_APPLIED;
  if (!present(sync, &header)) {
    outcome = TB_OUTCOME_SKIPPED;
  } else if ((header.view == TB_VIEW_CHATS && sync->chats->load != TB_CHATS_IDLE) || (header.view == TB_VIEW_HISTORY && sync->history->op != TB_HISTORY_NONE) ||
             sync->ports.deferred(sync->ports.context, header.view)) {
    sync->ports.ack(sync->ports.context, sequence, TB_OUTCOME_DEFERRED, length_of(sync, header.view));
    return;
  } else if (!walk(sync, header.view, payload, length, cursor.offset, false) || !walk(sync, header.view, payload, length, cursor.offset, true)) {
    outcome = TB_OUTCOME_REJECTED;
    if (header.view == TB_VIEW_CHATS) { tb_chats_refresh(sync->chats); }
    if (header.view == TB_VIEW_HISTORY) { tb_history_refresh(sync->history); }
  }
  session->batch = sequence;
  session->outcome = outcome;
  if (outcome != TB_OUTCOME_SKIPPED) { sync->ports.applied(sync->ports.context, header.view); }
  sync->ports.ack(sync->ports.context, sequence, outcome, length_of(sync, header.view));
}
