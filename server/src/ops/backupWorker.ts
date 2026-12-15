import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parentPort, workerData } from 'node:worker_threads';
import { setTimeout as sleep } from 'node:timers/promises';
import { JOB_LIMIT, isPublished, readJournal, type SnapshotRequest } from './backupJob.ts';

// Older engine builds stop the waiting worker at five minutes. A detached job can finish and
// leave its verified receipt for the next scheduler poll even when that waiter is gone.
const request: SnapshotRequest = workerData;
const requestedAt = Date.now();
function launch() {
  return new Promise<number | null>((resolve, reject) => {
    // On the Linux VM the deadline must survive termination of this waiter, even in native SQLite calls.
    const watchdog = process.platform === 'linux' && existsSync('/usr/bin/timeout');
    const job = spawn(
      watchdog ? '/usr/bin/timeout' : process.execPath,
      [
        ...(watchdog ? ['--foreground', '--signal=KILL', String(JOB_LIMIT / 1000), process.execPath] : []),
        '--no-warnings=ExperimentalWarning',
        fileURLToPath(new URL('./backupJob.ts', import.meta.url)),
        JSON.stringify(request),
      ],
      {
        detached: true,
        stdio: 'ignore',
        timeout: watchdog ? 0 : JOB_LIMIT,
        killSignal: 'SIGKILL',
        env: { PATH: process.env.PATH },
      },
    );
    job.once('error', reject);
    job.once('exit', resolve);
  });
}
try {
  const previous = readJournal(request.dir);
  const scheduled = request.reason === undefined || request.reason === 'scheduled';
  if (
    scheduled &&
    previous &&
    !previous.stage &&
    !previous.result &&
    previous.next > Date.now() &&
    (request.due === undefined || previous.due === request.due)
  ) {
    parentPort!.postMessage({ error: 'Snapshot deferred after a failed attempt', retryAt: previous.next });
  } else {
    const code = await launch();
    let status = readJournal(request.dir);
    if (code === 75) {
      // A previous caller timed out while the snapshot child was still active.
      const started = status?.at,
        until = Date.now() + JOB_LIMIT;
      while (status?.stage && status.at === started && Date.now() < until) {
        await sleep(2000);
        status = readJournal(request.dir);
      }
    }
    const joined =
      code === 75 && status && (status.at >= requestedAt || (previous?.stage && previous.at === status.at));
    if ((code === 0 || joined) && status?.result && isPublished(request, status)) {
      parentPort!.postMessage({ result: status.result });
    } else {
      parentPort!.postMessage({ error: status?.error ?? 'Snapshot could not finish', retryAt: status?.next });
    }
  }
} catch {
  parentPort!.postMessage({ error: 'Unable to run the snapshot worker' });
}
