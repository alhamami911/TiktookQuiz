import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import pg from 'pg';
import { WebSocket } from 'ws';
import { createApp } from '../src/app.js';
import { createPool, migrate } from '../src/db.js';

const BASE_URL = process.env.DATABASE_URL ?? 'postgres://quiz:quiz@127.0.0.1:5544/quiz';

/** Every test file gets its own throwaway PostgreSQL database; the development data is never touched. */
export async function createTestDatabase() {
  const name = `quiz_test_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: BASE_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(BASE_URL);
  url.pathname = `/${name}`;
  const pool = createPool(url.href);
  await migrate(pool);
  return {
    pool,
    async drop() {
      await pool.end();
      await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
      await admin.end();
    },
  };
}

export async function startApp(pool, options = {}) {
  const app = await createApp({ pool, ...options });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  return { ...app, base: `http://127.0.0.1:${app.server.address().port}` };
}

export async function createHost(pool) {
  const { rows } = await pool.query(`INSERT INTO hosts (username, password_hash) VALUES ($1, 'x') RETURNING id`, [randomUUID()]);
  return rows[0].id;
}

export const question = (text, answers, extra = {}) => ({ text, answers, seconds: 30, ...extra });

/** A small HTTP client that keeps the login cookie. */
export function createClient(base) {
  let cookie = '';
  return {
    get cookie() { return cookie; },
    async request(method, path, body, headers = {}) {
      const response = await fetch(`${base}/api${path}`, {
        method,
        headers: { cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const setCookie = response.headers.get('set-cookie');
      if (setCookie) cookie = setCookie.split(';')[0];
      return { status: response.status, body: await response.json() };
    },
    async ok(method, path, body) {
      const result = await this.request(method, path, body);
      if (result.status >= 300) throw new Error(`${method} ${path}: ${result.status} ${result.body.error}`);
      return result.body;
    },
  };
}

/** Connects a WebSocket and lets a test wait for a message that matches. */
export function openSocket(base, path, headers = {}) {
  const ws = new WebSocket(base.replace('http', 'ws') + path, { headers });
  const messages = [];
  const waiters = new Set();
  ws.on('error', () => {});
  ws.on('message', (data) => {
    messages.push(JSON.parse(data));
    for (const check of [...waiters]) check();
  });
  const closed = new Promise((resolve) => ws.on('close', (code) => resolve(code)));
  const waitFor = (match, what) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      waiters.delete(check);
      reject(new Error(`Timed out waiting for ${what}; last message: ${JSON.stringify(messages.at(-1))}`));
    }, 8000);
    const check = () => {
      const found = match();
      if (!found) return;
      clearTimeout(timer);
      waiters.delete(check);
      resolve(found);
    };
    waiters.add(check);
    check();
  });
  return {
    messages,
    closed,
    get state() { return messages.findLast((message) => message.type === 'state')?.state; },
    /** Resolves when the LATEST state matches. */
    until(predicate, what = 'state') { return waitFor(() => this.state && predicate(this.state) && this.state, what); },
    chat(viewer, text, eventId = randomUUID()) {
      ws.send(JSON.stringify({ type: 'chat', eventId, viewer: { id: viewer, name: viewer }, text }));
      return eventId;
    },
    async say(viewer, text, eventId = randomUUID()) {
      const before = messages.length;
      this.chat(viewer, text, eventId);
      const find = () => messages.slice(before).find((message) => message.type === 'chat_result' && message.eventId === eventId);
      return (await waitFor(find, `result of "${text}"`)).outcome;
    },
    close() { ws.close(); return closed; },
    drop() { ws.terminate(); return closed; },
  };
}
