import path from 'path';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig, type Plugin } from 'vite';

import runtimeErrorOverlay from '@replit/vite-plugin-runtime-error-modal';
import { searchYouTube } from './src/lib/youtube';
import { handleYouTubePrefetch, handleYouTubeStream, setSafeCorsHeaders } from './src/lib/youtube-stream';

const rawPort = process.env.PORT || '5173';
const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

const basePath = process.env.BASE_PATH || '/';

function youtubeApiPlugin(): Plugin {
  return {
    name: 'youtube-api-plugin',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (!req.url?.startsWith('/api/youtube/search')) {
          return next();
        }
        try {
          const url = new URL(req.url, 'http://localhost');
          const q = (url.searchParams.get('q') || '').trim();
          const rawLang = (url.searchParams.get('language') || '').trim();
          const language = /^[a-z]{2}$/i.test(rawLang) ? rawLang.toLowerCase() : undefined;
          const rawToken = url.searchParams.get('pageToken') || '';
          const pageToken = rawToken && rawToken.length <= 200 ? rawToken : undefined;

          if (q.length < 2 || q.length > 120) {
            res.statusCode = 400;
            res.setHeader('Content-Type', 'application/json');
            res.setHeader('X-Content-Type-Options', 'nosniff');
            res.end(JSON.stringify({ error: 'Search query must be between 2 and 120 characters' }));
            return;
          }

          const result = await searchYouTube(q, { language, pageToken });
          if (result.items.length > 0) {
            void handleYouTubePrefetch(
              result.items.slice(0, 4).map((item) => item.id),
              2,
            );
          }
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.setHeader('X-Content-Type-Options', 'nosniff');
          res.end(JSON.stringify(result));
        } catch {
          res.statusCode = 500;
          res.setHeader('Content-Type', 'application/json');
          res.setHeader('X-Content-Type-Options', 'nosniff');
          res.end(JSON.stringify({ error: 'YouTube search failed' }));
        }
      });

      server.middlewares.use(async (req, res, next) => {
        if (!req.url?.startsWith('/api/youtube/prefetch')) {
          return next();
        }
        const url = new URL(req.url, 'http://localhost');
        const ids = (url.searchParams.get('ids') || '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        const warmCount = Math.max(0, Math.min(3, Number(url.searchParams.get('warm') || '1') || 0));
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        setSafeCorsHeaders(req, res);
        void handleYouTubePrefetch(ids, warmCount);
        res.end(JSON.stringify({ ok: true, count: Math.min(ids.length, 5) }));
      });

      server.middlewares.use(async (req, res, next) => {
        if (!req.url?.startsWith('/api/youtube/stream')) {
          return next();
        }
        const url = new URL(req.url, 'http://localhost');
        const id = (url.searchParams.get('id') || '').trim();
        if (!id || !/^[\w-]{6,16}$/.test(id)) {
          res.statusCode = 400;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: 'Valid YouTube ID required' }));
          return;
        }
        await handleYouTubeStream(req, res, id);
      });
    },
  };
}

export default defineConfig({
  base: basePath,
  plugins: [
    react(),
    tailwindcss(),
    youtubeApiPlugin(),
    runtimeErrorOverlay(),
    ...(process.env.NODE_ENV !== 'production' &&
    process.env.REPL_ID !== undefined
      ? [
          await import('@replit/vite-plugin-cartographer').then((m) =>
            m.cartographer({
              root: path.resolve(import.meta.dirname, '..'),
            }),
          ),
          await import('@replit/vite-plugin-dev-banner').then((m) =>
            m.devBanner(),
          ),
        ]
      : []),
  ],
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, 'src'),
      '@assets': path.resolve(
        import.meta.dirname,
        '..',
        '..',
        'attached_assets',
      ),
    },
    dedupe: ['react', 'react-dom'],
  },
  root: path.resolve(import.meta.dirname),
  build: {
    outDir: path.resolve(import.meta.dirname, 'dist/public'),
    emptyOutDir: true,
  },
  server: {
    port,
    strictPort: true,
    host: '0.0.0.0',
    allowedHosts: true,
    fs: {
      strict: true,
    },
  },
  preview: {
    port,
    host: '0.0.0.0',
    allowedHosts: true,
  },
});
