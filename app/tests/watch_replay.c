#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "chats.h"
#include "errors.h"
#include "generated/protocol.h"
#include "history.h"
#include "session.h"
#include "sync.h"

static uint32_t s_now = 1000;
static TbRequestLayer s_layer;
static TbSession s_session;
static TbChats s_chats;
static TbHistory s_history;
static TbSync s_sync;

static void print_args(uint32_t sequence, const TbRequestArgs *args) {
  printf("{\"request\":%u,\"kind\":%u,\"account\":\"%s\",\"chat\":\"%s\",\"message\":\"%s\",\"page_op\":%u,\"list\":%u,\"page_limit\":%u,"
         "\"text_limit\":%u,\"instance\":%u,\"batch\":%u}\n",
         (unsigned)sequence, args->kind, args->account, args->chat, args->message, args->page_op, args->list, args->page_limit, args->text_limit,
         (unsigned)args->instance, args->batch);
  fflush(stdout);
}

static TbSendResult send_port(void *context, uint32_t sequence, const TbRequestArgs *args) {
  (void)context;
  print_args(sequence, args);
  return TB_SEND_OK;
}
static bool schedule(void *context, uint32_t delay) { (void)context; (void)delay; return true; }
static void cancel(void *context) { (void)context; }
static uint32_t now(void *context) { (void)context; return s_now; }
static void changed(void *context) {
  (void)context;
  if (s_session.renewed) {
    s_session.renewed = false;
    printf("{\"renewed\":%u}\n", (unsigned)s_session.instance);
    fflush(stdout);
  }
}
static bool deferred(void *context, uint8_t view) { (void)context; (void)view; return false; }
static void record(void *context, uint8_t type, const uint8_t *data, uint16_t length) {
  (void)context;
  printf("{\"record\":%u,\"bytes\":\"", type);
  for (uint16_t index = 0; index < length; ++index) { printf("%02x", data[index]); }
  printf("\"}\n");
  fflush(stdout);
}
static void invalidate(void *context, const TbInvalidateRecord *value) {
  (void)context;
  printf("{\"invalidate\":%u,\"reason\":%u,\"index\":%u}\n", value->view, value->reason, value->index);
  fflush(stdout);
}
static void message(void *context, const char *id, bool removed) {
  (void)context;
  printf("{\"message\":\"%s\",\"removed\":%s}\n", id, removed ? "true" : "false");
  fflush(stdout);
}
static void applied(void *context, uint8_t view) { (void)context; (void)view; }
static void ack(void *context, uint16_t sequence, uint8_t outcome, uint16_t length) {
  (void)context;
  printf("{\"ack\":%u,\"outcome\":%u,\"length\":%u,\"instance\":%u}\n", sequence, outcome, length, (unsigned)s_session.instance);
  fflush(stdout);
}

static size_t unhex(const char *text, uint8_t *out, size_t capacity) {
  size_t length = 0;
  while (text[0] && text[1] && length < capacity) {
    unsigned value = 0;
    if (sscanf(text, "%2x", &value) != 1) { break; }
    out[length++] = (uint8_t)value;
    text += 2;
  }
  return length;
}

static void escape(const char *value) {
  for (const char *cursor = value ? value : ""; *cursor; ++cursor) {
    if (*cursor == '"' || *cursor == '\\') { putchar('\\'); }
    if ((unsigned char)*cursor < 0x20) { printf("\\u%04x", *cursor); continue; }
    putchar(*cursor);
  }
}

static void state(void) {
  printf("{\"state\":{\"batch\":%u,\"instance\":%u,\"chats\":[", s_session.batch, (unsigned)s_session.instance);
  for (uint16_t index = 0; index < s_chats.count; ++index) {
    printf("%s{\"id\":\"%s\",\"title\":\"", index ? "," : "", s_chats.items[index].id);
    escape(s_chats.items[index].title);
    printf("\",\"preview\":\"");
    escape(s_chats.items[index].preview);
    printf("\",\"unread\":%u}", s_chats.items[index].unread);
  }
  printf("],\"unread\":%u,\"history\":[", (unsigned)s_chats.unread_chats);
  for (uint16_t index = 0; index < s_history.count; ++index) {
    printf("%s{\"id\":\"%s\",\"text\":\"", index ? "," : "", s_history.items[index].id);
    escape(s_history.items[index].text);
    printf("\"}");
  }
  printf("],\"truncated\":%s,\"accounts\":%u}}\n", s_history.truncated ? "true" : "false", s_session.count);
  fflush(stdout);
}

int main(void) {
  tb_requests_init(&s_layer, (TbRequestPorts){send_port, schedule, cancel, now, NULL});
  tb_session_init(&s_session, &s_layer, (TbSessionPorts){changed, NULL, record});
  const TbViewPorts ports = {changed, schedule, cancel, now, NULL};
  if (!tb_chats_init(&s_chats, &s_layer, ports, (TbChatsConfig){80, 20, 100, 8192, 25000}) ||
      !tb_history_init(&s_history, &s_layer, ports, (TbHistoryConfig){60, 20, 360, 12288, 25000, {3000, 8000}})) {
    return 1;
  }
  tb_sync_init(&s_sync, &s_session, &s_chats, &s_history, (TbSyncPorts){deferred, record, invalidate, message, applied, ack, NULL});
  static char line[40000];
  static uint8_t bytes[20000];
  while (fgets(line, sizeof(line), stdin)) {
    char command[32] = "";
    sscanf(line, "%31s", command);
    if (strcmp(command, "start") == 0) {
      tb_session_start(&s_session, true);
    } else if (strcmp(command, "reconnect") == 0) {
      tb_session_reconnect(&s_session);
    } else if (strcmp(command, "ready") == 0) {
      unsigned sequence = 0;
      unsigned instance = 0;
      sscanf(line + 5, "%u %u", &sequence, &instance);
      if (sequence > 0) { tb_session_ready(&s_session, sequence, instance); }
      else { tb_session_reconnect(&s_session); }
    } else if (strcmp(command, "data") == 0) {
      unsigned sequence = 0;
      int result = 0;
      unsigned flags = 0;
      unsigned index = 0;
      unsigned total = 0;
      char hex[30000] = "";
      const int fields = sscanf(line + 4, "%u %d %u %u %u %29999s", &sequence, &result, &flags, &index, &total, hex);
      TbResponse response;
      memset(&response, 0, sizeof(response));
      response.result = result;
      response.flags = flags;
      response.index = (uint16_t)index;
      response.total = (uint16_t)total;
      if (fields == 6) {
        response.length = (uint16_t)unhex(hex, bytes, sizeof(bytes));
        response.payload = bytes;
      }
      tb_requests_chunk(&s_layer, sequence, &response);
    } else if (strcmp(command, "batch") == 0) {
      unsigned sequence = 0;
      char hex[30000] = "";
      sscanf(line + 5, "%u %29999s", &sequence, hex);
      const uint16_t length = (uint16_t)unhex(hex, bytes, sizeof(bytes));
      tb_sync_batch(&s_sync, (uint16_t)sequence, bytes, length);
    } else if (strcmp(command, "chats") == 0) {
      char account[64] = "";
      sscanf(line + 5, "%63s", account);
      tb_chats_open(&s_chats, account, TB_LIST_MAIN);
    } else if (strcmp(command, "history") == 0) {
      char account[64] = "";
      char chat[32] = "";
      sscanf(line + 7, "%63s %31s", account, chat);
      tb_history_open(&s_history, account, chat, TB_CHAT_TYPE_BASIC_GROUP, false);
      s_history.follow = true;
    } else if (strcmp(command, "older") == 0) {
      tb_history_load_older(&s_history);
    } else if (strcmp(command, "refresh") == 0) {
      tb_chats_refresh(&s_chats);
      tb_history_refresh(&s_history);
    } else if (strcmp(command, "state") == 0) {
      state();
    }
  }
  tb_history_deinit(&s_history);
  tb_chats_deinit(&s_chats);
  return 0;
}
