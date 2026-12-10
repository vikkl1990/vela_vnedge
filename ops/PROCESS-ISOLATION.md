# Isolated API operations

Render `ops/systemd/vnedge-api.service.in` with the pinned runtime path. Install it
alongside the existing execution unit, and install `vnedge.api-isolation.conf`
as a `vnedge.service.d` drop-in. The drop-in changes process topology only;
`data/config.json` must not be edited. Keep the API in a separate systemd cgroup.
It must not have `PartOf`, `BindsTo`, or a restart hook targeting execution.

The first execution start copies existing authentication identities and sessions
to `data/auth.db`, checkpoints/fsyncs it and publishes `auth-migration.json`
atomically. Start/restart execution first, then the API. Nginx stays on localhost
8787. The private engine socket is `data/engine-control.sock` (0600).

`/api/health` exposes mirror freshness, execution generation, and candle-window
seed progress. Other runtime reads return 503 when the engine mirror is stale;
a disconnected API is never a reason to stop execution. A slow consumer loses
only its reporting mirror. Depth remains unavailable until actual new verified
checkpoints arrive. Do not relabel buffered depth or reconstructed candles as
fresh execution observations.

The API process runs no scanner workers, with one exception (decision 361):
`GET /api/chart/script-lifecycle` replays an author script read-only in one
disposable Pine worker process inside the API cgroup. It is started on demand,
capped at a 384 MB heap, runs one replay at a time, stops after 120 s idle or
when the API closes, and never uses the engine's pool. Its memory counts against
`vnedge-api.service` (`MemoryHigh`/`MemoryMax`); measure one replay on the VM
before relying on it, and raise those limits in the unit, not the worker cap.

Backups are a bundle: `vnedge-<stamp>.db`, `vnedge-<stamp>.auth.db`, and
`vnedge-<stamp>.auth-migration.json`. Restore all three with both services stopped.
An unfinished migration or missing migrated auth file requires verification/recovery, never deleting the marker to
reopen first-admin setup. Preserve the newest financial journal on code rollback.
To roll back to pre-isolation code, stop both services, transactionally copy the
current users/sessions/share_links from auth.db back into the existing financial
journal, remove only the isolation drop-in, and disable vnedge-api before starting
the old combined service. Do not restore an old journal over subsequent trades.

Test the exact staged build first, including `server/test/process-isolation.test.ts`.
During production verification use bounded dashboard traffic and the ordinary
scan burst. Never suspend or kill the execution service as a load-test technique.
