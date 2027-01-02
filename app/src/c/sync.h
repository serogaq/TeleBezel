#pragma once
#include <stdbool.h>
#include <stdint.h>
#include "chats.h"
#include "codec.h"
#include "history.h"
#include "session.h"

typedef struct {
  bool (*deferred)(void *context, uint8_t view);
  void (*record)(void *context, uint8_t type, const uint8_t *data, uint16_t length);
  void (*invalidate)(void *context, const TbInvalidateRecord *record);
  void (*message)(void *context, const char *id, bool removed);
  void (*applied)(void *context, uint8_t view);
  void (*ack)(void *context, uint16_t sequence, uint8_t outcome, uint16_t length);
  void *context;
} TbSyncPorts;

typedef struct {
  TbSession *session;
  TbChats *chats;
  TbHistory *history;
  TbSyncPorts ports;
  TbSpan account;
} TbSync;

void tb_sync_init(TbSync *sync, TbSession *session, TbChats *chats, TbHistory *history, TbSyncPorts ports);
void tb_sync_batch(TbSync *sync, uint16_t sequence, const uint8_t *payload, uint16_t length);
