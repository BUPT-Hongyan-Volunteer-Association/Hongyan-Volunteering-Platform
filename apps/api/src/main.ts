import { createApp } from './app.js';

const { localServices } = await import(import.meta.resolve('../scripts/local.ts'));
const { api } = localServices();
const app = await createApp();
app.enableShutdownHooks();
await app.listen(api.port, api.host);
