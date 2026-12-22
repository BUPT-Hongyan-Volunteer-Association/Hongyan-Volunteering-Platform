import { chromium } from 'playwright-core';

const channels = ['chromium', 'msedge', 'chrome'];

export async function launchBrowser({ headless }) {
  const name = process.env.HY_BROWSER?.trim().toLowerCase() || 'auto';
  if (name !== 'auto' && !channels.includes(name))
    throw new Error('HY_BROWSER 可选 auto、' + channels.join('、'));

  const errors = [];
  for (const channel of name === 'auto' ? channels : [name]) {
    try {
      const browser = await chromium.launch({ headless, channel: channel === 'chromium' ? undefined : channel });
      console.info('已启动浏览器 ' + channel + ' ' + browser.version());
      return browser;
    } catch (error) {
      errors.push(error);
    }
  }
  throw new AggregateError(errors, '无法启动浏览器（' + name + '）。请按 README 安装 Chromium 或选择已安装的 Chrome、Edge');
}
