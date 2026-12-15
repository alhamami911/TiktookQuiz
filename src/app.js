import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer } from 'ws';
import { SimulatorAdapter } from './adapters/simulator.js';
import { createAuth } from './auth.js';
import { QuizEngine, requireId } from './engine.js';
import { AppError, badRequest, notFound } from './errors.js';
import { loadHostState, toOverlayState } from './state.js';

const PUBLIC_DIR = fileURLToPath(new URL('../public/', import.meta.url));
const HEARTBEAT_MS = 25_000;
/** Close code telling a client that its access ended, so it must not reconnect. */
const ACCESS_ENDED = 4001;

export async function createApp({ pool, now = Date.now, trustProxy = false, adapters = [new SimulatorAdapter()] }) {
  const auth = createAuth(pool);
  const simulator = adapters.find((adapter) => adapter instanceof SimulatorAdapter);
  /** sessionId -> Set of { ws, role, overlayId?, loginHash? } */
  const rooms = new Map();

  const send = (ws, message) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message)); };
  const sendState = (client, state) => send(client.ws, {
    type: 'state', serverNow: now(), state: client.role === 'host' ? state : toOverlayState(state),
  });

  const engine = new QuizEngine(pool, {
    now,
    onState(sessionId, state) {
      const active = new Set(state.overlays.map((overlay) => overlay.id));
      for (const client of rooms.get(sessionId) ?? []) {
        if (client.role === 'overlay' && !active.has(client.overlayId)) client.ws.close(ACCESS_ENDED);
        else sendState(client, state);
      }
    },
    onChat(sessionId, chat) {
      for (const client of rooms.get(sessionId) ?? []) if (client.role === 'host') send(client.ws, { type: 'chat', chat });
    },
    onLive: (sessionId) => Promise.all(adapters.map((adapter) => adapter.openSession(sessionId))),
    onFinished: (sessionId) => Promise.all(adapters.map((adapter) => adapter.closeSession(sessionId))),
  });

  // ---------------------------------------------------------------- HTTP

  const app = express();
  app.disable('x-powered-by');
  if (trustProxy) app.set('trust proxy', 1);
  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy': "default-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    next();
  });
  app.get('/healthz', async (req, res) => {
    await pool.query('SELECT 1');
    res.json({ ok: true });
  });
  app.get('/overlay/:token', (req, res) => res.sendFile('overlay.html', { root: PUBLIC_DIR }));
  app.use(express.static(PUBLIC_DIR));

  const api = express.Router();
  api.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!['GET', 'HEAD'].includes(req.method) && !sameOrigin(req)) throw badRequest('طلب غير صالح');
    next();
  });
  api.use(express.json({ limit: '64kb' }));
  api.post('/register', auth.register);
  api.post('/login', auth.login);
  api.use(async (req, res, next) => {
    req.quizHost = await auth.identify(req);
    if (!req.quizHost) throw new AppError(401, 'سجّل الدخول أولًا');
    next();
  });
  api.get('/me', (req, res) => res.json({ username: req.quizHost.username }));
  api.post('/logout', async (req, res) => {
    const { loginHash } = req.quizHost;
    await auth.logout(res, loginHash);
    for (const room of rooms.values()) for (const client of room) if (client.loginHash === loginHash) client.ws.close(ACCESS_ENDED);
    res.json({});
  });
  api.get('/bank', async (req, res) => {
    const { rows } = await pool.query(
      `SELECT id, text, answers, duration_seconds AS seconds, host_id IS NULL AS seed FROM questions
       WHERE host_id IS NULL OR host_id = $1 ORDER BY host_id IS NULL, created_at DESC, text`, [req.quizHost.hostId]);
    res.json(rows);
  });
  api.get('/sessions', async (req, res) => {
    const { rows } = await pool.query(
      `SELECT s.id, s.title, s.status, p.name AS winner, s.created_at AS "createdAt",
        (SELECT count(*)::int FROM session_questions q WHERE q.session_id = s.id AND q.kind = 'regular') AS questions
       FROM sessions s LEFT JOIN participants p ON p.id = s.winner_id WHERE s.host_id = $1 ORDER BY s.created_at DESC LIMIT 200`,
      [req.quizHost.hostId]);
    res.json(rows);
  });
  api.post('/sessions', async (req, res) => {
    res.status(201).json({ id: await engine.createSession(req.quizHost.hostId, req.body?.title) });
  });
  api.get('/sessions/:id', async (req, res) => {
    await requireOwner(req.quizHost.hostId, req.params.id);
    res.json(await loadHostState(pool, req.params.id));
  });

  /** Runs an engine command for the signed-in host; the engine itself checks ownership. */
  const command = (run) => async (req, res) => res.json(await run(req.quizHost.hostId, req.params, req.body) ?? {});
  api.post('/sessions/:id/questions', command((host, p, body) => engine.addQuestion(host, p.id, body)));
  api.put('/sessions/:id/questions/:item', command((host, p, body) => engine.updateQuestion(host, p.id, p.item, body)));
  api.delete('/sessions/:id/questions/:item', command((host, p) => engine.deleteQuestion(host, p.id, p.item)));
  api.post('/sessions/:id/start', command((host, p) => engine.startSession(host, p.id)));
  api.post('/sessions/:id/open', command((host, p) => engine.openRound(host, p.id)));
  api.post('/sessions/:id/advance', command((host, p) => engine.advance(host, p.id)));
  api.post('/sessions/:id/finish', command((host, p) => engine.finish(host, p.id)));
  api.post('/sessions/:id/tiebreak', command((host, p, body) => engine.selectTiebreak(host, p.id, body?.questionId)));
  api.post('/sessions/:id/overlays', command((host, p, body) => engine.addOverlay(host, p.id, body?.label)));
  api.delete('/sessions/:id/overlays/:item', command((host, p) => engine.revokeOverlay(host, p.id, p.item)));
  api.use(() => { throw notFound(); });
  app.use('/api', api);

  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    const status = error.status ?? 500;
    if (status >= 500) console.error(error);
    const message = error instanceof AppError ? error.message : status < 500 ? 'طلب غير صالح' : 'حدث خطأ في الخادم، أعد المحاولة';
    res.status(status).json({ error: message });
  });

  async function requireOwner(hostId, sessionId) {
    const { rowCount } = await pool.query('SELECT 1 FROM sessions WHERE id = $1 AND host_id = $2', [requireId(sessionId), hostId]);
    if (!rowCount) throw notFound();
  }

  // ---------------------------------------------------------------- WebSocket

  const server = createServer(app);
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 });

  /** Resolves who is connecting, or null when access is denied. */
  async function authorize(req, url) {
    if (url.pathname === '/ws/overlay') {
      const { rows } = await pool.query(
        'SELECT id AS "overlayId", session_id AS "sessionId" FROM overlays WHERE token = $1 AND revoked_at IS NULL',
        [(url.searchParams.get('token') ?? '').replaceAll('\0', '')]);
      return rows[0] ? { role: 'overlay', ...rows[0] } : null;
    }
    const host = sameOrigin(req) ? await auth.identify(req) : null;
    if (!host) return null;
    const sessionId = (url.searchParams.get('session') ?? '').toLowerCase();
    try {
      await requireOwner(host.hostId, sessionId);
    } catch (error) {
      if (error instanceof AppError) return null;
      throw error;
    }
    return { role: 'host', sessionId, loginHash: host.loginHash };
  }

  server.on('upgrade', async (req, socket, head) => {
    const ignore = () => {};
    socket.on('error', ignore);
    try {
      const url = new URL(req.url, 'http://local');
      if (url.pathname !== '/ws/overlay' && url.pathname !== '/ws/host') return socket.destroy();
      const access = await authorize(req, url);
      if (socket.destroyed) return;
      sockets.handleUpgrade(req, socket, head, (ws) => {
        socket.off('error', ignore);
        ws.on('error', () => ws.terminate());
        if (access) connect(ws, access);
        else ws.close(ACCESS_ENDED);
      });
    } catch (error) {
      console.error('WebSocket upgrade failed:', error.message);
      socket.destroy();
    }
  });

  function connect(ws, { sessionId, ...access }) {
    const client = { ws, ...access };
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('close', () => {
      const room = rooms.get(sessionId);
      room?.delete(client);
      if (room?.size === 0) rooms.delete(sessionId);
    });
    if (client.role === 'host' && simulator) ws.on('message', (data) => simulate(sessionId, ws, data));

    // Joining through the queue means no change can fall between this snapshot and the next broadcast.
    engine.enqueue(sessionId, async () => {
      const state = await loadHostState(pool, sessionId);
      if (ws.readyState !== ws.OPEN) return;
      if (client.role === 'overlay' && !state.overlays.some((overlay) => overlay.id === client.overlayId)) {
        ws.close(ACCESS_ENDED);
        return;
      }
      if (!rooms.has(sessionId)) rooms.set(sessionId, new Set());
      rooms.get(sessionId).add(client);
      sendState(client, state);
    }).catch((error) => {
      console.error('Joining a session failed:', error.message);
      ws.close(1011);
    });
  }

  function simulate(sessionId, ws, data) {
    let message;
    try { message = JSON.parse(data); } catch { return; }
    if (message?.type !== 'chat') return;
    simulator.emit(sessionId, message).then(
      ({ outcome }) => send(ws, { type: 'chat_result', eventId: message.eventId, outcome }),
      (error) => {
        console.error('Simulated comment failed:', error.message);
        send(ws, { type: 'chat_result', eventId: message.eventId, outcome: 'error' });
      },
    );
  }

  const heartbeat = setInterval(() => {
    for (const ws of sockets.clients) {
      if (ws.isAlive === false) { ws.terminate(); continue; }
      ws.isAlive = false;
      ws.ping();
    }
  }, HEARTBEAT_MS);

  await Promise.all(adapters.map((adapter) => adapter.start((event) => engine.receive(event))));
  await engine.start();

  return {
    server,
    engine,
    async close() {
      clearInterval(heartbeat);
      await Promise.all(adapters.map((adapter) => adapter.stop()));
      for (const ws of sockets.clients) ws.terminate();
      const closed = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections();
      await closed;
      await engine.stop();
    },
  };
}

/** Browsers always send Origin on these requests; a mismatch means another site is calling. */
function sameOrigin(req) {
  const { origin, host } = req.headers;
  if (!origin) return true;
  try { return new URL(origin).host === host; } catch { return false; }
}
