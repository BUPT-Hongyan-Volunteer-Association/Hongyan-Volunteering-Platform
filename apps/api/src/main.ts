import { createApp } from './app.js';
import { localServices } from './local.js';

const { api } = localServices();
const app = await createApp();
app.enableShutdownHooks();
await app.listen(api.port, api.host);
