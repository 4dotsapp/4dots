#!/usr/bin/env python3
"""
4dots-compatible self-hosted backend with RAM-first (tmpfs) storage.

Speaks the same HTTP API as the upstream 4dots Cloudflare Worker, so the
4dots frontend works against it unchanged. Two things differ from the hosted
service, both of them in your favour:

  1. Ciphertext is streamed straight to storage instead of being relayed
     through a Worker and a third-party storage API. That removes the ~10x
     relay overhead of the hosted service.
  2. Storage is tiered. Short-lived drops live in RAM (a tmpfs), long-lived
     ones live on SSD, and the server migrates between the two on its own.

Storage tiers
-------------
  * 10 min / 1 hour  -> RAM tier  (fastest; volatile: a reboot or power loss
                        loses these drops. That is stated in the ToS.)
  * 24 hours         -> SSD tier  (survives reboots)
  * RAM tier active  -> only while at least FOURDOTS_RAM_MIN_MB of memory is
                        available. Below that, every RAM drop is migrated to
                        SSD and new short-lived drops go straight to SSD.

Migration is crash-safe: the copy is verified (size + SHA-256), written to a
temp file, fsync'd, atomically renamed, and only then is the metadata updated
and the RAM copy removed. A crash at any point leaves a readable drop.

Only the Python standard library is used.
"""
import argparse
import base64
import errno
import gzip
import hashlib
import hmac
import ipaddress
import json
import os
import re
import secrets
import shutil
import sqlite3
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

MAGIC = b"NMB2"
TTLS = [600, 3600, 86400]
RAM_TTLS = (600, 3600)      # short-lived: allowed in RAM
SSD_ONLY_TTLS = (86400,)    # long-lived: always on SSD
SECURITY_HEADERS = {
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "cache-control": "no-store",
}
LIMITS = {  # kind -> (max, window seconds)
    "create": (30, 600),
    "miss": (12, 600),
}
# Wrong codes are also capped globally, so rotating source addresses cannot
# sweep the 10,000-code space in minutes. A burst of typos is allowed, then the
# bucket refills slowly enough that a full sweep takes longer than the longest
# drop TTL (24 hours).
DEFAULT_MISS_BURST = 120
DEFAULT_MISS_REFILL_PER_MIN = 0.5
# CF-Connecting-IP and X-Forwarded-For are only honoured when the connection
# really came from one of these networks. Otherwise a client can choose its own
# "IP" per request and walk straight past the per-IP limit.
CLOUDFLARE_NETWORKS = (
    "173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22",
    "141.101.64.0/18", "108.162.192.0/18", "190.93.240.0/20", "188.114.96.0/20",
    "197.234.240.0/22", "198.41.128.0/17", "162.158.0.0/15", "104.16.0.0/13",
    "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
    "2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32",
    "2405:8100::/32", "2a06:98c0::/29", "2c0f:f248::/32",
)
DEFAULT_TRUSTED_PROXIES = tuple(
    ipaddress.ip_network(item, strict=False)
    for item in (
        "127.0.0.0/8", "::1/128",                                # proxy on localhost
        "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16",         # Docker / LAN
        "fc00::/7", "fe80::/10",
    ) + CLOUDFLARE_NETWORKS
)
# A part file is written under its final name and only recorded in the database
# once the upload finishes, so an in-flight upload looks like an orphan to the
# sweeper. Never delete an unreferenced file until it has been idle this long.
DEFAULT_ORPHAN_GRACE_SECONDS = 6 * 3600
TIER_RAM = "ram"
TIER_SSD = "ssd"


def token(nbytes: int = 24) -> str:
    return base64.urlsafe_b64encode(secrets.token_bytes(nbytes)).decode().rstrip("=")


def parse_ip(value: str):
    """Parse an address, folding IPv4-mapped IPv6 back to plain IPv4."""
    address = ipaddress.ip_address(value)
    if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped:
        return address.ipv4_mapped
    return address


def parse_networks(value: str) -> tuple:
    networks = []
    for item in value.split(","):
        item = item.strip()
        if not item:
            continue
        try:
            networks.append(ipaddress.ip_network(item, strict=False))
        except ValueError:
            sys.stderr.write(f"ignoring invalid trusted proxy {item!r}\n")
    return tuple(networks)


def ip_in_networks(value: str, networks) -> bool:
    try:
        address = parse_ip(value)
    except ValueError:
        return False
    return any(address in network for network in networks)


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def mem_available_bytes() -> int:
    """MemAvailable from /proc/meminfo, in bytes. 0 when it cannot be read."""
    try:
        with open("/proc/meminfo") as fh:
            for line in fh:
                if line.startswith("MemAvailable:"):
                    return int(line.split()[1]) * 1024
    except Exception:
        pass
    return 0


def mem_total_bytes() -> int:
    try:
        with open("/proc/meminfo") as fh:
            for line in fh:
                if line.startswith("MemTotal:"):
                    return int(line.split()[1]) * 1024
    except Exception:
        pass
    return 0


def fstype_for(path: Path) -> str:
    """Filesystem type of the mount that contains `path`."""
    best = ("", "")
    target = str(path.resolve() if path.exists() else path)
    try:
        with open("/proc/mounts") as fh:
            for line in fh:
                fields = line.split()
                if len(fields) < 3:
                    continue
                mountpoint = fields[1].replace("\\040", " ")
                if (target == mountpoint or target.startswith(mountpoint.rstrip("/") + "/")) \
                        and len(mountpoint) > len(best[0]):
                    best = (mountpoint, fields[2])
    except Exception:
        pass
    return best[1]


class Store:
    """SQLite metadata plus ciphertext parts in two storage tiers."""

    def __init__(self, root: Path, max_bytes: int, part_bytes: int,
                 ram_dir: Path, ssd_dir: Path, ram_min_bytes: int, ram_max_bytes: int,
                 ram_min_free_bytes: int = 64 * 1024 * 1024,
                 orphan_grace_seconds: int = DEFAULT_ORPHAN_GRACE_SECONDS,
                 miss_burst: int = DEFAULT_MISS_BURST,
                 miss_refill_per_min: float = DEFAULT_MISS_REFILL_PER_MIN,
                 disk_min_free_bytes: int = 1024 * 1024 * 1024):
        self.root = root
        self.orphan_grace_seconds = max(0, orphan_grace_seconds)
        self.max_bytes = max_bytes
        self.part_bytes = part_bytes
        self.ram_min_bytes = ram_min_bytes
        self.ram_max_bytes = ram_max_bytes
        self.ram_min_free_bytes = ram_min_free_bytes
        # Never let the SSD tier eat the disk the rest of the host needs. The
        # sweeper deletes expired drops, but a burst of large uploads can still
        # fill it faster than they expire.
        self.disk_min_free_bytes = max(0, disk_min_free_bytes)
        self.tiers = {TIER_RAM: ram_dir, TIER_SSD: ssd_dir}
        for path in self.tiers.values():
            path.mkdir(parents=True, exist_ok=True)
        self.lock = threading.RLock()
        self.db = sqlite3.connect(root / "state.db", check_same_thread=False)
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("PRAGMA synchronous=FULL")
        self.db.execute(
            """CREATE TABLE IF NOT EXISTS drops (
                   code TEXT PRIMARY KEY,
                   reservation TEXT,
                   pepper TEXT,
                   parts TEXT DEFAULT '{}',
                   tier TEXT DEFAULT 'ssd',
                   burn INTEGER DEFAULT 0,
                   ttl INTEGER,
                   expires_at INTEGER,
                   revoke_hash TEXT,
                   created_at INTEGER,
                   opened INTEGER DEFAULT 0,
                   committed INTEGER DEFAULT 0)"""
        )
        self._migrate_schema()
        # A burn drop is marked opened only while it is being delivered. If the
        # server stopped halfway, nobody has it yet, so let it be opened again.
        self.db.execute("UPDATE drops SET opened=0 WHERE burn=1")
        self.db.commit()
        # Burned drops whose sender may still ask "was it opened?": the hash of
        # the sender's token -> when the drop would have expired. Memory only.
        self.receipts = {}
        self.rate = {}
        self.rate_lock = threading.Lock()
        self._rate_hits = 0
        self.miss_bucket_capacity = max(1, int(miss_burst))
        self.miss_bucket_tokens = float(self.miss_bucket_capacity)
        self.miss_bucket_refill = max(0.001, float(miss_refill_per_min) / 60.0)
        self.miss_bucket_updated = time.monotonic()
        self.miss_bucket_lock = threading.Lock()
        self.stats_lock = threading.Lock()
        self.migrations = 0
        self.migrated_bytes = 0

    def _migrate_schema(self) -> None:
        """Bring an older database up to the current columns."""
        have = {row[1] for row in self.db.execute("PRAGMA table_info(drops)")}
        for column, ddl in (("tier", "TEXT DEFAULT 'ssd'"),):
            if column not in have:
                self.db.execute(f"ALTER TABLE drops ADD COLUMN {column} {ddl}")

    # ── tiers ──
    def tier_dir(self, tier: str) -> Path:
        return self.tiers.get(tier, self.tiers[TIER_SSD])

    def has_room(self, tier: str, extra: int = 0) -> bool:
        """True when the tier can take `extra` more bytes without crossing its floor."""
        floor = self.disk_min_free_bytes if tier == TIER_SSD else 0
        try:
            usage = shutil.disk_usage(self.tier_dir(tier))
        except OSError:
            return True
        return usage.free >= extra + floor

    def ram_available(self) -> int:
        """Bytes of memory that may still be used by the RAM tier."""
        free = mem_available_bytes()
        return max(0, free - self.ram_min_bytes)

    def ram_ok(self) -> bool:
        """Is the RAM tier usable right now?"""
        ram_dir = self.tiers[TIER_RAM]
        if not ram_dir.exists():
            return False
        if fstype_for(ram_dir) != "tmpfs":
            return False  # not RAM at all: refuse to pretend
        if mem_available_bytes() < self.ram_min_bytes:
            return False
        try:
            usage = shutil.disk_usage(ram_dir)
            if usage.free < self.ram_min_free_bytes:
                return False
        except Exception:
            return False
        return True

    def tier_for_ttl(self, ttl: int) -> str:
        """Where a drop with this expiry belongs."""
        if ttl in SSD_ONLY_TTLS:
            return TIER_SSD
        if ttl in RAM_TTLS and self.ram_ok():
            return TIER_SSD if self.ram_used_bytes() >= self.ram_max_bytes else TIER_RAM
        return TIER_SSD

    def ram_used_bytes(self) -> int:
        """How much of the RAM tier is in use right now."""
        total = 0
        with self.lock:
            rows = self.db.execute("SELECT parts FROM drops WHERE tier=?", (TIER_RAM,)).fetchall()
        for (parts_json,) in rows:
            for part in self._parts(parts_json).values():
                if part.get("tier") == TIER_RAM:
                    total += int(part.get("size", 0))
        return total

    @staticmethod
    def _parts(parts_json) -> dict:
        parts = json.loads(parts_json or "{}")
        out = {}
        for index, value in parts.items():
            if isinstance(value, str):          # legacy format: name only
                out[index] = {"name": value, "tier": TIER_SSD, "size": 0}
            else:
                out[index] = value
        return out

    # ── rate limiting ──
    def _prune_rate(self, now: float) -> None:
        """Drop expired counters. Called with rate_lock held."""
        for key in [key for key, entry in self.rate.items() if entry[1] <= now]:
            del self.rate[key]

    def blocked(self, kind: str, ip: str) -> int:
        limit, window = LIMITS[kind]
        now = time.time()
        with self.rate_lock:
            entry = self.rate.get((kind, ip))
            if not entry or entry[1] <= now:
                entry = [0, now + window]
            return 0 if entry[0] < limit else max(1, int(entry[1] - now))

    def hit(self, kind: str, ip: str) -> None:
        limit, window = LIMITS[kind]
        now = time.time()
        with self.rate_lock:
            entry = self.rate.get((kind, ip))
            if not entry or entry[1] <= now:
                entry = [0, now + window]
            entry[0] += 1
            self.rate[(kind, ip)] = entry
            self._rate_hits += 1
            if self._rate_hits % 1024 == 0:
                self._prune_rate(now)

    def miss(self, ip: str) -> int:
        """Record a wrong code and return seconds to wait, or 0 if allowed.

        The per-IP counter is always updated. The global bucket is what stops a
        distributed sweep of all 10,000 codes; it is only charged for wrong
        codes, so a correct code still opens while the bucket is empty.
        """
        self.hit("miss", ip)
        with self.miss_bucket_lock:
            now = time.monotonic()
            self.miss_bucket_tokens = min(
                self.miss_bucket_capacity,
                self.miss_bucket_tokens
                + (now - self.miss_bucket_updated) * self.miss_bucket_refill,
            )
            self.miss_bucket_updated = now
            if self.miss_bucket_tokens >= 1:
                self.miss_bucket_tokens -= 1
                return 0
            return max(1, int((1 - self.miss_bucket_tokens) / self.miss_bucket_refill))

    # ── code allocation ──
    def reserve(self, ip: str, ttl: int) -> dict:
        now = int(time.time() * 1000)
        tier = self.tier_for_ttl(ttl)
        if tier == TIER_SSD and not self.has_room(TIER_SSD, self.part_bytes):
            raise ApiError(507, "Storage is full right now. Try again later.")
        with self.lock:
            for _ in range(200):
                code = f"{secrets.randbelow(10000):04d}"
                row = self.db.execute(
                    "SELECT expires_at, committed FROM drops WHERE code=?", (code,)
                ).fetchone()
                if row and row[1] and row[0] and row[0] > now:
                    continue  # a live drop owns this code
                reservation, pepper = token(), token()
                self.db.execute(
                    "INSERT OR REPLACE INTO drops (code, reservation, pepper, parts, tier, burn,"
                    " ttl, expires_at, revoke_hash, created_at, opened, committed)"
                    " VALUES (?,?,?,'{}',?,0,NULL,NULL,NULL,?,0,0)",
                    (code, reservation, pepper, tier, now),
                )
                self.db.commit()
                return {"code": code, "reservation": reservation, "pepper": pepper, "tier": tier}
        raise ApiError(503, "No free codes right now.")

    def reservation(self, code: str, token_value: str):
        with self.lock:
            row = self.db.execute(
                "SELECT reservation, pepper, parts, tier, ttl, burn, expires_at, revoke_hash, committed"
                " FROM drops WHERE code=?", (code,)
            ).fetchone()
            if not row:
                return None
            stored, pepper, parts, tier, ttl, burn, expires_at, revoke_hash, committed = row
            if not stored or not hmac.compare_digest(stored, token_value):
                return None
            return {
                "pepper": pepper,
                "parts": self._parts(parts),
                "tier": tier or TIER_SSD,
                "ttl": ttl,
                "burn": bool(burn),
                "expires_at": expires_at,
                "revoke_hash": revoke_hash,
                "committed": committed,
            }

    def drop(self, code: str):
        with self.lock:
            return self.db.execute(
                "SELECT reservation, pepper, parts, tier, ttl, burn, expires_at, revoke_hash,"
                " committed, opened FROM drops WHERE code=?", (code,)
            ).fetchone()

    def note_part(self, code: str, index: int, name: str, size: int, tier: str) -> None:
        with self.lock:
            row = self.db.execute("SELECT parts FROM drops WHERE code=?", (code,)).fetchone()
            parts = self._parts(row[0]) if row else {}
            old = parts.get(str(index))
            parts[str(index)] = {"name": name, "tier": tier, "size": size}
            self.db.execute(
                "UPDATE drops SET parts=?, tier=? WHERE code=?",
                (json.dumps(parts), tier, code),
            )
            self.db.commit()
        if old and old.get("name") and old["name"] != name:
            (self.tier_dir(old.get("tier", TIER_SSD)) / old["name"]).unlink(missing_ok=True)

    def commit(self, code: str, ttl: int, burn: bool, parts: int) -> dict:
        now = int(time.time() * 1000)
        with self.lock:
            row = self.db.execute("SELECT parts FROM drops WHERE code=?", (code,)).fetchone()
            if not row:
                raise ApiError(404, "No drop matches that code.")
            known = self._parts(row[0])
            for i in range(parts):
                if str(i) not in known:
                    raise ApiError(400, "Part of the upload is missing. Please try again.")
            total = sum(int(known[str(i)].get("size", 0)) for i in range(parts))
            if total > self.max_bytes:
                raise ApiError(413, "That drop is too large.")
            revoke = token()
            self.db.execute(
                "UPDATE drops SET ttl=?, burn=?, expires_at=?, revoke_hash=?, committed=1 WHERE code=?",
                (ttl, 1 if burn else 0, now + ttl * 1000, sha256_text(revoke), code),
            )
            self.db.commit()
        # A 24-hour drop belongs on the SSD. If the client did not declare its
        # expiry up front, move it now.
        if ttl in SSD_ONLY_TTLS:
            self.migrate_to_ssd(code)
        return {"code": code, "expiresAt": now + ttl * 1000, "burn": burn, "revokeToken": revoke}

    def revoke(self, code: str, revoke_token: str) -> bool:
        with self.lock:
            row = self.db.execute("SELECT revoke_hash FROM drops WHERE code=?", (code,)).fetchone()
            if not row or not row[0] or not hmac.compare_digest(row[0], sha256_text(revoke_token)):
                return False
            self.delete(code)
            return True

    def mark_opened(self, code: str) -> None:
        with self.lock:
            self.db.execute("UPDATE drops SET opened=1 WHERE code=?", (code,))
            self.db.commit()

    def claim_burn(self, code: str) -> bool:
        """Lock a burn drop to one reader. False if somebody is already reading it."""
        with self.lock:
            claimed = self.db.execute(
                "UPDATE drops SET opened=1 WHERE code=? AND burn=1 AND opened=0", (code,)).rowcount
            self.db.commit()
            return claimed == 1

    def finish_burn(self, code: str, revoke_hash: str, delivered: bool) -> None:
        """Delete a burn drop that arrived whole; put back one that did not.

        A slow download can outlive its drop, and the code may belong to somebody
        else by then. The token hash makes sure this is still the same drop.
        """
        with self.lock:
            row = self.db.execute(
                "SELECT expires_at FROM drops WHERE code=? AND revoke_hash=?",
                (code, revoke_hash)).fetchone()
            if not row:
                return
            if delivered:
                self.receipts[revoke_hash] = row[0] or 0
                self.delete(code)
            else:
                self.db.execute("UPDATE drops SET opened=0 WHERE code=?", (code,))
                self.db.commit()

    def receipt(self, code: str, revoke_token: str):
        """Whether the sender's drop was opened: True, False, or None if it is gone."""
        token_hash = sha256_text(revoke_token)
        with self.lock:
            if token_hash in self.receipts:
                return True
            row = self.db.execute(
                "SELECT revoke_hash, opened, burn FROM drops WHERE code=?", (code,)).fetchone()
        if not row or not row[0] or not hmac.compare_digest(row[0], token_hash):
            return None
        # opened on a burn drop that still exists only means it is being read.
        return bool(row[1]) and not row[2]

    def delete(self, code: str) -> None:
        with self.lock:
            row = self.db.execute("SELECT parts FROM drops WHERE code=?", (code,)).fetchone()
            if row:
                for part in self._parts(row[0]).values():
                    name = part.get("name")
                    if name:
                        (self.tier_dir(part.get("tier", TIER_SSD)) / name).unlink(missing_ok=True)
            self.db.execute("DELETE FROM drops WHERE code=?", (code,))
            self.db.commit()

    # ── RAM -> SSD migration ──
    def migrate_to_ssd(self, code: str) -> bool:
        """Move every RAM part of a drop to the SSD tier, safely.

        Order matters: copy and verify, fsync, atomically rename, then update the
        metadata, then unlink the RAM copy. A crash in the middle leaves a
        readable drop either way.
        """
        with self.lock:
            row = self.db.execute("SELECT parts FROM drops WHERE code=?", (code,)).fetchone()
            if not row:
                return False
            parts = self._parts(row[0])
            moved = False
            for index, part in list(parts.items()):
                if part.get("tier") != TIER_RAM:
                    continue
                name = part.get("name")
                if not name:
                    continue
                src = self.tiers[TIER_RAM] / name
                dst = self.tiers[TIER_SSD] / name
                if not src.exists():
                    # The RAM copy is gone (reboot): fall back to the SSD copy if
                    # it exists, otherwise the drop is dead.
                    if not dst.exists():
                        self.delete(code)
                        return False
                    part["tier"] = TIER_SSD
                    moved = True
                    continue
                try:
                    tmp = self.tiers[TIER_SSD] / (name + ".migrating")
                    with open(src, "rb") as fsrc, open(tmp, "wb") as fdst:
                        shutil.copyfileobj(fsrc, fdst, 1 << 20)
                        fdst.flush()
                        os.fsync(fdst.fileno())
                    if tmp.stat().st_size != src.stat().st_size or sha256_file(tmp) != sha256_file(src):
                        tmp.unlink(missing_ok=True)
                        continue  # verification failed: keep the RAM copy, retry later
                    os.replace(tmp, dst)
                    part["tier"] = TIER_SSD
                    moved = True
                    with self.stats_lock:
                        self.migrations += 1
                        self.migrated_bytes += dst.stat().st_size
                except OSError as exc:
                    if exc.errno != errno.ENOSPC:
                        continue
            if moved:
                self.db.execute("UPDATE drops SET parts=?, tier=? WHERE code=?",
                                (json.dumps(parts), TIER_SSD, code))
                self.db.commit()
            # Only drop the RAM copy once the metadata says it is on SSD.
            for index, part in parts.items():
                if part.get("tier") == TIER_SSD:
                    name = part.get("name")
                    if name:
                        (self.tiers[TIER_RAM] / name).unlink(missing_ok=True)
            self.db.execute("UPDATE drops SET tier=? WHERE code=?", (TIER_SSD, code))
            self.db.commit()
        return moved

    def sweep(self) -> dict:
        """Expire drops, honour the RAM policy, clean orphans. Runs every few seconds."""
        now = int(time.time() * 1000)
        moved = 0
        ram_low = not self.ram_ok()
        with self.lock:
            self.receipts = {key: until for key, until in self.receipts.items() if until > now}
            rows = self.db.execute(
                "SELECT code, expires_at, committed, created_at, ttl, tier, parts FROM drops"
            ).fetchall()
        for code, expires_at, committed, created_at, ttl, tier, parts_json in rows:
            parts = self._parts(parts_json)
            # A part whose file vanished (RAM wiped by a reboot) kills the drop.
            broken = False
            for part in parts.values():
                name = part.get("name")
                if not name:
                    continue
                path = self.tier_dir(part.get("tier", TIER_SSD)) / name
                if not path.exists() and not (self.tiers[TIER_SSD] / name).exists():
                    broken = True
            if broken:
                self.delete(code)
                continue
            if not committed:
                if now - created_at > 15 * 60_000:
                    self.delete(code)
                continue
            if expires_at and expires_at < now:
                self.delete(code)
                continue
            # Policy: 24-hour drops live on the SSD, and everything in RAM moves
            # to the SSD as soon as memory gets tight.
            if ttl in SSD_ONLY_TTLS and tier == TIER_RAM:
                if self.migrate_to_ssd(code):
                    moved += 1
                continue
            if ram_low and tier == TIER_RAM:
                if self.migrate_to_ssd(code):
                    moved += 1
        self.clean_orphans()
        return {"migrated": moved}

    def clean_orphans(self) -> None:
        """Remove blob files no drop refers to any more."""
        with self.lock:
            rows = self.db.execute("SELECT parts FROM drops").fetchall()
        known = set()
        for (parts_json,) in rows:
            for part in self._parts(parts_json).values():
                if part.get("name"):
                    known.add(part["name"])
        now = time.time()
        for tier_dir in self.tiers.values():
            try:
                for entry in tier_dir.iterdir():
                    if not entry.is_file() or entry.name in known:
                        continue
                    # An upload in progress is not in `known` yet: leave it alone.
                    try:
                        if now - entry.stat().st_mtime < self.orphan_grace_seconds:
                            continue
                    except OSError:
                        continue
                    entry.unlink(missing_ok=True)
            except OSError:
                pass

    def status(self) -> dict:
        available = mem_available_bytes()
        total = mem_total_bytes()
        ram_ok = self.ram_ok()
        with self.lock:
            counts = dict(self.db.execute(
                "SELECT tier, COUNT(*) FROM drops WHERE committed=1 GROUP BY tier").fetchall())
            ram_used = self.ram_used_bytes()
        return {
            "services": [
                {"id": "app", "name": "4dots", "status": "operational"},
                {"id": "storage", "name": "Encrypted storage (SSD)", "status": "operational", "ms": 0},
                {
                    "id": "ram",
                    "name": "Fast RAM tier",
                    "status": "operational" if ram_ok else "degraded",
                    "ms": 0,
                },
            ],
            "tiers": {
                "ram": {
                    "available": ram_ok,
                    "usedBytes": ram_used,
                    "memAvailableBytes": available,
                    "memTotalBytes": total,
                    "minFreeBytes": self.ram_min_bytes,
                    "drops": counts.get(TIER_RAM, 0),
                },
                "ssd": {"drops": counts.get(TIER_SSD, 0), "path": str(self.tiers[TIER_SSD])},
                "migrations": self.migrations,
                "migratedBytes": self.migrated_bytes,
            },
        }


class Traffic:
    """How hard the server is working right now, for the speed comparison.

    Keeps totals per second for a few seconds and nothing about who or what: bytes
    moved, time spent waiting for the network, and time spent on storage.
    """

    WINDOW = 4

    def __init__(self):
        self.lock = threading.Lock()
        self.seconds = {"receive": {}, "send": {}}

    def add(self, direction: str, size: int, network: float, storage: float) -> None:
        now = int(time.monotonic())
        with self.lock:
            buckets = self.seconds[direction]
            for old in [second for second in buckets if second <= now - self.WINDOW]:
                del buckets[old]
            bucket = buckets.setdefault(now, [0, 0.0, 0.0])
            bucket[0] += size
            bucket[1] += network
            bucket[2] += storage

    def busy(self, direction: str, capacity_mbps: float) -> bool:
        """True when the server, not its visitors, is what holds transfers up."""
        now = int(time.monotonic())
        with self.lock:
            recent = [values for second, values in self.seconds[direction].items()
                      if now - self.WINDOW < second]
        if not recent:
            return False
        size, network, storage = (sum(column) for column in zip(*recent))
        rate = size * 8 / 1_000_000 / self.WINDOW
        # A small drop alone also spends longer on storage than on waiting, so
        # storage only counts once it fills a good part of the window.
        stuck = storage > network and storage > self.WINDOW / 4
        return stuck or rate > capacity_mbps * 0.6


class ApiError(Exception):
    def __init__(self, status: int, message: str, headers: dict | None = None):
        super().__init__(message)
        self.status = status
        self.message = message
        self.headers = headers or {}


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "4dots-selfhost"

    # ── plumbing ──
    def log_message(self, fmt, *args):
        sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))

    @property
    def store(self) -> Store:
        return self.server.store

    @property
    def ip(self) -> str:
        peer = self.client_address[0]
        # Only a real proxy may tell us who the client is. A direct request can
        # put anything in these headers, so trusting them would make the per-IP
        # limit worthless.
        if ip_in_networks(peer, self.server.trusted_proxies):
            forwarded = (self.headers.get("cf-connecting-ip")
                         or self.headers.get("x-forwarded-for", "").split(",")[0].strip())
            try:
                return str(parse_ip(forwarded))
            except ValueError:
                pass
        return peer

    def json(self, status: int, payload: dict, extra: dict | None = None) -> None:
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json; charset=utf-8")
        self.send_header("content-length", str(len(body)))
        for key, value in SECURITY_HEADERS.items():
            self.send_header(key, value)
        for key, value in (extra or {}).items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(body)

    def fail(self, err: ApiError) -> None:
        self.json(err.status, {"error": err.message}, err.headers)

    def read_static(self, path: str):
        """Resolve a request path to a file in public/, or None.

        Returning None for an unknown path matters for search engines: the old
        fallback answered every made-up URL with index.html and a 200, so
        crawlers saw an endless supply of duplicate home pages instead of a
        missing page. There are no path-based routes here (share links use
        /#1234), so anything that doesn't name a real file is genuinely absent.
        """
        root = Path(self.server.public_dir).resolve()
        rel = path.lstrip("/") or "index.html"
        target = (root / rel).resolve()
        if target != root and root not in target.parents:
            return None
        if target.is_file():
            return target
        # Clean URLs: /terms serves terms.html, like the upstream static host.
        if not Path(rel).suffix:
            candidate = (root / (rel + ".html")).resolve()
            if candidate != root and root in candidate.parents and candidate.is_file():
                return candidate
        return None

    ASSET_VERSION_RE = re.compile(
        r'((?:src|href)="/(?:app\.js|crypto\.js|files\.js|motion\.js|slider\.js|speed\.js|styles\.css|config\.js|'
        r'theme\.js|site\.js|admin\.js|status\.js))(?:\?[^"]*)?(\x22)')
    # Both `import ... from './x.js'` and the on-demand `import('./x.js')`.
    IMPORT_RE = re.compile(r'(\bfrom\s*[\'"]|\bimport\s*\(\s*[\'"])(\./[^"\'?]+\.js)([\'])')

    def script_fingerprint(self, root: Path) -> str:
        """One version for the ES-module graph: any JS change bumps app.js.

        app.js is the only module index.html can version directly. It imports
        crypto.js and friends, so stamping app.js by its own mtime alone would
        let an edge cache keep a module graph with a new app.js and an old
        dependency for hours.
        """
        digest = hashlib.sha256()
        try:
            files = sorted(root.glob("*.js"))
        except OSError:
            return "0"
        for path in files:
            try:
                stat = path.stat()
            except OSError:
                continue
            digest.update(f"{path.name}:{stat.st_mtime_ns}:{stat.st_size};".encode())
        return digest.hexdigest()[:16]

    def version_module_imports(self, data: bytes, root: Path) -> bytes:
        """Add a content-addressed ?v= to every local ES-module import."""
        def stamp(match):
            rel = match.group(2)[2:]  # strip "./"
            try:
                stat = (root / rel).stat()
            except OSError:
                return match.group(0)
            return f"{match.group(1)}{match.group(2)}?v={stat.st_mtime_ns:x}-{stat.st_size:x}{match.group(3)}"

        return self.IMPORT_RE.sub(stamp, data.decode("utf-8")).encode("utf-8")

    def version_assets(self, data: bytes, root: Path) -> bytes:
        """Stamp /app.js and /styles.css with a version that changes on deploy.

        index.html is never cached, so every deploy publishes new asset URLs
        automatically: no hand-bumped ?v= key is needed, even behind an edge
        cache that keeps assets for hours.
        """
        js_version = self.script_fingerprint(root)

        def stamp(match):
            rel = match.group(1).split('"', 1)[1].lstrip("/")
            if rel == "config.js":
                # It is generated, so version it by the value it carries.
                return f"{match.group(1)}?v={self.server.kdf_iterations}{match.group(2)}"
            try:
                stat = (root / rel).stat()
            except OSError:
                return match.group(0)
            ver = js_version if rel == "app.js" else f"{stat.st_mtime_ns:x}-{stat.st_size:x}"
            return f"{match.group(1)}?v={ver}{match.group(2)}"

        return self.ASSET_VERSION_RE.sub(stamp, data.decode("utf-8")).encode("utf-8")

    def serve_static(self, path: str) -> None:
        # Keep one URL per document. /faq.html and /index.html resolve to the
        # same bytes as /faq and /, so send the duplicate to the clean URL
        # instead of letting both get indexed. A trailing slash (/faq/) goes the
        # same way. Extra leading slashes are dropped: "//faq" in a Location
        # header would mean a host called "faq", not a path.
        if path != "/" and path != "/404.html" and path.endswith((".html", "/")):
            clean = "/" + path.strip("/").removesuffix(".html")
            if clean == "/index":
                clean = "/"
            if self.read_static(clean) is not None:
                query = self.path.split("?", 1)[1] if "?" in self.path else ""
                self.send_response(301)
                self.send_header("location", clean + (f"?{query}" if query else ""))
                self.send_header("content-length", "0")
                self.send_header("cache-control", "public, max-age=3600")
                self.end_headers()
                return
        target = self.read_static(path)
        status = 200
        if target is None:
            # A missing asset should not turn into an HTML page, but a missing
            # document gets the styled 404 with a real 404 status code.
            if Path(path).suffix:
                raise ApiError(404, "Not found.")
            target = self.read_static("/404.html")
            if target is None:
                raise ApiError(404, "Not found.")
            status = 404
        stat = target.stat()
        data = target.read_bytes()
        if target.suffix == ".html":
            data = self.version_assets(data, target.parent)
        elif target.suffix == ".js":
            # A module must never be cached under a URL that outlives its
            # imports: stamp each local import with that file's own version.
            data = self.version_module_imports(data, target.parent)
        ctype = {
            ".html": "text/html; charset=utf-8",
            ".js": "text/javascript; charset=utf-8",
            ".css": "text/css; charset=utf-8",
            ".json": "application/json",
            ".svg": "image/svg+xml",
            ".png": "image/png",
            ".ico": "image/x-icon",
            ".webp": "image/webp",
            ".txt": "text/plain; charset=utf-8",
            ".xml": "application/xml",
            ".webmanifest": "application/manifest+json",
        }.get(target.suffix, "application/octet-stream")
        etag = (f'"{hashlib.sha256(data).hexdigest()[:16]}"'
                if target.suffix in (".html", ".js")
                else f'"{stat.st_mtime_ns:x}-{stat.st_size:x}"')
        # Documents must revalidate on every load. Versioned assets (?v=) never
        # change under their URL, so they can be cached for a year; that spares
        # phones a round trip per asset on every revisit. Unversioned images get
        # a day, everything else a few minutes with revalidation.
        query = self.path.split("?", 1)[1] if "?" in self.path else ""
        if target.suffix == ".html":
            cache = "no-cache, must-revalidate"
        elif "v=" in query:
            cache = "public, max-age=31536000, immutable"
        elif target.suffix in (".png", ".ico", ".svg", ".webp"):
            cache = "public, max-age=86400"
        else:
            cache = "public, max-age=300, must-revalidate"
        compressible = ctype.startswith("text/") or ctype in (
            "application/json", "application/xml", "application/manifest+json",
            "image/svg+xml",
        )
        inm = self.headers.get("if-none-match", "")
        if status == 200 and (inm.strip() == "*" or etag in {item.strip() for item in inm.split(",")}):
            self.send_response(304)
            self.send_header("etag", etag)
            self.send_header("cache-control", cache)
            if compressible:
                self.send_header("vary", "accept-encoding")
            self.end_headers()
            return
        payload = data
        if (compressible and status == 200 and len(data) >= 512
                and "gzip" in self.headers.get("accept-encoding", "").lower()):
            key = (str(target), etag)
            payload = self.server.gzip_cache.get(key)
            if payload is None:
                payload = gzip.compress(data, 6, mtime=0)
                if len(self.server.gzip_cache) > 128:
                    self.server.gzip_cache.clear()
                self.server.gzip_cache[key] = payload
        self.send_response(status)
        self.send_header("content-type", ctype)
        self.send_header("content-length", str(len(payload)))
        self.send_header("etag", etag)
        self.send_header("cache-control", cache)
        if compressible:
            self.send_header("vary", "accept-encoding")
        if payload is not data:
            self.send_header("content-encoding", "gzip")
        if status == 404:
            self.send_header("x-robots-tag", "noindex")
        self.send_header(
            "content-security-policy",
            "default-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; style-src 'self'; script-src 'self'; "
            "connect-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'none'; "
            "form-action 'none'; frame-ancestors 'none'",
        )
        self.send_header("x-content-type-options", "nosniff")
        self.send_header("referrer-policy", "no-referrer")
        self.send_header("cross-origin-opener-policy", "same-origin")
        self.send_header("permissions-policy", "camera=(), microphone=(), geolocation=()")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(payload)

    def serve_config_js(self) -> None:
        """Tiny script the frontend reads for the PBKDF2 cost. Kept out of the
        HTML so the strict upstream CSP (script-src 'self') still holds."""
        body = f"globalThis.__FOURDOTS_KDF_ITERATIONS = {self.server.kdf_iterations};".encode()
        self.send_response(200)
        self.send_header("content-type", "text/javascript; charset=utf-8")
        self.send_header("content-length", str(len(body)))
        # It only carries the PBKDF2 count, but it must not be cached for hours:
        # a change has to reach browsers within a minute.
        self.send_header("cache-control", "public, max-age=60, must-revalidate")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    # ── routes ──
    def do_GET(self):
        self.dispatch("GET")

    def do_HEAD(self):
        self.dispatch("HEAD")

    def do_POST(self):
        self.dispatch("POST")

    def do_PUT(self):
        self.dispatch("PUT")

    def do_DELETE(self):
        self.dispatch("DELETE")

    def dispatch(self, method: str):
        path = self.path.split("?")[0]
        self._body_consumed = False
        self._body_read = 0
        try:
            if path == "/config.js" and method in ("GET", "HEAD"):
                return self.serve_config_js()
            if path.startswith("/api/"):
                return self.api(method, path)
            if method in ("GET", "HEAD"):
                return self.serve_static(path)
            raise ApiError(405, "Method not allowed.")
        except ApiError as err:
            # A rejected request may still have an unread body. Drain it so the
            # client sees a clean error instead of a reset connection.
            if not self._body_consumed:
                self._drain_body()
            try:
                self.fail(err)
            except (BrokenPipeError, ConnectionResetError):
                pass  # the client left while its error was being written
        except BrokenPipeError:
            pass
        except Exception as err:  # noqa: BLE001
            self.log_message("error: %r", err)
            try:
                self.fail(ApiError(500, "Something went wrong."))
            except Exception:
                pass

    def _drain_body(self) -> None:
        """Read and discard an unread request body so the socket stays sane."""
        length = self.headers.get("content-length")
        if not length or not length.isdigit():
            self.close_connection = True
            return
        remaining = min(int(length) - self._body_read, 256 * 1024 * 1024)
        if remaining <= 0:
            return
        try:
            self.connection.settimeout(10)
            while remaining > 0:
                chunk = self.rfile.read(min(1024 * 1024, remaining))
                if not chunk:
                    break
                remaining -= len(chunk)
        except Exception:
            self.close_connection = True
        finally:
            try:
                self.connection.settimeout(None)
            except Exception:
                pass

    def api(self, method: str, path: str):
        store = self.store
        if path == "/api/config" and method == "GET":
            return self.json(200, {
                "maxBytes": store.max_bytes,
                "partBytes": store.part_bytes,
                "ttls": TTLS,
                "kdfIterations": self.server.kdf_iterations,
            })
        if path == "/api/status" and method == "GET":
            return self.json(200, store.status())
        if path == "/api/speed" and method == "GET":
            return self.json(200, self.speed())

        if path == "/api/drops" and method == "POST":
            wait = store.blocked("create", self.ip)
            if wait:
                raise ApiError(429, "Too many new drops. Try again in a few minutes.",
                               {"retry-after": str(wait)})
            store.hit("create", self.ip)
            length = self.headers.get("content-length")
            raw = self.rfile.read(int(length)) if length and length.isdigit() else b""
            self._body_read += len(raw)
            self._body_consumed = True
            try:
                payload = json.loads(raw or b"{}")
            except json.JSONDecodeError:
                payload = {}
            ttl = payload.get("ttl")
            ttl = int(ttl) if isinstance(ttl, int) and ttl in TTLS else 3600
            info = store.reserve(self.ip, ttl)
            return self.json(201, {
                "code": info["code"],
                "reservation": info["reservation"],
                "pepper": info["pepper"],
                "partBytes": store.part_bytes,
                "tier": info["tier"],
            })

        match = re.fullmatch(r"/api/drops/(\d{4})/parts/(\d{1,2})", path)
        if match and method == "PUT":
            return self.put_part(match.group(1), int(match.group(2)))

        match = re.fullmatch(r"/api/drops/(\d{4})/commit", path)
        if match and method == "POST":
            return self.commit(match.group(1))

        match = re.fullmatch(r"/api/drops/(\d{4})/receipt", path)
        if match and method == "GET":
            # Not counted as a wrong code: the token is far too long to guess, and
            # a sender's page that keeps asking must not use up the shared budget.
            opened = store.receipt(match.group(1), self.headers.get("x-revoke-token", ""))
            if opened is None:
                raise ApiError(404, "That drop is gone.")
            return self.json(200, {"opened": opened})

        match = re.fullmatch(r"/api/drops/(\d{4})", path)
        if match:
            code = match.group(1)
            if method == "GET":
                return self.open_drop(code)
            if method == "DELETE":
                # One answer for "wrong token" and "no such drop": telling them
                # apart would let anyone test which codes are in use.
                if not store.revoke(code, self.headers.get("x-revoke-token", "")):
                    raise ApiError(404, "Nothing to delete. The drop is already gone.")
                self.send_response(204)
                for key, value in SECURITY_HEADERS.items():
                    self.send_header(key, value)
                self.end_headers()
                return None
            raise ApiError(405, "Method not allowed.")

        raise ApiError(404, "Not found.")

    # ── upload one part, streamed to its tier ──
    def speed(self) -> dict:
        """What this server can take in and give out, in Mb/s, and whether it is busy.

        From the daily measurement: the slower of its connection and its storage.
        Empty when it was never measured.
        """
        try:
            measured = json.loads(
                (Path(self.server.public_dir) / "network-speed.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}

        def slowest(link: str, storage: str) -> float | None:
            rates = [measured.get(link), (measured.get(storage) or 0) * 8]
            rates = [rate for rate in rates if isinstance(rate, (int, float)) and rate > 0]
            return round(min(rates), 1) if rates else None

        receive = {TIER_RAM: slowest("downloadMbps", "ramWriteMBps"),
                   TIER_SSD: slowest("downloadMbps", "ssdWriteMBps")}
        send = slowest("uploadMbps", "ssdReadMBps")
        traffic = self.server.traffic
        return {
            "receiveMbps": receive,
            "sendMbps": send,
            "receiveBusy": traffic.busy("receive", receive[TIER_SSD] or float("inf")),
            "sendBusy": traffic.busy("send", send or float("inf")),
        }

    def put_part(self, code: str, index: int) -> None:
        store = self.store
        token_value = self.headers.get("x-reservation", "")
        reservation = store.reservation(code, token_value)
        if not reservation:
            raise ApiError(409, "That code reservation expired. Please try again.")
        length = self.headers.get("content-length")
        length = int(length) if length and length.isdigit() else 0
        if length <= 0:
            raise ApiError(411, "Content-Length is required.")
        if length > store.part_bytes:
            raise ApiError(413, "That part is too large.")

        # The tier was chosen when the code was reserved. Re-check it now: RAM
        # may have run out in the meantime.
        tier = store.tier_for_ttl(reservation.get("ttl") or 3600)
        with store.lock:
            row = store.db.execute("SELECT tier FROM drops WHERE code=?", (code,)).fetchone()
            if row and row[0] == TIER_RAM and tier == TIER_SSD:
                store.db.execute("UPDATE drops SET tier=? WHERE code=?", (TIER_SSD, code))
                store.db.commit()
            elif row:
                tier = row[0]

        if not store.has_room(tier, length):
            raise ApiError(507, "Storage is full right now. Try again later.")

        name = f"{code}-{index}-{secrets.token_hex(8)}.bin"
        target = store.tier_dir(tier) / name
        remaining = length
        written = 0
        head = b""
        try:
            with open(target, "wb", buffering=1024 * 256) as fh:
                while remaining > 0:
                    asked = time.monotonic()
                    chunk = self.rfile.read(min(1024 * 1024, remaining))
                    arrived = time.monotonic()
                    if not chunk:
                        raise ApiError(400, "The upload was cut short.")
                    if len(head) < 4:
                        head += chunk[: 4 - len(head)]
                    written += len(chunk)
                    fh.write(chunk)
                    self.server.traffic.add("receive", len(chunk), arrived - asked,
                                            time.monotonic() - arrived)
                    remaining -= len(chunk)
                    self._body_read += len(chunk)
                flushed = time.monotonic()
                fh.flush()
                os.fsync(fh.fileno())
                self.server.traffic.add("receive", 0, 0.0, time.monotonic() - flushed)
            self._body_consumed = True
        except ApiError:
            target.unlink(missing_ok=True)
            raise
        except Exception:
            target.unlink(missing_ok=True)
            raise

        if index == 0 and head[:4] != MAGIC:
            target.unlink(missing_ok=True)
            raise ApiError(400, "Expected an encrypted drop.")

        store.note_part(code, index, name, written, tier)
        self.json(201, {"ok": True})

    # ── commit the drop ──
    def commit(self, code: str) -> None:
        store = self.store
        reservation = store.reservation(code, self.headers.get("x-reservation", ""))
        if not reservation:
            raise ApiError(409, "That code reservation expired. Please try again.")
        length = self.headers.get("content-length")
        body = self.rfile.read(int(length)) if length and length.isdigit() else b""
        self._body_read += len(body)
        self._body_consumed = True
        try:
            payload = json.loads(body or b"{}")
        except json.JSONDecodeError:
            raise ApiError(400, "Bad request.")
        ttl = int(payload.get("ttl", 0))
        if ttl not in TTLS:
            raise ApiError(400, "Unsupported expiry.")
        parts = int(payload.get("parts", 0))
        if parts < 1 or parts > 64:
            raise ApiError(400, "Invalid part count.")
        result = store.commit(code, ttl, payload.get("burn") is True, parts)
        self.json(201, result)

    # ── download: stream the parts back to back ──
    def _wrong_code(self, store: Store, ip: str) -> None:
        """Count a wrong guess, then answer 404 unless a limit says wait."""
        wait = store.miss(ip)
        if wait:
            raise ApiError(429, "Too many wrong codes. Try again in a few minutes.",
                           {"retry-after": str(wait)})
        raise ApiError(404, "No drop matches that code. It may have expired or already been opened.")

    def open_drop(self, code: str) -> None:
        store = self.store
        ip = self.ip
        wait = store.blocked("miss", ip)
        if wait:
            raise ApiError(429, "Too many wrong codes. Try again later.",
                           {"retry-after": str(wait)})

        row = store.drop(code)
        if not row:
            self._wrong_code(store, ip)
        _, pepper, parts_json, tier, ttl, burn, expires_at, revoke_hash, committed, _ = row
        if not committed:
            self._wrong_code(store, ip)
        if expires_at and expires_at < int(time.time() * 1000):
            store.delete(code)
            self._wrong_code(store, ip)
        if burn and not store.claim_burn(code):
            self._wrong_code(store, ip)

        parts = store._parts(parts_json)
        ordered = [parts[str(i)] for i in range(len(parts)) if str(i) in parts]
        total = sum(int(part.get("size", 0)) for part in ordered)

        delivered = 0
        try:
            self.send_response(200)
            self.send_header("content-type", "application/octet-stream")
            self.send_header("content-length", str(total))
            self.send_header("x-drop-pepper", pepper)
            self.send_header("x-drop-burn", "1" if burn else "0")
            self.send_header("x-drop-expires-at", str(expires_at or 0))
            self.send_header("x-drop-tier", tier or TIER_SSD)
            for key, value in SECURITY_HEADERS.items():
                self.send_header(key, value)
            self.end_headers()
            for part in ordered:
                path = store.tier_dir(part.get("tier", TIER_SSD)) / part["name"]
                with open(path, "rb") as fh:
                    while True:
                        asked = time.monotonic()
                        chunk = fh.read(256 * 1024)
                        if not chunk:
                            break
                        loaded = time.monotonic()
                        self.wfile.write(chunk)
                        self.server.traffic.add("send", len(chunk), time.monotonic() - loaded,
                                                loaded - asked)
                        delivered += len(chunk)
        except (BrokenPipeError, ConnectionResetError):
            pass
        finally:
            # A burn drop only disappears once the whole payload was sent; a
            # half-finished download leaves it in place to try again.
            if burn:
                store.finish_burn(code, revoke_hash, delivered == total)
            elif delivered == total:
                store.mark_opened(code)


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    # Compressed bodies keyed by (path, etag): static text is requested often
    # and gzipping it on every request would only burn CPU on a small host.
    gzip_cache: dict = {}

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.traffic = Traffic()


def sweeper(store: Store, stop: threading.Event, interval: int) -> None:
    while not stop.wait(interval):
        try:
            store.sweep()
        except Exception as exc:  # noqa: BLE001
            sys.stderr.write(f"sweep error: {exc!r}\n")


def main():
    parser = argparse.ArgumentParser(description="Self-hosted 4dots-compatible drop server")
    parser.add_argument("--host", default=os.environ.get("FOURDOTS_HOST", "0.0.0.0"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("FOURDOTS_PORT", "8080")))
    parser.add_argument("--data", default=os.environ.get("FOURDOTS_DATA", "/data"))
    parser.add_argument("--public", default=os.environ.get("FOURDOTS_PUBLIC", "/app/public"))
    parser.add_argument("--max-mb", type=int, default=int(os.environ.get("FOURDOTS_MAX_MB", "1024")))
    parser.add_argument("--part-mb", type=int, default=int(os.environ.get("FOURDOTS_PART_MB", "64")))
    parser.add_argument("--ram-dir", default=os.environ.get("FOURDOTS_RAM_DIR", "/ram"))
    parser.add_argument("--ssd-dir", default=os.environ.get("FOURDOTS_SSD_DIR", ""))
    parser.add_argument("--ram-min-mb", type=int,
                        default=int(os.environ.get("FOURDOTS_RAM_MIN_MB", "2048")))
    parser.add_argument("--ram-max-mb", type=int,
                        default=int(os.environ.get("FOURDOTS_RAM_MAX_MB", "0")))
    parser.add_argument("--ram-min-free-mb", type=int,
                        default=int(os.environ.get("FOURDOTS_RAM_MIN_FREE_MB", "64")))
    parser.add_argument("--sweep-seconds", type=int,
                        default=int(os.environ.get("FOURDOTS_SWEEP_SECONDS", "15")))
    parser.add_argument("--orphan-grace-seconds", type=int,
                        default=int(os.environ.get("FOURDOTS_ORPHAN_GRACE_SECONDS", "21600")))
    parser.add_argument("--disk-min-free-mb", type=int,
                        default=int(os.environ.get("FOURDOTS_DISK_MIN_FREE_MB", "1024")))
    parser.add_argument("--miss-burst", type=int,
                        default=int(os.environ.get("FOURDOTS_MISS_BURST", str(DEFAULT_MISS_BURST))))
    parser.add_argument("--miss-refill-per-min", type=float,
                        default=float(os.environ.get("FOURDOTS_MISS_REFILL_PER_MIN",
                                                     str(DEFAULT_MISS_REFILL_PER_MIN))))
    parser.add_argument("--trusted-proxies",
                        default=os.environ.get("FOURDOTS_TRUSTED_PROXIES"))
    args = parser.parse_args()

    if args.trusted_proxies is None:
        trusted_proxies = DEFAULT_TRUSTED_PROXIES
    elif args.trusted_proxies.strip().lower() in ("", "none", "off", "false", "0"):
        trusted_proxies = ()
    else:
        trusted_proxies = parse_networks(args.trusted_proxies)

    root = Path(args.data)
    root.mkdir(parents=True, exist_ok=True)
    ssd_dir = Path(args.ssd_dir) if args.ssd_dir else (root / "drops")
    ram_dir = Path(args.ram_dir)

    total_mem = mem_total_bytes()
    ram_max = args.ram_max_mb * 1024 * 1024
    if not ram_max and total_mem:
        ram_max = int(total_mem * 0.4)  # never let the RAM tier eat the machine

    store = Store(root, args.max_mb * 1024 * 1024, args.part_mb * 1024 * 1024,
                  ram_dir, ssd_dir, args.ram_min_mb * 1024 * 1024, ram_max,
                  args.ram_min_free_mb * 1024 * 1024, args.orphan_grace_seconds,
                  args.miss_burst, args.miss_refill_per_min,
                  args.disk_min_free_mb * 1024 * 1024)

    server = Server((args.host, args.port), Handler)
    server.store = store
    server.public_dir = args.public
    server.trusted_proxies = trusted_proxies
    server.kdf_iterations = int(os.environ.get("FOURDOTS_KDF_ITERATIONS", "600000"))

    stop = threading.Event()
    threading.Thread(target=sweeper, args=(store, stop, args.sweep_seconds), daemon=True).start()

    print(f"4dots self-host listening on http://{args.host}:{args.port}", flush=True)
    print(f"  data dir    : {root}", flush=True)
    print(f"  public dir  : {args.public}", flush=True)
    print(f"  RAM tier    : {ram_dir} (tmpfs: {fstype_for(ram_dir) == 'tmpfs'}, "
          f"needs >= {args.ram_min_mb} MB free memory, cap {ram_max // (1024*1024)} MB)", flush=True)
    print(f"  SSD tier    : {ssd_dir}", flush=True)
    print(f"  orphan grace: {args.orphan_grace_seconds}s", flush=True)
    print(f"  wrong-code  : {LIMITS['miss'][0]}/{LIMITS['miss'][1]}s per IP, "
          f"global bucket {args.miss_burst} burst / {args.miss_refill_per_min:g} per minute",
          flush=True)
    print(f"  trusted proxy: {len(trusted_proxies)} network(s)", flush=True)
    print(f"  max {args.max_mb} MB per drop, parts of {args.part_mb} MB, "
          f"PBKDF2 {server.kdf_iterations} rounds", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        stop.set()


if __name__ == "__main__":
    main()
