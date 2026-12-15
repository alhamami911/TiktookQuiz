import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { AppError, badRequest, conflict } from './errors.js';

const derive = promisify(scrypt);
const COOKIE = 'quiz_login';
const LOGIN_DAYS = 14;
const MAX_FAILURES = 10;
const FAILURE_WINDOW_MS = 10 * 60_000;

const sha256 = (value) => createHash('sha256').update(value).digest('hex');

async function hashPassword(password, salt = randomBytes(16)) {
  return `${salt.toString('hex')}:${(await derive(password, salt, 32)).toString('hex')}`;
}

async function verifyPassword(password, stored) {
  const [salt, expected] = stored.split(':').map((part) => Buffer.from(part, 'hex'));
  return timingSafeEqual(await derive(password, salt, 32), expected);
}

function readCookie(req) {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [name, value] = part.trim().split('=');
    if (name === COOKIE && value) return value;
  }
  return null;
}

export function createAuth(pool) {
  const failures = new Map();
  const unknownUserHash = hashPassword(randomBytes(16).toString('hex'));

  function credentials(body) {
    const username = typeof body?.username === 'string' ? body.username.normalize('NFKC').trim().toLowerCase() : '';
    const password = typeof body?.password === 'string' ? body.password : '';
    if (username.length < 3 || username.length > 40) throw badRequest('اسم المستخدم من 3 إلى 40 حرفًا');
    if (password.length < 8 || password.length > 200) throw badRequest('كلمة المرور 8 أحرف على الأقل');
    return { username, password };
  }

  async function issue(req, res, hostId) {
    const token = randomBytes(32).toString('base64url');
    await pool.query('DELETE FROM logins WHERE expires_at < now()');
    await pool.query(
      'INSERT INTO logins (token_hash, host_id, expires_at) VALUES ($1, $2, now() + make_interval(days => $3))',
      [sha256(token), hostId, LOGIN_DAYS],
    );
    res.cookie(COOKIE, token, {
      httpOnly: true, sameSite: 'strict', secure: req.secure, path: '/', maxAge: LOGIN_DAYS * 86_400_000,
    });
  }

  return {
    async register(req, res) {
      const { username, password } = credentials(req.body);
      const { rows } = await pool.query(
        'INSERT INTO hosts (username, password_hash) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING id, username',
        [username, await hashPassword(password)],
      );
      if (!rows[0]) throw conflict('اسم المستخدم محجوز، اختر اسمًا آخر');
      await issue(req, res, rows[0].id);
      res.status(201).json({ username });
    },

    async login(req, res) {
      const { username, password } = credentials(req.body);
      const key = `${req.ip}|${username}`;
      const now = Date.now();
      for (const [name, entry] of failures) if (entry.until <= now) failures.delete(name);
      // Counted before the slow hash, so parallel guesses cannot slip past the limit.
      const entry = failures.get(key) ?? { count: 0, until: now + FAILURE_WINDOW_MS };
      if (entry.count >= MAX_FAILURES) throw new AppError(429, 'محاولات كثيرة، أعد المحاولة بعد 10 دقائق');
      entry.count += 1;
      failures.set(key, entry);
      const { rows } = await pool.query('SELECT id, password_hash FROM hosts WHERE username = $1', [username]);
      const valid = await verifyPassword(password, rows[0]?.password_hash ?? await unknownUserHash);
      if (!rows[0] || !valid) throw new AppError(401, 'اسم المستخدم أو كلمة المرور غير صحيحة');
      failures.delete(key);
      await issue(req, res, rows[0].id);
      res.json({ username });
    },

    /** Returns { hostId, username, loginHash } or null. Works for HTTP requests and WebSocket upgrades. */
    async identify(req) {
      const token = readCookie(req);
      if (!token) return null;
      const { rows } = await pool.query(
        `SELECT h.id AS "hostId", h.username, l.token_hash AS "loginHash"
         FROM logins l JOIN hosts h ON h.id = l.host_id WHERE l.token_hash = $1 AND l.expires_at > now()`,
        [sha256(token)],
      );
      return rows[0] ?? null;
    },

    async logout(res, loginHash) {
      await pool.query('DELETE FROM logins WHERE token_hash = $1', [loginHash]);
      res.clearCookie(COOKIE, { path: '/' });
    },
  };
}
