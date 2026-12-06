// Entry point executed inside Electron's utilityProcess.fork().
// Runs the Quokka daemon on Electron's bundled Node 24 runtime (node:sqlite included) without
// requiring ELECTRON_RUN_AS_NODE, keeping SQLite sync I/O off the Electron main/UI event loop.
import { startDaemon, type Daemon } from '@quokka/daemon/daemon';
import { defaultStateDir } from '@quokka/daemon/state';
import type { DaemonToParentMessage, ParentToDaemonMessage } from './daemon-protocol.ts';

interface ParentPortLike {
  postMessage(message: DaemonToParentMessage): void;
  on(event: 'message', listener: (ev: { data: unknown }) => void): void;
}

const parentPort = (process as unknown as { parentPort?: ParentPortLike }).parentPort;

function send(message: DaemonToParentMessage): void {
  parentPort?.postMessage(message);
}

async function run(): Promise<void> {
  const stateDir = process.env['QUOKKA_STATE_DIR']?.trim() || defaultStateDir();
  const portRaw = process.env['QUOKKA_PORT']?.trim();
  const port = portRaw !== undefined && /^\d+$/.test(portRaw) ? Number(portRaw) : 4747;
  const webRoot = process.env['QUOKKA_WEB_ROOT']?.trim() || undefined;
  const catalogPath = process.env['QUOKKA_CATALOG_PATH']?.trim() || undefined;

  let daemon: Daemon | undefined;
  let stopping: Promise<void> | undefined;

  const stop = () =>
    (stopping ??= (async () => {
      if (daemon) {
        await daemon.stop();
      }
      send({ type: 'stopped' });
      process.exit(0);
    })());

  parentPort?.on('message', (event) => {
    const msg = event.data as Partial<ParentToDaemonMessage> | undefined;
    if (msg?.type === 'stop') void stop();
  });

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => void stop());
  }

  daemon = await startDaemon({
    stateDir,
    port,
    ...(webRoot ? { webRoot } : {}),
    ...(catalogPath ? { catalogPath } : {}),
  });

  const actualPort = Number(new URL(daemon.url).port);
  send({
    type: 'ready',
    url: daemon.url,
    signInUrl: daemon.signInUrl(),
    port: actualPort,
  });

  await daemon.stopped;
  send({ type: 'stopped' });
  process.exit(0);
}

run().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  send({ type: 'error', message });
  console.error('[quokka-daemon]', err);
  process.exit(1);
});
