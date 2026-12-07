// Shared Vite SSR module loader for @quokka/web tests.
// Avoids booting Tailwind and spinning up a fresh Vite dev server per test file, and reuses the
// loaded module graph (including @phosphor-icons/react and @base-ui/react) across the process.
import { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { createServer, type ViteDevServer } from 'vite';

const webRoot = fileURLToPath(new URL('..', import.meta.url));

let serverPromise: Promise<ViteDevServer> | undefined;

function getSharedServer(): Promise<ViteDevServer> {
  if (!serverPromise) {
    serverPromise = createServer({
      root: webRoot,
      configFile: false,
      plugins: [react()],
      server: { middlewareMode: true, hmr: false, ws: false, watch: null },
      optimizeDeps: { noDiscovery: true },
      logLevel: 'error',
    });
  }
  return serverPromise;
}

after(async () => {
  if (!serverPromise) return;
  const pending = serverPromise;
  serverPromise = undefined;
  const server = await pending;
  await server.close();
});

export async function loadWebModule<T>(specifier: string): Promise<T> {
  const server = await getSharedServer();
  return (await server.ssrLoadModule(specifier)) as T;
}
