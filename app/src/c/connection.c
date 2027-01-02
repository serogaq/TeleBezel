#include "connection.h"
#include <string.h>
#include "generated/protocol.h"

static void changed(TbConnection *connection) { connection->ports.changed(connection->ports.context); }

static uint32_t limit_of(uint8_t state) { return state == TB_CONNECTION_UPDATING ? TB_UPDATING_LIMIT : TB_CONNECTING_LIMIT; }

static void arm(TbConnection *connection) {
  connection->ports.cancel(connection->ports.context);
  if (!connection->known || !connection->active || connection->state == TB_CONNECTION_READY || connection->error != TB_CONNECTION_ERROR_NONE) { return; }
  const uint32_t elapsed = connection->ports.now(connection->ports.context) - connection->entered;
  const uint32_t limit = limit_of(connection->state);
  connection->ports.schedule(connection->ports.context, elapsed >= limit ? 1 : limit - elapsed);
}

void tb_connection_init(TbConnection *connection, TbViewPorts ports) {
  memset(connection, 0, sizeof(*connection));
  connection->ports = ports;
  connection->state = TB_CONNECTION_CONNECTING;
}

void tb_connection_open(TbConnection *connection) {
  const bool active = connection->active;
  tb_connection_close(connection);
  connection->active = active;
}

void tb_connection_status(TbConnection *connection, uint8_t state, bool proxy, bool stale, int32_t code) {
  if (state > TB_CONNECTION_READY) { state = TB_CONNECTION_CONNECTING; }
  connection->proxy = proxy;
  connection->stale = stale;
  connection->code = code;
  if (!connection->known || state != connection->state) {
    connection->state = state;
    connection->known = true;
    connection->error = TB_CONNECTION_ERROR_NONE;
    connection->entered = connection->ports.now(connection->ports.context);
  }
  arm(connection);
  changed(connection);
}

void tb_connection_refresh(TbConnection *connection) {
  connection->error = TB_CONNECTION_ERROR_NONE;
  connection->entered = connection->ports.now(connection->ports.context);
  arm(connection);
  changed(connection);
}

void tb_connection_set_active(TbConnection *connection, bool active) {
  connection->active = active;
  if (!active) {
    connection->ports.cancel(connection->ports.context);
    return;
  }
  arm(connection);
}

void tb_connection_timer(TbConnection *connection) {
  if (!connection->known || connection->state == TB_CONNECTION_READY || connection->error != TB_CONNECTION_ERROR_NONE) { return; }
  if (connection->ports.now(connection->ports.context) - connection->entered < limit_of(connection->state)) {
    arm(connection);
    return;
  }
  connection->error = connection->state == TB_CONNECTION_UPDATING ? TB_CONNECTION_ERROR_LONG_UPDATE : TB_CONNECTION_ERROR_CANNOT_CONNECT;
  changed(connection);
}

void tb_connection_close(TbConnection *connection) {
  connection->ports.cancel(connection->ports.context);
  connection->state = TB_CONNECTION_CONNECTING;
  connection->known = false;
  connection->proxy = false;
  connection->active = false;
  connection->stale = false;
  connection->code = 0;
  connection->error = TB_CONNECTION_ERROR_NONE;
}
