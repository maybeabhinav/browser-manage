"""The current value of one key in a LevelDB directory (Chromium's tables with Snappy blocks, and its logs)."""

# The files are the browser's own, open and changing while they are read, and nothing here trusts them: whatever they
# hold, current_value answers a value or None, within WORK_MAX and a few times MAX_FILE_SIZE of memory
from __future__ import annotations

import os
import stat
from collections.abc import Iterator

TABLE_MAGIC = 0xDB4775248B80FB57
FOOTER_SIZE = 48
BLOCK_TRAILER_SIZE = 5
SNAPPY_BLOCK = 1
LOG_BLOCK_SIZE = 32768
LOG_HEADER_SIZE = 7
BATCH_HEADER_SIZE = 12
LOG_FULL, LOG_FIRST, LOG_MIDDLE, LOG_LAST = 1, 2, 3, 4
TYPE_DELETION, TYPE_VALUE = 0, 1
# LevelDB starts a new log at 4 MiB and a new table at 2 MiB, so a file past this isn't one it wrote for us
MAX_FILE_SIZE = 8 << 20
MAX_FILES = 256
# What one current_value may cost: bytes copied, plus STEP_COST for each entry, record or Snappy element (about a second
# of Python in all). A real folder costs a few percent of it
WORK_MAX = 64 << 20
STEP_COST = 64
VARINT_MAX_BYTES = 10
# How often a folder is listed again when a listed file is gone by the time it is read (a compaction replaced it)
LISTINGS = 3


class Corrupt(ValueError):
    """Bytes that are not what LevelDB writes, or more of them than it would."""


class Budget:
    """How much work reading a folder may still cost."""

    def __init__(self, left: int = WORK_MAX) -> None:
        """left: bytes copied plus STEP_COST a step."""
        self.left = left

    def spend(self, size: int) -> None:
        """Pay for one step that copies size bytes; Corrupt once nothing is left."""
        self.left -= size + STEP_COST
        if self.left < 0:
            raise Corrupt("too much work")


def varint(buf: bytes, pos: int) -> tuple[int, int]:
    """The varint at pos and the position after it."""
    result = 0
    for i, byte in enumerate(buf[pos:pos + VARINT_MAX_BYTES]):
        result |= (byte & 0x7F) << (7 * i)
        if byte < 0x80:
            return result, pos + i + 1
    raise Corrupt("bad varint")


def length_prefixed(buf: bytes, pos: int) -> tuple[bytes, int]:
    """The length-prefixed bytes at pos and the position after them."""
    size, pos = varint(buf, pos)
    if pos + size > len(buf):
        raise Corrupt("truncated slice")
    return buf[pos:pos + size], pos + size


def snappy_element(src: bytes, pos: int) -> tuple[int, int, int]:
    """(size, offset, position after its header) of the Snappy element at pos; offset 0: a literal, its bytes follow."""
    tag = src[pos]
    pos += 1
    kind = tag & 3
    if kind == 0:
        size = tag >> 2
        width = max(0, size - 59)
        if width:
            size = int.from_bytes(src[pos:pos + width], "little")
        return size + 1, 0, pos + width
    if kind == 1:
        size, offset, width = 4 + ((tag >> 2) & 7), ((tag >> 5) << 8) | int.from_bytes(src[pos:pos + 1], "little"), 1
    else:
        width = 2 if kind == 2 else 4
        size, offset = 1 + (tag >> 2), int.from_bytes(src[pos:pos + width], "little")
    if offset == 0:
        raise Corrupt("snappy copy of nothing")
    return size, offset, pos + width


def snappy_decompress(src: bytes, budget: Budget) -> bytes:
    """The bytes of one raw Snappy block; never more than it claims, nor than MAX_FILE_SIZE."""
    expected, pos = varint(src, 0)
    if expected > MAX_FILE_SIZE:
        raise Corrupt("snappy block too big")
    out = bytearray()
    while pos < len(src):
        size, offset, pos = snappy_element(src, pos)
        budget.spend(size)
        if pos > len(src) or offset > len(out) or len(out) + size > expected:
            raise Corrupt("snappy element past an end")
        if offset == 0:
            out += src[pos:pos + size]
            pos += size
            continue
        start = len(out) - offset
        # A copy may overlap what it writes: it repeats the last offset bytes
        chunk = out[start:start + size]
        out += (chunk * (size // len(chunk) + 1))[:size]
    if pos != len(src) or len(out) != expected:
        raise Corrupt("snappy length mismatch")
    return bytes(out)


def block_entries(block: bytes, budget: Budget) -> Iterator[tuple[bytes, bytes]]:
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
        budget.spend(shared + unshared + value_size)
        key = key[:shared] + block[pos:pos + unshared]
        pos += unshared
        yield key, block[pos:pos + value_size]
        pos += value_size


def block_handle(buf: bytes, pos: int = 0) -> tuple[tuple[int, int], int]:
    """The block handle (offset, size) at pos and the position after it."""
    offset, pos = varint(buf, pos)
    size, pos = varint(buf, pos)
    return (offset, size), pos


def read_block(table: bytes, handle: tuple[int, int], budget: Budget) -> bytes:
    """The block a handle points at, decompressed."""
    offset, size = handle
    if offset + size + BLOCK_TRAILER_SIZE > len(table):
        raise Corrupt("block past end of table")
    budget.spend(size)
    data, compression = table[offset:offset + size], table[offset + size]
    if compression == SNAPPY_BLOCK:
        return snappy_decompress(data, budget)
    if compression != 0:
        raise Corrupt("unknown block compression")
    return data


def split_internal_key(key: bytes) -> tuple[bytes, int, int]:
    """(user key, sequence number, type) of an internal key."""
    if len(key) < 8:
        raise Corrupt("internal key too short")
    trailer = int.from_bytes(key[-8:], "little")
    return key[:-8], trailer >> 8, trailer & 0xFF


def table_records(table: bytes, user_key: bytes, budget: Budget) -> Iterator[tuple[int, int, bytes]]:
    """Every (sequence, type, value) a table file holds for user_key."""
    if len(table) < FOOTER_SIZE or int.from_bytes(table[-8:], "little") != TABLE_MAGIC:
        raise Corrupt("not a table file")
    footer = table[-FOOTER_SIZE:]
    _, pos = block_handle(footer)
    index_handle, _ = block_handle(footer, pos)
    for separator, handle in block_entries(read_block(table, index_handle, budget), budget):
        if split_internal_key(separator)[0] < user_key:
            continue
        for key, value in block_entries(read_block(table, block_handle(handle)[0], budget), budget):
            found, sequence, kind = split_internal_key(key)
            if found > user_key:
                return
            if found == user_key:
                yield sequence, kind, value


def log_fragments(log: bytes, budget: Budget) -> Iterator[tuple[int, bytes]]:
    """Every (type, bytes) fragment of a log file, up to a last one still being written."""
    for start in range(0, len(log), LOG_BLOCK_SIZE):
        block = log[start:start + LOG_BLOCK_SIZE]
        pos = 0
        while pos + LOG_HEADER_SIZE <= len(block):
            size = int.from_bytes(block[pos + 4:pos + 6], "little")
            kind = block[pos + 6]
            pos += LOG_HEADER_SIZE
            if kind == 0 or pos + size > len(block):
                if start + LOG_BLOCK_SIZE < len(log):
                    raise Corrupt("bad record inside the log")
                # The browser appends while we read: a torn last record is where the log ends, not damage
                return
            budget.spend(size)
            yield kind, block[pos:pos + size]
            pos += size


def log_payloads(log: bytes, budget: Budget) -> Iterator[bytes]:
    """Every whole write batch of a log file, its fragments joined."""
    pending: bytearray | None = None
    for kind, fragment in log_fragments(log, budget):
        if kind == LOG_FULL:
            yield fragment
        elif kind == LOG_FIRST:
            pending = bytearray(fragment)
        elif pending is None or kind not in (LOG_MIDDLE, LOG_LAST):
            raise Corrupt("fragment of no record")
        else:
            pending += fragment
            if kind == LOG_LAST:
                yield bytes(pending)
                pending = None


def log_records(log: bytes, user_key: bytes, budget: Budget) -> Iterator[tuple[int, int, bytes]]:
    """Every (sequence, type, value) a log file holds for user_key."""
    for batch in log_payloads(log, budget):
        if len(batch) < BATCH_HEADER_SIZE:
            raise Corrupt("write batch too short")
        sequence = int.from_bytes(batch[:8], "little")
        pos = BATCH_HEADER_SIZE
        while pos < len(batch):
            kind = batch[pos]
            key, pos = length_prefixed(batch, pos + 1)
            value = b""
            if kind == TYPE_VALUE:
                value, pos = length_prefixed(batch, pos)
            elif kind != TYPE_DELETION:
                raise Corrupt("unknown record type")
            budget.spend(len(key) + len(value))
            if key == user_key:
                yield sequence, kind, value
            sequence += 1


def read_file(path: str) -> bytes:
    """A database file's bytes; Corrupt when it is no regular file or too big, OSError when it can't be read."""
    # Neither following a link out of the folder nor waiting on a FIFO
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as f:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_size > MAX_FILE_SIZE:
            raise Corrupt("not a database file we read")
        return f.read(MAX_FILE_SIZE)


def newest(directory: str, user_key: bytes, budget: Budget) -> tuple[int, int, bytes] | None:
    """user_key's record with the highest sequence number in directory's files; Corrupt or OSError if any fails."""
    names = [n for n in os.listdir(directory) if n.endswith((".ldb", ".sst", ".log"))]
    if len(names) > MAX_FILES:
        raise Corrupt("too many files")
    best = None
    for name in names:
        records = log_records if name.endswith(".log") else table_records
        for record in records(read_file(os.path.join(directory, name)), user_key, budget):
            if best is None or record[0] > best[0]:
                best = record
    return best


def current_value(directory: str, user_key: bytes) -> bytes | None:
    """user_key's value in its newest record in directory; None when absent, deleted, or a file can't be read whole."""
    # One unreadable file and the answer is None: skipping it could bring back a value it replaced
    budget = Budget()
    for _ in range(LISTINGS):
        try:
            record = newest(directory, user_key, budget)
        except FileNotFoundError:
            continue
        except (OSError, Corrupt):
            return None
        return record[2] if record and record[1] == TYPE_VALUE else None
    return None
