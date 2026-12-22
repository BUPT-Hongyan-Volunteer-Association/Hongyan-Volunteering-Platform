// Let Vite restart both dev servers when the shared UI package exports change.
import '../packages/ui/package.json' with { type: 'json' };
import { apiPath } from '../packages/contracts/src/generated/fields.gen.ts';
import { localServices, loopback } from '../apps/api/src/local.ts';
import basicSsl from '@vitejs/plugin-basic-ssl';
import vue from '@vitejs/plugin-vue';
import { fileURLToPath } from 'node:url';
import { defineConfig, preview, type ProxyOptions } from 'vite';

export function apiProxy(target: string): Record<string, ProxyOptions> {
  return {
    [apiPath]: {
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

export function previewSite(app: 'web' | 'admin', target: string, { host, port } = { host: loopback, port: 0 }) {
  const root = fileURLToPath(new URL('../apps/' + app + '/', import.meta.url));
  return preview({ root, preview: { port, strictPort: port !== 0, host, proxy: apiProxy(target) } });
}

export function frontend(app: 'web' | 'admin') {
  const services = localServices();
  const { host, port, url } = services[app];
  return defineConfig(({ isPreview }) => ({
    plugins: [vue(), (isPreview || url.protocol === 'https:') && basicSsl()],
    server: { host, port, strictPort: true, proxy: apiProxy(services.api.url.origin) },
  }));
}
