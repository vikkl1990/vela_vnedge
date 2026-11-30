import fs from 'node:fs';
import net from 'node:net';
/** Never unlink another running execution process's private listener. */
export async function prepareControlSocket(file: string): Promise<void> {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch (e: any) {
    if (e.code === 'ENOENT') return;
    throw e;
  }
  if (!stat.isSocket() || stat.isSymbolicLink()) throw Error('control socket path is not a socket');
  await new Promise<void>((resolve, reject) => {
    const socket = net.connect(file);
    socket.setTimeout(1000);
    socket.once('connect', () => {
      socket.destroy();
      reject(Error('execution control socket already active'));
    });
    socket.once('timeout', () => {
      socket.destroy();
      reject(Error('execution control socket ownership could not be verified'));
    });
    socket.once('error', (e: any) => {
      if (!['ECONNREFUSED', 'ENOENT'].includes(e.code)) {
        reject(e);
        return;
      }
      const current = fs.lstatSync(file, { throwIfNoEntry: false });
      if (current && (current.ino !== stat.ino || current.dev !== stat.dev)) {
        reject(Error('control socket changed during recovery'));
        return;
      }
      fs.rmSync(file, { force: true });
      resolve();
    });
  });
}
