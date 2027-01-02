#pragma once
#include <stdbool.h>
#include <stdint.h>
#include "view_ports.h"

#define TB_CONNECTING_LIMIT 14000
#define TB_UPDATING_LIMIT 20000

typedef enum { TB_CONNECTION_ERROR_NONE, TB_CONNECTION_ERROR_CANNOT_CONNECT, TB_CONNECTION_ERROR_LONG_UPDATE } TbConnectionError;

typedef struct {
  TbViewPorts ports;
  uint8_t state;
  bool known;
  bool proxy;
  bool active;
  bool stale;
  int32_t code;
  TbConnectionError error;
  uint32_t entered;
} TbConnection;

void tb_connection_init(TbConnection *connection, TbViewPorts ports);
void tb_connection_open(TbConnection *connection);
void tb_connection_status(TbConnection *connection, uint8_t state, bool proxy, bool stale, int32_t code);
void tb_connection_refresh(TbConnection *connection);
void tb_connection_set_active(TbConnection *connection, bool active);
void tb_connection_timer(TbConnection *connection);
void tb_connection_close(TbConnection *connection);
