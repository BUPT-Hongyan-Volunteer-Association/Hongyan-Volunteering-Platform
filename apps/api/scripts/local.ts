// 仅传递本机监听地址。数据库连接和体验凭证仍由各自的入口加载。
export const loopback = '127.0.0.1';
export const apiPath = '/api/v1';

export function localServices(trial = false, env = process.env) {
  const host = env.HY_LOCAL_HOST;
  if (host !== undefined && ![loopback, 'localhost', '::1'].includes(host))
    throw Error('HY_LOCAL_HOST 仅支持本机回环地址');
  function service(key: string, fallback: number, hostname = loopback, https = false) {
    const port = Number(env[key] ?? fallback);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error(key + ' 须为 1–65535 的端口号');
    const address = host ?? hostname;
    const url = new URL((https ? 'https://' : 'http://') + (address === '::1' ? '[::1]' : address));
    url.port = String(port);
    return { host: address, port, url };
  }
  const siteHost = trial ? loopback : 'localhost';
  const https = trial || env.HY_LOCAL_HTTPS === '1';
  return {
    api: service('PORT', trial ? 3100 : 3000),
    web: service('HY_WEB_PORT', trial ? 4173 : 5173, siteHost, https),
    admin: service('HY_ADMIN_PORT', trial ? 4174 : 5174, siteHost, https),
    demo: service('DEMO_LAUNCHER_PORT', 5180),
  };
}

if (import.meta.main) {
  const { api, web, admin, demo } = localServices();
  console.log(api.port, new URL(apiPath + '/auth/csrf', api.url).href,
    web.port, web.url.href, admin.port, admin.url.href, demo.port, demo.url.href);
}
