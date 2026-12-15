import { createApp } from './app.js';
import { createPool, migrate } from './db.js';

const { DATABASE_URL, PORT = '3000', TRUST_PROXY } = process.env;
if (!DATABASE_URL) {
  console.error('DATABASE_URL is missing. Copy .env.example to .env first.');
  process.exit(1);
}

const pool = createPool(DATABASE_URL);
await migrate(pool);
const app = await createApp({ pool, trustProxy: TRUST_PROXY === '1' });
app.server.listen(Number(PORT), () => console.log(`Quiz is ready: http://localhost:${PORT}`));

let closing = false;
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    if (closing) return;
    closing = true;
    await app.close();
    await pool.end();
  });
}
