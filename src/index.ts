
import 'dotenv/config';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { closeBrowser } from './helpers/browser.js';
import { installHostOverrides } from './helpers/hostOverrides.js';
import { scrappingRouter } from './routes/scrappingRouter.js';
import { ecSessionStore } from './services/ecSessionStore.js';

installHostOverrides();

const app = new Hono();

app.use('*', cors({ origin: process.env.CORS_ORIGIN ?? '*' }));

app.get('/', (c) => {
    return c.text('Hello Hono!');
});

app.route('/igrs', scrappingRouter);

const server = serve({
    fetch: app.fetch,
    port: Number(process.env.PORT ?? 3001)
}, (info) => {
    console.log(`Server is running on http://localhost:${info.port}`);
});

async function shutdown() {
    await ecSessionStore.closeAll();
    await closeBrowser();
    server.close(() => process.exit(0));
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
