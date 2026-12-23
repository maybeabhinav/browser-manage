"""The current value of one key in a LevelDB directory (Chromium's tables with Snappy blocks, and its logs)."""

from __future__ import annotations

import os
from collections.abc import Iterator

TABLE_MAGIC = 0xDB4775248B80FB57
FOOTER_SIZE = 48
BLOCK_TRAILER_SIZE = 5
SNAPPY_BLOCK = 1
LOG_BLOCK_SIZE = 32768
LOG_HEADER_SIZE = 7
LOG_FULL, LOG_FIRST, LOG_MIDDLE, LOG_LAST = 1, 2, 3, 4
TYPE_DELETION, TYPE_VALUE = 0, 1
MAX_FILE_SIZE = 1 << 20


class Corrupt(ValueError):
    """Bytes that are not what LevelDB writes."""


def varint(buf: bytes, pos: int) -> tuple[int, int]:
    """The varint at pos and the position after it."""
    result = shift = 0
    while True:
        if pos >= len(buf):
            raise Corrupt("truncated varint")
        byte = buf[pos]
        pos += 1
        result |= (byte & 0x7F) << shift
        if byte < 0x80:
            return result, pos
        shift += 7


def length_prefixed(buf: bytes, pos: int) -> tuple[bytes, int]:
    """The length-prefixed bytes at pos and the position after them."""
    size, pos = varint(buf, pos)
    if pos + size > len(buf):
        raise Corrupt("truncated slice")
    return buf[pos:pos + size], pos + size


def snappy_decompress(src: bytes) -> bytes:
    """The bytes of one raw Snappy block."""
    expected, pos = varint(src, 0)
    out = bytearray()
    while pos < len(src):
        tag = src[pos]
        pos += 1
        kind = tag & 3
        if kind == 0:
            size = tag >> 2
            if size >= 60:
                width = size - 59
                size = int.from_bytes(src[pos:pos + width], "little")
                pos += width
            size += 1
            if pos + size > len(src):
                raise Corrupt("snappy literal past end")
            out += src[pos:pos + size]
            pos += size
            continue
        if kind == 1:
            size, offset = 4 + ((tag >> 2) & 7), ((tag >> 5) << 8) | src[pos]
            pos += 1
        else:
            width = 2 if kind == 2 else 4
            size, offset = 1 + (tag >> 2), int.from_bytes(src[pos:pos + width], "little")
            pos += width
        if pos > len(src) or not 0 < offset <= len(out):
            raise Corrupt("snappy copy before start")
        start = len(out) - offset
        while size > 0:
            chunk = out[start:start + min(size, offset)]
            out += chunk
            start += len(chunk)
            size -= len(chunk)
    if len(out) != expected:
        raise Corrupt("snappy length mismatch")
    return bytes(out)


def block_entries(block: bytes) -> Iterator[tuple[bytes, bytes]]:
    """Every (key, value) of a table block, in order."""
    if len(block) < 4:
        raise Corrupt("block too short")
    restarts = int.from_bytes(block[-4:], "little")
    end = len(block) - 4 - 4 * restarts
    if end < 0:
        raise Corrupt("bad restart count")
    pos, key = 0, b""
    while pos < end:
        shared, pos = varint(block, pos)
        unshared, pos = varint(block, pos)
        value_size, pos = varint(block, pos)
        if shared > len(key) or pos + unshared + value_size > end:
            raise Corrupt("block entry past data")
        key = key[:shared] + block[pos:pos + unshared]
        pos += unshared
        yield key, block[pos:pos + value_size]
        pos += value_size


def block_handle(buf: bytes, pos: int = 0) -> tuple[tuple[int, int], int]:
    """The block handle (offset, size) at pos and the position after it."""
    offset, pos = varint(buf, pos)
    size, pos = varint(buf, pos)
    return (offset, size), pos


def read_block(table: bytes, handle: tuple[int, int]) -> bytes:
    """The block a handle points at, decompressed."""
    offset, size = handle
    if offset + size + BLOCK_TRAILER_SIZE > len(table):
        raise Corrupt("block past end of table")
    data, compression = table[offset:offset + size], table[offset + size]
    if compression == SNAPPY_BLOCK:
        return snappy_decompress(data)
    if compression != 0:
        raise Corrupt("unknown block compression")
    return data


def split_internal_key(key: bytes) -> tuple[bytes, int, int]:
    """(user key, sequence number, type) of an internal key."""
    if len(key) < 8:
        raise Corrupt("internal key too short")
    trailer = int.from_bytes(key[-8:], "little")
    return key[:-8], trailer >> 8, trailer & 0xFF


def table_records(table: bytes, user_key: bytes) -> Iterator[tuple[int, int, bytes]]:
    """Every (sequence, type, value) a table file holds for user_key."""
    if len(table) < FOOTER_SIZE or int.from_bytes(table[-8:], "little") != TABLE_MAGIC:
        raise Corrupt("not a table file")
    footer = table[-FOOTER_SIZE:]
    _, pos = block_handle(footer)
    index_handle, _ = block_handle(footer, pos)
    for separator, handle in block_entries(read_block(table, index_handle)):
        if split_internal_key(separator)[0] < user_key:
            continue
        for key, value in block_entries(read_block(table, block_handle(handle)[0])):
            found, sequence, kind = split_internal_key(key)
            if found > user_key:
                return
            if found == user_key:
                yield sequence, kind, value


def log_payloads(log: bytes) -> Iterator[bytes]:
    """Every whole write batch of a log file, its fragments joined."""
    pending = None
    for block_start in range(0, len(log), LOG_BLOCK_SIZE):
        block = log[block_start:block_start + LOG_BLOCK_SIZE]
        pos = 0
        while pos + LOG_HEADER_SIZE <= len(block):
            size = int.from_bytes(block[pos + 4:pos + 6], "little")
            kind = block[pos + 6]
            fragment = block[pos + LOG_HEADER_SIZE:pos + LOG_HEADER_SIZE + size]
            pos += LOG_HEADER_SIZE + size
            if kind == 0 or len(fragment) < size:
                break
            if kind == LOG_FULL:
                yield fragment
            elif kind == LOG_FIRST:
                pending = bytearray(fragment)
            elif kind == LOG_MIDDLE and pending is not None:
                pending += fragment
            elif kind == LOG_LAST and pending is not None:
                yield bytes(pending + fragment)
                pending = None


def log_records(log: bytes, user_key: bytes) -> Iterator[tuple[int, int, bytes]]:
    """Every (sequence, type, value) a log file holds for user_key."""
    for batch in log_payloads(log):
        if len(batch) < 12:
            continue
        sequence = int.from_bytes(batch[:8], "little")
        pos = 12
        try:
            while pos < len(batch):
                kind = batch[pos]
                key, pos = length_prefixed(batch, pos + 1)
                value = b""
                if kind == TYPE_VALUE:
                    value, pos = length_prefixed(batch, pos)
                elif kind != TYPE_DELETION:
                    break
                if key == user_key:
                    yield sequence, kind, value
                sequence += 1
        except Corrupt:
            continue


def _file_records(path: str, user_key: bytes) -> list[tuple[int, int, bytes]]:
    """One file's records for user_key; none when it is too big, unreadable or corrupt."""
    try:
        if os.path.getsize(path) > MAX_FILE_SIZE:
            return []
        with open(path, "rb") as f:
            data = f.read(MAX_FILE_SIZE + 1)
    except OSError:
        return []
    reader = log_records if path.endswith(".log") else table_records
    try:
        return list(reader(data, user_key))
    except (Corrupt, IndexError):
        return []


def current_value(directory: str, user_key: bytes) -> bytes | None:
    """user_key's value in its newest record across directory's tables and logs; None when absent or deleted."""
    try:
        names = os.listdir(directory)
    except OSError:
        return None
    records = [r for n in names if n.endswith((".ldb", ".sst", ".log"))
               for r in _file_records(os.path.join(directory, n), user_key)]
    if not records:
        return None
    _, kind, value = max(records, key=lambda r: r[0])
    return value if kind == TYPE_VALUE else None
