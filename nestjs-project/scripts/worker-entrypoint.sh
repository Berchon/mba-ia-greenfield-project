#!/bin/sh
set -u

TS_NODE_BIN="./node_modules/.bin/ts-node"
POLL_INTERVAL_SECONDS="${WORKER_WAIT_INTERVAL_SECONDS:-2}"
SLEEP_PID=""

handle_stop() {
  if [ -n "$SLEEP_PID" ]; then
    kill "$SLEEP_PID" 2>/dev/null || true
  fi
  exit 0
}

trap handle_stop TERM INT

# Remove any stale heartbeat left behind after an abrupt exit (SIGKILL/OOM)
# so the healthcheck cannot report healthy via a reused PID before bootstrap completes.
rm -f /tmp/worker-health

sleep_interruptible() {
  sleep "$POLL_INTERVAL_SECONDS" &
  SLEEP_PID=$!
  wait "$SLEEP_PID" 2>/dev/null || true
  SLEEP_PID=""
}

wait_logged_deps=0
while [ ! -x "$TS_NODE_BIN" ]; do
  if [ "$wait_logged_deps" -eq 0 ]; then
    echo "[video-worker] Waiting for $TS_NODE_BIN (run npm install in nestjs-api)..."
    wait_logged_deps=1
  fi
  sleep_interruptible
done

check_videos_table() {
  node -e '
    try {
      require("dotenv/config");
    } catch {
      // Optional .env file
    }
    const { Client } = require("pg");
    const client = new Client({
      host: process.env.DB_HOST || "db",
      port: Number(process.env.DB_PORT || 5432),
      user: process.env.DB_USERNAME || "streamtube",
      password: process.env.DB_PASSWORD || "streamtube",
      database: process.env.DB_NAME || "streamtube",
      connectionTimeoutMillis: 3000,
    });
    (async () => {
      try {
        await client.connect();
        const result = await client.query(
          "SELECT to_regclass(\x27public.videos\x27) IS NOT NULL AS ready",
        );
        const isReady = Boolean(result.rows[0] && result.rows[0].ready);
        process.exitCode = isReady ? 0 : 1;
      } catch {
        process.exitCode = 1;
      } finally {
        await client.end().catch(() => {});
      }
    })();
  ' >/dev/null 2>&1
}

wait_logged_db=0
while ! check_videos_table; do
  if [ "$wait_logged_db" -eq 0 ]; then
    echo "[video-worker] Waiting for PostgreSQL table public.videos (run migration:run)..."
    wait_logged_db=1
  fi
  sleep_interruptible
done

trap - TERM INT
exec "$TS_NODE_BIN" -r tsconfig-paths/register src/worker.ts
