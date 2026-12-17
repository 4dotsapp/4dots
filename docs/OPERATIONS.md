# Operations

A short runbook for a self-hosted 4dots instance: how to deploy it, what to
watch, and how to get back to a known-good state. It assumes Docker Compose and
a checkout of this repository.

## Layout

| Path | Purpose |
|---|---|
| `compose.yaml` | The whole deployment: one app container, one tmpfs tier. |
| `.env` | Host paths and ports. Local only; never commit it. |
| `FOURDOTS_DATA_DIR` | Host directory mounted at `/data`: `state.db` and the 24-hour drops. |
| `/ram` in the container | tmpfs for 10-minute and 1-hour drops. Lost on restart by design. |
| `public/network-speed.json` | Last status-page measurement. Generated, ignored by git. |

The app listens on `8080` inside the container and publishes nothing. The `gate`
service publishes `443` with the certificate in `FOURDOTS_TLS_DIR` and passes
requests on. Cloudflare must be in Full (strict) mode; see
[SELF-HOSTING.md](SELF-HOSTING.md#tls-between-cloudflare-and-the-server).

## First deploy

```sh
cp .env.example .env
docker compose up -d --build
docker compose ps      # fourdots should say "healthy"
```

Put the published port behind your proxy, point the public hostname at the
proxy, and check `https://your-host/` and `https://your-host/status`.

## Upgrades

```sh
git pull
docker compose up -d --build
docker compose ps
curl -fsS https://your-host/api/status
```

A rebuild restarts the container and therefore clears the RAM tier. Codes for
10-minute and 1-hour drops stop working; 24-hour drops survive in
`FOURDOTS_DATA_DIR`. If that matters, upgrade outside a busy window.

The image is built from `server.py` and `public/`. There is no separate
migration step: `Store.__init__` in `server.py` applies the small schema
upgrades on startup, and `state.db` is forward-compatible.

## Logs and health

```sh
docker compose logs -f --tail=200 fourdots   # request and sweep logs
docker stats --no-stream 4dots               # memory and CPU
docker exec 4dots df -h /ram /data           # tier capacity
curl -fsS https://your-host/api/status | python3 -m json.tool
```

`/api/status` reports only reachability, tier state and drop counts. It never
reads a drop, so it is safe to expose through the same proxy as the app.

Watch for `sweep error` lines. They mean the expiry or tier-migration loop hit
an I/O problem; the app keeps serving, but stale drops may linger until the
next successful sweep.

## Backup and restore

Only the 24-hour tier is durable. A consistent copy needs the container stopped
so SQLite is not written mid-copy:

```sh
# use the FOURDOTS_DATA_DIR value from .env
DATA_DIR=./data
docker compose stop
tar -C "$DATA_DIR" -czf 4dots-backup-$(date +%F).tar.gz state.db drops
docker compose start
```

Restore by stopping the container, unpacking the archive over `DATA_DIR`, and
starting it again. RAM-tier drops are not in the backup and cannot be
recovered.

## Status-page measurements

`ops/update-network-speed.py` writes the download/upload rates and sequential
RAM/SSD read/write rates shown on `/status`. It runs a Speedtest (Ookla CLI when
present, `speedtest-cli` otherwise) and a 32 MiB temporary file per tier, then
copies a small JSON snapshot into the running container. Addresses, ISP and
test-server details are discarded.

The same snapshot feeds `/api/speed`, which the page reads during a transfer to
say whether the visitor's connection or the server is the slower side. Without a
snapshot the page shows only the visitor's own rate.

The included systemd units run it once a day:

```sh
sudo cp deploy/systemd/4dots-network-speed.* /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now 4dots-network-speed.timer
systemctl list-timers 4dots-network-speed.timer
```

The service assumes the checkout is at `/opt/4dots` and runs as root so it can
call `docker`. Edit `WorkingDirectory` and `ExecStart` in the unit if your paths
differ, or drop the service to a user that belongs to the `docker` group. The
timer is deliberately spread over a few minutes so a fleet of instances does
not hit the same Speedtest server at once. The script is optional; without it
the status page simply omits the measured rates.

## Incident checklist

1. `docker compose ps` — is the container up and healthy?
2. `docker compose logs --tail=200` — look for `sweep error`, tracebacks, or a
   restart loop.
3. `curl -fsS https://your-host/api/status` — does the app answer?
4. If local is healthy but the public host is not, check the proxy or tunnel
   first; the app is the same process either way.
5. If `state.db` is corrupt, stop the container and restore the last backup.
   Without a backup, delete `state.db` to start clean: all stored drops are
   lost, but the service comes back.
6. A full disk usually means old 24-hour drops or orphaned parts. Let the
   sweeper run; if it cannot keep up, increase `FOURDOTS_SWEEP_SECONDS`
   temporarily or clear `drops/` after stopping the container.
