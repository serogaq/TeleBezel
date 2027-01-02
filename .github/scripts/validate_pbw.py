#!/usr/bin/env python3
import json
import os
import struct
import sys
import uuid
import zipfile
from pathlib import Path

EXPECTED_UUID = "b91f715e-af74-4a90-9df4-fda0fbcd9762"
EXPECTED_PLATFORMS = {"emery", "gabbro"}
EXPECTED_PERMISSIONS = {"Internet", "LocalNetwork"}
EXPECTED_KEYS = [
    "REQUEST_KIND", "REQUEST_SEQ", "RESPONSE_KIND", "RESULT_CODE", "INBOX_SIZE", "PAYLOAD", "ENTITY_ID",
    "CHUNK_INDEX", "CHUNK_TOTAL", "CONFIG_ADDRESS", "CONFIG_SSL", "CONFIG_TOKEN", "ACCOUNT_ID", "MESSAGE_ID",
    "PAGE_OP", "LIST", "PAGE_LIMIT", "TEXT_LIMIT", "PAGE_FLAGS", "RETRY_AFTER", "CONFIG_DEFAULT_ACCOUNT",
    "DRAFT_ID", "TEMPLATE_INDEX", "TEMPLATES_REV", "ATTEMPT", "MEDIA_INDEX", "MEDIA_SPEC", "MEDIA_OFFSET", "MEDIA_TAG",
    "INSTANCE", "BATCH_SEQ", "OUTCOME", "VIEW", "VIEW_LENGTH", "SYNC_FLAGS",
]
# Pebble SDK 4.44 widens PebbleProcessInfo.virtual_size to 24 bits (struct_version >= 0x10.01),
# lifting the old 64 KiB uint16 cap. Keep the 58 KiB static budget and per-stage caps for gabbro
# heap headroom; long-lived state still belongs on the heap.
STATIC_BUDGET = 58 * 1024
DIAG_BUDGET = 60 * 1024
# Each stage records what it may use, so growth is a visible decision rather than drift.
STAGE_BUDGET = json.loads(Path("tests/size-budget.json").read_text())
STRUCT_VERSION_OFFSET = 8
VIRTUAL_SIZE_OFFSET = 128
VIRTUAL_SIZE_HIGH_OFFSET = 131
WIDE_STRUCT_VERSION = (0x10, 0x01)
NAME_OFFSET = 24
UUID_OFFSET = 104

# Pebble SDK's STM32 CRC implementation is Apache-2.0 (Google LLC, 2024).
# The bundle manifest uses this CRC, not ZIP's CRC-32.
def stm32_crc(data):
    polynomial = 0x04C11DB7
    table = []
    for value in range(256):
        register = value << 24
        for _ in range(8):
            register = ((register << 1) ^ polynomial) if register & 0x80000000 else register << 1
        table.append(register & 0xFFFFFFFF)
    crc = 0xFFFFFFFF
    for offset in range(0, len(data), 4):
        word = data[offset:offset + 4]
        if len(word) < 4:
            word = word[::-1] + bytes(4 - len(word))
        for byte in reversed(word):
            crc = ((crc << 8) ^ table[(crc >> 24) ^ byte]) & 0xFFFFFFFF
    return crc

def require(condition, message):
    if not condition:
        raise ValueError(message)

pbw = Path(sys.argv[1])
with zipfile.ZipFile(pbw) as archive:
    require(archive.testzip() is None, "ZIP member integrity failure")
    names = set(archive.namelist())
    info = json.loads(archive.read("appinfo.json"))
    require(info["uuid"] == EXPECTED_UUID, "wrong application UUID")
    require(set(info["targetPlatforms"]) == EXPECTED_PLATFORMS, "wrong platforms")
    raw_permissions = info.get("usesPermissions") or []
    permissions = set()
    if isinstance(raw_permissions, list):
        for entry in raw_permissions:
            if isinstance(entry, str):
                permissions.add(entry)
            elif isinstance(entry, dict):
                name = entry.get("name") or entry.get("permission")
                if isinstance(name, str):
                    permissions.add(name)
    elif isinstance(raw_permissions, dict):
        permissions.update(key for key, value in raw_permissions.items() if isinstance(key, str) and value)
    require(EXPECTED_PERMISSIONS.issubset(permissions),
            f"appinfo.json usesPermissions must include {sorted(EXPECTED_PERMISSIONS)}, found {sorted(permissions)}")
    require(dict(info["messageKeys"]) == {key: 10000 + index for index, key in enumerate(EXPECTED_KEYS)},
            "AppMessage key numbers changed; append new keys at the end")
    expected_version = json.loads(Path("app/package.json").read_text())["version"]
    require(info["versionLabel"] == expected_version, "PBW version drift")
    require("pebble-js-app.js" in names, "missing PKJS")
    js = archive.read("pebble-js-app.js")
    require(len(js) > 0, "empty PKJS")
    for locale in ("en", "ru"):
        values = json.loads(Path(f"app/localization/{locale}/companion.json").read_text())
        require(all(str(value).encode("utf-8") in js for value in values.values()),
                f"missing {locale} PKJS localization")
    for platform in EXPECTED_PLATFORMS:
        manifest_name = f"{platform}/manifest.json"
        require(manifest_name in names, f"missing {platform} manifest")
        manifest = json.loads(archive.read(manifest_name))
        require(manifest.get("manifestVersion") == 2 and manifest.get("type") == "application",
                f"invalid {platform} manifest")
        for field, filename in (("application", "pebble-app.bin"), ("resources", "app_resources.pbpack")):
            path = f"{platform}/{filename}"
            require(path in names and manifest[field]["name"] == filename, f"missing {path}")
            payload = archive.read(path)
            require(len(payload) > 0 and manifest[field]["size"] == len(payload), f"size mismatch: {path}")
            require(manifest[field]["crc"] == stm32_crc(payload), f"STM32 CRC mismatch: {path}")
        binary = archive.read(f"{platform}/pebble-app.bin")
        require(len(binary) >= VIRTUAL_SIZE_OFFSET + 2, f"truncated {platform} application header")
        require(binary[:8] == b"PBLAPP\x00\x00", f"{platform} application header is missing (was .pbl_header dropped by LTO?)")
        struct_version = struct.unpack_from("<BB", binary, STRUCT_VERSION_OFFSET)
        require(binary[NAME_OFFSET:NAME_OFFSET + 32].rstrip(b"\x00") == info["shortName"].encode("utf-8"),
                f"wrong {platform} application name in header")
        require(binary[UUID_OFFSET:UUID_OFFSET + 16] == uuid.UUID(EXPECTED_UUID).bytes, f"wrong {platform} UUID in header")
        (static_size,) = struct.unpack_from("<H", binary, VIRTUAL_SIZE_OFFSET)
        if struct_version >= WIDE_STRUCT_VERSION:
            require(len(binary) >= VIRTUAL_SIZE_HIGH_OFFSET + 1, f"truncated {platform} application header")
            static_size |= binary[VIRTUAL_SIZE_HIGH_OFFSET] << 16
        is_diag = os.environ.get("TB_DIAG") == "1"
        budget = DIAG_BUDGET if is_diag else STATIC_BUDGET
        require(static_size <= budget,
                f"{platform} static footprint {static_size} B exceeds budget {budget} B")
        stage_limit = STAGE_BUDGET["diag" if is_diag else "static"][platform]
        require(static_size <= stage_limit,
                f"{platform} static footprint {static_size} B exceeds the stage {STAGE_BUDGET['stage']} budget {stage_limit} B; "
                "shrink the code or raise tests/size-budget.json on purpose")
        print(f"{platform} static footprint {static_size} / {budget} B (stage budget {stage_limit} B, {stage_limit - static_size:+d} B left)")
        watch_strings = []
        for locale in ("en", "ru"):
            watch_strings.extend(json.loads(Path(f"app/localization/{locale}/watch.json").read_text()).values())
        resources = archive.read(f"{platform}/app_resources.pbpack")
        require(all(str(value).encode("utf-8") in resources for value in watch_strings),
                f"missing watch localization in {platform}")
print(f"validated {pbw}")
