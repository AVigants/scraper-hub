import type { AddressInfo } from 'node:net';
import { createApp } from './app.js';
import { config } from './config.js';

const { port, bind } = config();
const app = await createApp();
await app.listen(port, bind);
const addr = app.getHttpServer().address() as AddressInfo;
console.log(`scraperhub hub listening on http://${addr.address}:${addr.port}`);
