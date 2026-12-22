// Let Vite restart both dev servers when the shared UI package exports change.
import '../packages/ui/package.json' with { type: 'json' };
import basicSsl from '@vitejs/plugin-basic-ssl';
import vue from '@vitejs/plugin-vue';
import { fileURLToPath } from 'node:url';
import { defineConfig, preview, type ProxyOptions } from 'vite';

export function apiProxy(target: string): Record<string, ProxyOptions> {
  return {
    '/api/v1': {
      target,
      configure(proxy) {
        proxy.on('proxyRes', (upstream, _request, downstream) => {
          if (upstream.headers['content-type']?.startsWith('text/event-stream')) {
            // HTTP/2 可能在鉴权返回前已关闭，届时不会再有第二次 close。
            if (downstream.writableFinished) upstream.destroy();
            else downstream.once('close', () => { if (!upstream.complete) upstream.destroy(); });
          }
        });
      },
    },
  };
}

export function previewSite(app: 'web' | 'admin', target: string, port = 0) {
  const root = fileURLToPath(new URL('../apps/' + app + '/', import.meta.url));
  return preview({ root, preview: { port, strictPort: port !== 0, host: '127.0.0.1', proxy: apiProxy(target) } });
}

export function frontend(port: number) {
  return defineConfig(({ isPreview }) => ({
    plugins: [
      vue(),
      (isPreview || process.env.HY_LOCAL_HTTPS === '1') && basicSsl(),
    ],
    server: {
      host: 'localhost',
      port,
      strictPort: true,
      proxy: apiProxy('http://127.0.0.1:3000'),
    },
  }));
}
