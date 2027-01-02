#include "connection.h"
#include "fake.h"

int main(void) {
  Fake fake = {0};
  fake.now = 1000;
  TbConnection connection;
  tb_connection_init(&connection, fake_view_ports(&fake));
  tb_connection_open(&connection);
  tb_connection_set_active(&connection, true);
  assert(!fake.view_timer && !connection.known);

  tb_connection_status(&connection, TB_CONNECTION_CONNECTING, false, false, TB_RESULT_OK);
  assert(connection.known && fake.view_timer && fake.view_delay == TB_CONNECTING_LIMIT && fake.changed == 1);
  fake.now += 5000;
  tb_connection_status(&connection, TB_CONNECTION_CONNECTING, true, false, TB_RESULT_OK);
  assert(connection.proxy && fake.view_delay == TB_CONNECTING_LIMIT - 5000);
  fake.now += TB_CONNECTING_LIMIT;
  tb_connection_timer(&connection);
  assert(connection.error == TB_CONNECTION_ERROR_CANNOT_CONNECT);

  tb_connection_status(&connection, TB_CONNECTION_UPDATING, true, false, TB_RESULT_OK);
  assert(connection.error == TB_CONNECTION_ERROR_NONE && fake.view_delay == TB_UPDATING_LIMIT);
  fake.now += 1000;
  tb_connection_timer(&connection);
  assert(connection.error == TB_CONNECTION_ERROR_NONE && fake.view_timer);
  fake.now += TB_UPDATING_LIMIT;
  tb_connection_timer(&connection);
  assert(connection.error == TB_CONNECTION_ERROR_LONG_UPDATE);
  tb_connection_refresh(&connection);
  assert(connection.error == TB_CONNECTION_ERROR_NONE && fake.view_timer && fake.view_delay == TB_UPDATING_LIMIT);

  tb_connection_status(&connection, TB_CONNECTION_READY, false, false, TB_RESULT_OK);
  assert(!fake.view_timer && connection.error == TB_CONNECTION_ERROR_NONE);
  fake.now += 60000;
  tb_connection_timer(&connection);
  assert(connection.error == TB_CONNECTION_ERROR_NONE);

  tb_connection_status(&connection, TB_CONNECTION_READY, false, true, TB_RESULT_BACKEND_UNAVAILABLE);
  assert(connection.stale && connection.code == TB_RESULT_BACKEND_UNAVAILABLE && connection.state == TB_CONNECTION_READY);
  tb_connection_status(&connection, 9, false, false, TB_RESULT_OK);
  assert(connection.state == TB_CONNECTION_CONNECTING && !connection.stale);

  tb_connection_set_active(&connection, false);
  assert(!fake.view_timer);
  tb_connection_set_active(&connection, true);
  assert(fake.view_timer);
  tb_connection_close(&connection);
  assert(!connection.known && !fake.view_timer);
  return 0;
}
