#!/usr/bin/env python3
"""Regression test for the wrong-code abuse controls.

Starts its own server twice: once with a tiny global bucket to prove that a
distributed sweep is capped and that correct codes still open, and once with
proxy headers disabled to prove that a client cannot choose its own IP.
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

SERVER = Path(__file__).resolve().parent / "server.py"
ok = True


def check(label, condition, detail=""):
    global ok
    ok = ok and bool(condition)
    print(f"  [{'PASS' if condition else 'FAIL'}] {label} {detail}")


def call(base, path, data=None, method=None, headers=None):
    h = {"user-agent": "4dots-abuse-test"}
    h.update(headers or {})
    body = None if data is None else (data if isinstance(data, bytes) else json.dumps(data).encode())
    req = urllib.request.Request(base + path, data=body, method=method, headers=h)
    try:
        with urllib.request.urlopen(req, timeout=15) as res:
            return res.status, res.read(), dict(res.headers)
    except urllib.error.HTTPError as err:
        return err.code, err.read(), dict(err.headers)


def start(port, extra_env):
    root = Path(tempfile.mkdtemp(prefix=f"4dots-abuse-{port}-"))
    ram = Path(f"/dev/shm/4dots-abuse-{port}")
    if ram.exists():
        shutil.rmtree(ram)
    ram.mkdir(parents=True)
    (root / "drops").mkdir()
    env = dict(os.environ,
               FOURDOTS_DATA=str(root), FOURDOTS_PUBLIC=str(SERVER.parent / "public"),
               FOURDOTS_PORT=str(port), FOURDOTS_RAM_DIR=str(ram),
               FOURDOTS_SSD_DIR=str(root / "drops"), FOURDOTS_RAM_MIN_MB="1",
               FOURDOTS_RAM_MIN_FREE_MB="1", FOURDOTS_RAM_MAX_MB="32",
               FOURDOTS_SWEEP_SECONDS="1", **extra_env)
    log = open(root / "server.log", "wb")
    proc = subprocess.Popen([sys.executable, str(SERVER)], env=env,
                            stdout=log, stderr=subprocess.STDOUT)
    base = f"http://127.0.0.1:{port}"
    for _ in range(60):
        time.sleep(0.1)
        try:
            if call(base, "/api/config")[0] == 200:
                return proc, base, root, log
        except Exception:
            continue
    proc.kill()
    raise RuntimeError("server did not start")


def stop(proc, log):
    proc.terminate()
    try:
        proc.wait(timeout=10)
    except subprocess.TimeoutExpired:
        proc.kill()
    log.close()


def make_drop(base, ip):
    st, body, _ = call(base, "/api/drops", {"ttl": 3600}, "POST",
                       {"content-type": "application/json", "x-forwarded-for": ip})
    assert st == 201, (st, body)
    info = json.loads(body)
    st, body, _ = call(base, f"/api/drops/{info['code']}/parts/0", b"NMB2" + b"x" * 64,
                       "PUT", {"content-type": "application/octet-stream",
                               "x-reservation": info["reservation"],
                               "x-forwarded-for": ip})
    assert st == 201, (st, body)
    st, body, _ = call(base, f"/api/drops/{info['code']}/commit",
                       {"ttl": 3600, "burn": False, "parts": 1}, "POST",
                       {"content-type": "application/json",
                        "x-reservation": info["reservation"],
                        "x-forwarded-for": ip})
    assert st == 201, (st, body)
    return info["code"]


print("=== distributed sweep is capped, correct codes still open ===")
proc, base, root, log = start(8194, {
    "FOURDOTS_TRUSTED_PROXIES": "127.0.0.1",
    "FOURDOTS_MISS_BURST": "5",
    "FOURDOTS_MISS_REFILL_PER_MIN": "0.001",
})
try:
    good = make_drop(base, "10.0.0.1")
    # Five different source addresses use up the global bucket.
    statuses = [call(base, "/api/drops/0000", None, "GET",
                     {"x-forwarded-for": f"10.0.1.{i}"})[0] for i in range(1, 6)]
    check("first five wrong codes are 404", statuses == [404] * 5, statuses)
    # A sixth address is fresh per-IP but the global bucket is empty.
    st, body, headers = call(base, "/api/drops/0001", None, "GET",
                             {"x-forwarded-for": "10.0.1.6"})
    check("a fresh IP is stopped by the global bucket", st == 429, (st, body))
    check("the 429 carries retry-after", bool(headers.get("retry-after")), headers.get("retry-after"))
    # A correct code must still open while the bucket is empty.
    st, body, _ = call(base, f"/api/drops/{good}", None, "GET",
                       {"x-forwarded-for": "10.0.1.7"})
    check("a correct code still opens", st == 200 and body == b"NMB2" + b"x" * 64, st)
finally:
    stop(proc, log)

print("\n=== per-IP limit and header spoofing ===")
proc, base, root, log = start(8195, {
    "FOURDOTS_TRUSTED_PROXIES": "none",
    "FOURDOTS_MISS_BURST": "1000",
})
try:
    # X-Forwarded-For is ignored, so every request is the same 127.0.0.1.
    statuses = []
    for i in range(20):
        st, _, _ = call(base, "/api/drops/0000", None, "GET",
                        {"x-forwarded-for": f"10.9.9.{i}"})
        statuses.append(st)
    check("wrong codes are limited per real IP", statuses[:12] == [404] * 12, statuses[:12])
    check("the 13th guess from the same IP is 429", statuses[12] == 429, statuses[12:15])
    check("rotating a spoofed header does not help", statuses.count(429) == 8, statuses)
finally:
    stop(proc, log)

print("\nALL GREEN" if ok else "\nFAILURES ABOVE")
sys.exit(0 if ok else 1)
