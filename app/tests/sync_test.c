#include "chats.h"
#include "fake.h"
#include "history.h"
#include "session.h"
#include "sync.h"

#define ACCOUNT "00112233-4455-4677-8899-aabbccddeeff"
#define CHAT "-1009007199254740993"

typedef struct {
  int acks;
  uint16_t sequence;
  uint8_t outcome;
  uint16_t length;
  bool deferred;
  int records;
  uint8_t record_type;
  int invalidations;
  uint8_t reason;
  int messages;
  char message[24];
  bool removed;
  int redraws;
} Spy;

static Spy s_spy;

static bool spy_deferred(void *context, uint8_t view) { (void)context; (void)view; return s_spy.deferred; }
static void spy_record(void *context, uint8_t type, const uint8_t *data, uint16_t length) {
  (void)context; (void)data; (void)length;
  ++s_spy.records;
  s_spy.record_type = type;
}
static void spy_invalidate(void *context, const TbInvalidateRecord *record) {
  (void)context;
  ++s_spy.invalidations;
  s_spy.reason = record->reason;
}
static void spy_message(void *context, const char *id, bool removed) {
  (void)context;
  ++s_spy.messages;
  snprintf(s_spy.message, sizeof(s_spy.message), "%s", id);
  s_spy.removed = removed;
}
static void spy_applied(void *context, uint8_t view) { (void)context; (void)view; ++s_spy.redraws; }
static void spy_ack(void *context, uint16_t sequence, uint8_t outcome, uint16_t length) {
  (void)context;
  ++s_spy.acks;
  s_spy.sequence = sequence;
  s_spy.outcome = outcome;
  s_spy.length = length;
}

static void header(Buf *buf, uint32_t instance, uint8_t view, uint8_t list, const char *chat) {
  memset(buf, 0, sizeof(*buf));
  begin(buf, TB_RECORD_BATCH);
  put32(buf, instance); putstr8(buf, ACCOUNT); put8(buf, view); put8(buf, list); putstr8(buf, chat);
  end(buf);
}
static void chat_at(Buf *buf, uint16_t index) { begin(buf, TB_RECORD_CHAT_AT); put16(buf, index); end(buf); }
static void removal(Buf *buf, const char *id) { begin(buf, TB_RECORD_REMOVE); putstr8(buf, id); end(buf); }
static void invalidate(Buf *buf, uint8_t view, uint8_t reason) {
  begin(buf, TB_RECORD_INVALIDATE); put8(buf, view); put8(buf, reason); putstr8(buf, CHAT); putstr8(buf, "13"); put8(buf, 0); end(buf);
}

static void chat_ids(const TbChats *chats, const char *expected) {
  char joined[128] = "";
  for (uint16_t index = 0; index < chats->count; ++index) {
    if (index) { strcat(joined, ","); }
    strcat(joined, chats->items[index].id);
  }
  if (strcmp(joined, expected) != 0) {
    fprintf(stderr, "expected %s got %s\n", expected, joined);
    assert(0);
  }
}

int main(void) {
  Fake fake = {0};
  fake.next = TB_SEND_OK;
  fake.now = 1000;
  TbRequestLayer layer;
  tb_requests_init(&layer, fake_request_ports(&fake));
  TbSession session;
  tb_session_init(&session, &layer, (TbSessionPorts){fake_changed, &fake, NULL});
  session.loaded = true;
  session.instance = 7;
  TbChats chats;
  assert(tb_chats_init(&chats, &layer, fake_view_ports(&fake), (TbChatsConfig){5, 3, 40, 2048, 10000}));
  TbHistory history;
  assert(tb_history_init(&history, &layer, fake_view_ports(&fake), (TbHistoryConfig){4, 3, 64, 4096, 10000, {3000, 8000}}));
  TbSync sync;
  tb_sync_init(&sync, &session, &chats, &history, (TbSyncPorts){spy_deferred, spy_record, spy_invalidate, spy_message, spy_applied, spy_ack, NULL});

  tb_chats_open(&chats, ACCOUNT, TB_LIST_MAIN);
  Buf page = {0};
  chat_record(&page, "1", "One", "a");
  chat_record(&page, "2", "Two", "b");
  chat_record(&page, "3", "Three", "c");
  deliver(&layer, fake_last_sequence(&fake), TB_RESULT_OK, TB_FLAG_HAS_MORE, &page, 0, 1);
  chat_ids(&chats, "1,2,3");

  Buf batch;
  header(&batch, 7, TB_VIEW_CHATS, TB_LIST_MAIN, "");
  chat_at(&batch, 0);
  chat_record(&batch, "3", "Three", "moved up");
  chat_at(&batch, 1);
  chat_record(&batch, "9", "Nine", "new");
  summary_record(&batch, TB_CONNECTION_READY, 0, 5, 6);
  tb_sync_batch(&sync, 1, batch.data, batch.length);
  chat_ids(&chats, "3,9,1,2");
  assert(s_spy.acks == 1 && s_spy.sequence == 1 && s_spy.outcome == TB_OUTCOME_APPLIED && s_spy.length == 4 && s_spy.redraws == 1);
  assert(chats.unread_chats == 5 && strcmp(chats.items[0].preview, "moved up") == 0);
  assert(session.batch == 1);

  tb_sync_batch(&sync, 1, batch.data, batch.length);
  chat_ids(&chats, "3,9,1,2");
  assert(s_spy.acks == 2 && s_spy.sequence == 1 && s_spy.outcome == TB_OUTCOME_APPLIED && s_spy.redraws == 1);

  header(&batch, 7, TB_VIEW_CHATS, TB_LIST_MAIN, "");
  removal(&batch, "9");
  tb_sync_batch(&sync, 5, batch.data, batch.length);
  chat_ids(&chats, "3,1,2");
  assert(s_spy.sequence == 5 && s_spy.outcome == TB_OUTCOME_APPLIED);

  header(&batch, 99, TB_VIEW_CHATS, TB_LIST_MAIN, "");
  removal(&batch, "3");
  const int acks = s_spy.acks;
  tb_sync_batch(&sync, 6, batch.data, batch.length);
  assert(s_spy.acks == acks && chats.count == 3);
  assert(fake_last(&fake)->kind == TB_REQUEST_HELLO && fake_last(&fake)->instance == 7 && session.pending);
  const int hellos = fake.sends;
  tb_sync_batch(&sync, 7, batch.data, batch.length);
  assert(fake.sends == hellos);
  tb_session_ready(&session, session.pending, 7);

  header(&batch, 7, TB_VIEW_CHATS, TB_LIST_ARCHIVE, "");
  removal(&batch, "3");
  tb_sync_batch(&sync, 6, batch.data, batch.length);
  assert(s_spy.outcome == TB_OUTCOME_SKIPPED && chats.count == 3);

  s_spy.deferred = true;
  header(&batch, 7, TB_VIEW_CHATS, TB_LIST_MAIN, "");
  removal(&batch, "3");
  tb_sync_batch(&sync, 7, batch.data, batch.length);
  assert(s_spy.outcome == TB_OUTCOME_DEFERRED && chats.count == 3 && session.batch == 6);
  s_spy.deferred = false;
  tb_sync_batch(&sync, 8, batch.data, batch.length);
  assert(s_spy.outcome == TB_OUTCOME_APPLIED && chats.count == 2);

  header(&batch, 7, TB_VIEW_CHATS, TB_LIST_MAIN, "");
  chat_record(&batch, "20", "A", "");
  chat_record(&batch, "21", "B", "");
  chat_record(&batch, "22", "C", "");
  chat_record(&batch, "23", "D", "");
  const int sends = fake.sends;
  tb_sync_batch(&sync, 9, batch.data, batch.length);
  assert(s_spy.outcome == TB_OUTCOME_REJECTED && chats.count == 2 && fake.sends == sends + 1 && chats.load == TB_CHATS_REFRESH);
  Buf fresh = {0};
  chat_record(&fresh, "1", "One", "a");
  deliver(&layer, fake_last_sequence(&fake), TB_RESULT_OK, 0, &fresh, 0, 1);

  header(&batch, 7, TB_VIEW_CHATS, TB_LIST_MAIN, "");
  chat_at(&batch, 0);
  removal(&batch, "1");
  tb_sync_batch(&sync, 10, batch.data, batch.length);
  assert(s_spy.outcome == TB_OUTCOME_REJECTED);
  deliver(&layer, fake_last_sequence(&fake), TB_RESULT_OK, 0, &fresh, 0, 1);

  header(&batch, 7, TB_VIEW_CHATS, TB_LIST_MAIN, "");
  chat_record(&batch, "1", "Mutated", "should not commit");
  chat_at(&batch, 99);
  chat_record(&batch, "2", "Out of range", "");
  tb_sync_batch(&sync, 19, batch.data, batch.length);
  assert(s_spy.outcome == TB_OUTCOME_REJECTED && strcmp(chats.items[0].title, "One") == 0);
  deliver(&layer, fake_last_sequence(&fake), TB_RESULT_OK, 0, &fresh, 0, 1);

  tb_history_open(&history, ACCOUNT, CHAT, 1, false);
  Buf messages = {0};
  message_record(&messages, "13", "Thirteen");
  message_record(&messages, "12", "Twelve");
  deliver(&layer, fake_last_sequence(&fake), TB_RESULT_OK, TB_FLAG_HAS_MORE, &messages, 0, 1);
  history.follow = true;
  header(&batch, 7, TB_VIEW_HISTORY, 0, CHAT);
  message_record(&batch, "14", "Fourteen");
  message_record(&batch, "13", "Edited");
  removal(&batch, "12");
  tb_sync_batch(&sync, 11, batch.data, batch.length);
  assert(s_spy.outcome == TB_OUTCOME_APPLIED && history.count == 2 && strcmp(history.items[0].text, "Edited") == 0);
  assert(s_spy.messages == 3 && strcmp(s_spy.message, "12") == 0 && s_spy.removed);

  header(&batch, 7, TB_VIEW_HISTORY, 0, "42");
  message_record(&batch, "15", "Elsewhere");
  tb_sync_batch(&sync, 12, batch.data, batch.length);
  assert(s_spy.outcome == TB_OUTCOME_SKIPPED && history.count == 2);

  header(&batch, 7, TB_VIEW_MEDIA, 0, CHAT);
  invalidate(&batch, TB_VIEW_MEDIA, TB_INVALIDATE_CHANGED);
  tb_sync_batch(&sync, 13, batch.data, batch.length);
  assert(s_spy.outcome == TB_OUTCOME_APPLIED && s_spy.invalidations == 1 && s_spy.reason == TB_INVALIDATE_CHANGED);

  header(&batch, 7, TB_VIEW_HISTORY, 0, CHAT);
  invalidate(&batch, TB_VIEW_HISTORY, TB_INVALIDATE_RELOAD);
  tb_sync_batch(&sync, 14, batch.data, batch.length);
  assert(history.op == TB_HISTORY_FIRST || history.op == TB_HISTORY_REFRESH);
  header(&batch, 7, TB_VIEW_HISTORY, 0, CHAT);
  message_record(&batch, "16", "During a load");
  tb_sync_batch(&sync, 15, batch.data, batch.length);
  assert(s_spy.outcome == TB_OUTCOME_DEFERRED);

  header(&batch, 7, TB_VIEW_NONE, 0, "");
  begin(&batch, TB_RECORD_STATUS); put8(&batch, TB_CONNECTION_READY); put8(&batch, 0); put8(&batch, TB_STATUS_FLAG_STALE); put8(&batch, 0); end(&batch);
  tb_sync_batch(&sync, 16, batch.data, batch.length);
  assert(s_spy.outcome == TB_OUTCOME_APPLIED && s_spy.records == 1 && s_spy.record_type == TB_RECORD_STATUS);

  header(&batch, 7, TB_VIEW_NONE, 0, "");
  message_record(&batch, "17", "Wrong view");
  tb_sync_batch(&sync, 17, batch.data, batch.length);
  assert(s_spy.outcome == TB_OUTCOME_REJECTED);

  memset(&batch, 0, sizeof(batch));
  removal(&batch, "1");
  const int before = s_spy.acks;
  tb_sync_batch(&sync, 18, batch.data, batch.length);
  assert(s_spy.acks == before);

  tb_history_deinit(&history);
  tb_chats_deinit(&chats);
  return 0;
}
