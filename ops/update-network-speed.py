#!/usr/bin/env python3
"""Publish a privacy-minimal Speedtest CLI snapshot to the running app."""
import json
import os
import shutil
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path

SPEEDTEST_CLI = os.environ.get("SPEEDTEST_CLI", "/usr/bin/speedtest-cli")
SPEEDTEST_OOKLA = os.environ.get("SPEEDTEST_OOKLA", "/usr/bin/speedtest")
DOCKER = os.environ.get("DOCKER", shutil.which("docker") or "/usr/bin/docker")
CONTAINER = os.environ.get("FOURDOTS_CONTAINER", "4dots")
CONTAINER_FILE = f"{CONTAINER}:/app/public/network-speed.json"
PUBLIC_SNAPSHOT = Path(os.environ.get(
    "FOURDOTS_PUBLIC_DIR",
    Path(__file__).resolve().parents[1] / "public",
)) / "network-speed.json"
STORAGE_BENCHMARK = r"""
import json
import os
import shutil
import tempfile
import time

SIZE = 32 * 1024 * 1024
BLOCK = os.urandom(1024 * 1024)
MIB = 1024 * 1024


def measure(directory):
    name = None
    try:
        if shutil.disk_usage(directory).free < SIZE * 2:
            return None, None
        if directory == "/ram":
            available = 0
            with open("/proc/meminfo", encoding="ascii") as meminfo:
                for line in meminfo:
                    if line.startswith("MemAvailable:"):
                        available = int(line.split()[1]) * 1024
                        break
            minimum = int(os.environ.get("FOURDOTS_RAM_MIN_MB", "2048")) * MIB
            if available < minimum + 128 * MIB:
                return None, None
            if shutil.disk_usage(directory).free < 96 * MIB:
                return None, None

        fd, name = tempfile.mkstemp(prefix=".4dots-speed-", dir=directory)
        started = time.perf_counter()
        with os.fdopen(fd, "wb") as stream:
            for _ in range(SIZE // len(BLOCK)):
                stream.write(BLOCK)
            stream.flush()
            os.fsync(stream.fileno())
        write_mbps = SIZE / (time.perf_counter() - started) / (1024 * 1024)

        fd = os.open(name, os.O_RDONLY)
        try:
            try:
                os.posix_fadvise(fd, 0, 0, os.POSIX_FADV_DONTNEED)
            except (AttributeError, OSError):
                pass
            started = time.perf_counter()
            while os.read(fd, len(BLOCK)):
                pass
            read_mbps = SIZE / (time.perf_counter() - started) / (1024 * 1024)
        finally:
            os.close(fd)
        return round(read_mbps, 1), round(write_mbps, 1)
    except OSError:
        return None, None
    finally:
        if name:
            try:
                os.unlink(name)
            except OSError:
                pass


ram_read, ram_write = measure("/ram")
ssd_read, ssd_write = measure("/data/drops")
print(json.dumps({
    "ramReadMBps": ram_read,
    "ramWriteMBps": ram_write,
    "ssdReadMBps": ssd_read,
    "ssdWriteMBps": ssd_write,
}))
"""


def speed_rates() -> tuple[float, float]:
    """Return (download, upload) in Mb/s from whichever Speedtest client is installed."""
    if Path(SPEEDTEST_CLI).exists():
        result = subprocess.run(
            [SPEEDTEST_CLI, "--secure", "--json"],
            capture_output=True,
            check=True,
            text=True,
            timeout=180,
        )
        raw = json.loads(result.stdout)
        # speedtest-cli reports bits per second.
        return float(raw["download"]) / 1_000_000, float(raw["upload"]) / 1_000_000

    result = subprocess.run(
        [SPEEDTEST_OOKLA, "--accept-license", "--accept-gdpr", "--format=json"],
        # It crashes without a home directory, and systemd services have none.
        env={"HOME": tempfile.gettempdir(), **os.environ},
        capture_output=True,
        check=True,
        text=True,
        timeout=180,
    )
    raw = json.loads(result.stdout)
    # Ookla's official CLI reports bytes per second.
    return (
        float(raw["download"]["bandwidth"]) * 8 / 1_000_000,
        float(raw["upload"]["bandwidth"]) * 8 / 1_000_000,
    )


def measure() -> dict:
    download_rate, upload_rate = speed_rates()
    download = round(download_rate, 1)
    upload = round(upload_rate, 1)
    if download <= 0 or upload <= 0:
        raise ValueError("Speed test returned a non-positive rate.")
    storage = subprocess.run(
        [DOCKER, "exec", "-i", CONTAINER, "python3", "-"],
        input=STORAGE_BENCHMARK,
        capture_output=True,
        check=True,
        text=True,
        timeout=120,
    )
    disk_rates = json.loads(storage.stdout)
    return {
        "downloadMbps": download,
        "uploadMbps": upload,
        "measuredAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        **disk_rates,
        "storageMeasuredAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
    }


def publish(snapshot: dict) -> None:
    with tempfile.NamedTemporaryFile(
        mode="w", encoding="utf-8", dir=PUBLIC_SNAPSHOT.parent,
        prefix=".network-speed-", suffix=".json", delete=False
    ) as file:
        path = Path(file.name)
        json.dump(snapshot, file, separators=(",", ":"))
        file.write("\n")

    try:
        path.chmod(0o644)
        path.replace(PUBLIC_SNAPSHOT)
        subprocess.run(
            [DOCKER, "cp", str(PUBLIC_SNAPSHOT), CONTAINER_FILE],
            check=True,
            capture_output=True,
            text=True,
            timeout=30,
        )
    finally:
        path.unlink(missing_ok=True)


def main() -> int:
    try:
        snapshot = measure()
        publish(snapshot)
    except Exception as err:
        why = (getattr(err, "stderr", None) or str(err)).strip().splitlines()
        print(f"Network speed measurement failed: {type(err).__name__}: {why[-1] if why else ''}",
              file=sys.stderr)
        return 1

    print(f"Download {snapshot['downloadMbps']:.1f} Mb/s; upload {snapshot['uploadMbps']:.1f} Mb/s")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
