import { parentPort, workerData } from 'node:worker_threads';
import { Db } from '../db.ts';
import { dailyReport, dailyText } from '../analytics/daily.ts';
const db = new Db(workerData.file, { readOnly: true });
try {
  parentPort!.postMessage({ text: dailyText(dailyReport(db, workerData.initialEquity, 8, workerData.now)) });
} catch {
  parentPort!.postMessage({ error: true });
} finally {
  db.db.close();
}
