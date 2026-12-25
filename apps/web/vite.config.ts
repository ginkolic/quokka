// The web app. In development, /api goes to a daemon on its default port; sign in through
// http://localhost:5173/api/session?... (the link `quokka web` prints, with this origin).
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { phosphorWeights } from './phosphor-weights.ts';

// QUOKKA_DEV_DAEMON points the dev proxy at another daemon (the screenshot tests use a free port).
const daemon = process.env.QUOKKA_DEV_DAEMON ?? 'http://127.0.0.1:4747';

export default defineConfig({
  plugins: [phosphorWeights(), react(), tailwindcss()],
  server: {
    proxy: {
      // changeOrigin: the daemon only answers requests addressed to itself.
      // The daemon refuses another origin's POST, so the dev server's own origin is swapped for it.
      '/api': {
        target: daemon,
        changeOrigin: true,
        configure: (proxy) =>
          proxy.on('proxyReq', (req) => {
            if (req.getHeader('origin')) req.setHeader('origin', daemon);
          }),
      },
    },
  },
  build: {
    target: 'es2024',
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: 'vendor-react',
              test: /node_modules[\\/](?:react|react-dom|scheduler)[\\/]/,
              priority: 20,
            },
            {
              name: 'vendor-ui',
              test: /node_modules[\\/](?:@base-ui|@floating-ui)[\\/]/,
              priority: 15,
            },
            {
              name: 'strings-zh',
              test: /packages[\\/]strings[\\/]/,
              priority: 10,
            },
          ],
        },
      },
    },
  },
});
