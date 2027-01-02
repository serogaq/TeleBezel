#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
platform="${1:-emery}"
port="${MOCK_PORT:-8787}"
sdk="${PEBBLE_SDK_VERSION:?PEBBLE_SDK_VERSION is required}"
pbw="$root/app/build/app.pbw"
out="$root/app/build/emulator/$platform/sync"
python=$(head -1 "$(command -v pebble)" | sed 's/^#!//')
test -f "$pbw" || { echo "Build the app first: make app-emulator-check builds it with TB_DIAG=1" >&2; exit 1; }
rm -rf "$out"
mkdir -p "$out"

PORT="$port" MOCK_LOG_REQUESTS=1 node "$root/app/tests/e2e/mock_api.js" >"$out/mock.log" 2>&1 &
mock=$!
logs=""
serial=""
cleanup() {
  kill "$mock" 2>/dev/null || true
  if test -n "$logs"; then kill "$logs" 2>/dev/null || true; fi
  if test -n "$serial"; then kill "$serial" 2>/dev/null || true; fi
}
trap cleanup EXIT

bash "$root/tests/emulator/lang_pack.sh" "$platform"

"$python" - "$platform" "$sdk" "$port" <<'PY'
import dbm.dumb, json, os, sys
platform, sdk, port = sys.argv[1:4]
base = os.path.expanduser("~/Library/Application Support/Pebble SDK") if sys.platform == "darwin" else os.path.expanduser("~/.pebble-sdk")
directory = os.path.join(base, sdk, platform, "localstorage")
os.makedirs(directory, exist_ok=True)
store = dbm.dumb.open(os.path.join(directory, "b91f715e-af74-4a90-9df4-fda0fbcd9762"), "c")
store["telebezel.settings.v1"] = json.dumps({"address": f"127.0.0.1:{port}", "ssl": False, "token": "tb_" + "e" * 43,
                                             "showArchive": True, "unreadMode": "chats"})
store.close()
PY

control() { "$python" "$root/tests/emulator/control.py" "$platform" "$@"; }
press() { control button "$@"; }
hold() { control hold "$1"; }
shot() { sleep "${2:-2}"; control screenshot "$out/$1.png"; echo "$out/$1.png"; }
mock() { curl -sf -X POST -H 'Content-Type: application/json' -d "$1" "http://127.0.0.1:$port/__mock/control" >/dev/null; }
install() { for attempt in 1 2 3 4 5 6; do pebble install --emulator "$platform" "$pbw" && return 0; sleep $((3 * attempt)); done; return 1; }
family='-1009007199254740993'

install
pebble logs --emulator "$platform" >"$out/diag.log" 2>&1 &
logs=$!
"$python" "$root/tests/emulator/serial.py" "$platform" "$out/serial.log" &
serial=$!
sleep 6
press select; shot 01-chats 5
press down 2
mock '{"action":"rename","chat":"43","title":"Борис Новый"}'
mock '{"action":"top","chat":"43"}'
shot 02-chats-reordered 6
mock "{\"action\":\"add\",\"chat\":\"$family\",\"text\":\"Свежее сообщение в семье\"}"
shot 03-chats-new-message 6
press up 3; press select; shot 04-history 5
mock "{\"action\":\"add\",\"chat\":\"$family\",\"id\":301,\"text\":\"Ещё одно новое сообщение\"}"
shot 05-history-follow 6
mock "{\"action\":\"edit\",\"chat\":\"$family\",\"id\":\"67\",\"text\":\"Голосовое заменено текстом\"}"
mock "{\"action\":\"delete\",\"chat\":\"$family\",\"id\":\"68\"}"
sleep 8; press up 4; shot 06-history-edit-delete 2
press down 4; press up 2; press select; shot 07-reader 4
mock "{\"action\":\"edit\",\"chat\":\"$family\",\"id\":\"70\",\"text\":\"Текст изменён другим клиентом\"}"
shot 08-reader-edited 6
hold select; shot 09-reader-menu 1
press back; press back; sleep 2
press up; press select; sleep 4
mock "{\"action\":\"photo\",\"chat\":\"$family\",\"id\":\"69\"}"
shot 10-reader-photo-changed 6
press select; sleep 5
mock "{\"action\":\"photo\",\"chat\":\"$family\",\"id\":\"69\"}"
shot 11-viewer-changed 6
press select; shot 11b-viewer-reloaded 5
press back; press back; sleep 2
press down 4; sleep 2
control bluetooth no; sleep 3
shot 12-offline 4
mock "{\"action\":\"add\",\"chat\":\"$family\",\"id\":302,\"text\":\"Пока часы были без связи\"}"
sleep 4
control bluetooth yes
shot 13-caught-up 15
mock "{\"action\":\"delete\",\"chat\":\"$family\",\"id\":\"302\"}"
shot 14-deleted-at-end 6
press back; shot 15-chats-after 4

kill "$logs" 2>/dev/null || true
wait "$logs" 2>/dev/null || true
logs=""
grep -q "/updates" "$out/mock.log" || { echo "PKJS never polled updates" >&2; exit 1; }
grep -q "messages" "$out/mock.log" || { echo "PKJS never read changed messages" >&2; exit 1; }
! cmp -s "$out/11-viewer-changed.png" "$out/11b-viewer-reloaded.png" || { echo "viewer did not reload changed photo" >&2; exit 1; }
echo "sync path screenshots in $out"
