import { randomBytes } from 'node:crypto';
import { matchesAnswer, normalizeAnswer } from './arabic.js';
import { transaction } from './db.js';
import { badRequest, conflict, notFound } from './errors.js';
import { loadHostState } from './state.js';

const UUID = /^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const CLOSE_RETRY_MS = 1000;

// PostgreSQL text cannot hold NUL, so it is refused up front.
const isText = (value, max) => typeof value === 'string' && value.trim() !== '' && value.length <= max && !value.includes('\0');

function cleanText(value, max, message) {
  if (!isText(value, max)) throw badRequest(message);
  return value.trim();
}

function cleanQuestion(input) {
  const text = cleanText(input?.text, 300, 'اكتب نص السؤال (300 حرف كحد أقصى)');
  const raw = Array.isArray(input.answers) ? input.answers : [];
  const answers = [...new Set(raw.filter((answer) => isText(answer, 100) && normalizeAnswer(answer)).map((answer) => answer.trim()))];
  if (!answers.length || answers.length > 30) throw badRequest('أضف من إجابة واحدة إلى 30 إجابة مقبولة');
  const seconds = Number(input.seconds);
  if (!Number.isInteger(seconds) || seconds < 5 || seconds > 300) throw badRequest('مدة السؤال من 5 إلى 300 ثانية');
  return { text, answers, seconds };
}

/**
 * Owns every state change of a session.
 *
 * Ordering: all work for one session (comments, host commands, deadlines) runs through one
 * in-memory queue, entered synchronously on arrival, so "first received" is the queue order.
 * Atomicity: each step is one transaction that locks the session row, and the database
 * constraints still forbid a second winner if that lock were ever bypassed.
 *
 * The queue is per process, which is why this version runs as a single application instance.
 */
export class QuizEngine {
  #pool; #now; #onState; #onChat; #onLive; #onFinished;
  #queues = new Map();
  #timers = new Map();
  #stopped = false;

  constructor(pool, { now = Date.now, onState = () => {}, onChat = () => {}, onLive = () => {}, onFinished = () => {} } = {}) {
    this.#pool = pool;
    this.#now = now;
    this.#onState = onState;
    this.#onChat = onChat;
    this.#onLive = onLive;
    this.#onFinished = onFinished;
  }

  /** Resumes deadlines that were running when the process last stopped. */
  async start() {
    const { rows } = await this.#pool.query(`SELECT id, session_id, deadline_at FROM rounds WHERE status = 'open'`);
    for (const round of rows) this.#schedule(round.session_id, round.id, round.deadline_at.getTime());
    const live = await this.#pool.query(`SELECT id FROM sessions WHERE status = 'live'`);
    for (const { id } of live.rows) this.#notify(this.#onLive, id);
  }

  async stop() {
    this.#stopped = true;
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
    await Promise.allSettled([...this.#queues.values()]);
  }

  /** Runs work after everything already accepted for this session. */
  enqueue(sessionId, work) {
    const previous = this.#queues.get(sessionId) ?? Promise.resolve();
    const result = previous.then(work);
    const settled = result.then(() => {}, () => {});
    this.#queues.set(sessionId, settled);
    settled.then(() => { if (this.#queues.get(sessionId) === settled) this.#queues.delete(sessionId); });
    return result;
  }

  // ---------------------------------------------------------------- comments

  /** Judges one comment. Resolves to { outcome }; only "won" ever awards a point. */
  receive(event) {
    const receivedAt = this.#now();
    const valid = UUID.test(event?.sessionId) && isText(event.source, 50) && isText(event.eventId, 200)
      && isText(event.viewer?.id, 200) && isText(event.viewer?.name, 100) && isText(event.text, 500);
    if (!valid) return Promise.resolve({ outcome: 'invalid' });

    const sessionId = event.sessionId.toLowerCase();
    return this.enqueue(sessionId, async () => {
      const result = await transaction(this.#pool, (db) => this.#judge(db, { ...event, sessionId }, receivedAt));
      if (result.outcome === 'won') {
        this.#clearTimer(sessionId);
        await this.#publish(sessionId);
      }
      if (result.outcome !== 'out_of_session') {
        this.#notify(this.#onChat, sessionId, {
          viewer: event.viewer.name, text: event.text, outcome: result.outcome, receivedAt,
        });
      }
      return result;
    });
  }

  async #judge(db, event, receivedAt) {
    const session = (await db.query('SELECT * FROM sessions WHERE id = $1 FOR UPDATE', [event.sessionId])).rows[0];
    if (!session || session.status === 'finished') return { outcome: 'out_of_session' };

    const recorded = (await db.query(
      `INSERT INTO chat_events (session_id, source, event_id, viewer_id, viewer_name, text, received_at, outcome)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending') ON CONFLICT DO NOTHING RETURNING seq`,
      [session.id, event.source, event.eventId, event.viewer.id, event.viewer.name, event.text, new Date(receivedAt)],
    )).rows[0];
    if (!recorded) return { outcome: 'duplicate' };

    const round = session.current_question_id && (await db.query(
      `SELECT r.*, q.answers FROM rounds r JOIN session_questions q ON q.id = r.question_id WHERE r.question_id = $1`,
      [session.current_question_id],
    )).rows[0];
    const outcome = await this.#outcome(db, session, round, event, receivedAt);
    await db.query('UPDATE chat_events SET outcome = $2, round_id = $3 WHERE seq = $1', [recorded.seq, outcome, round?.id ?? null]);
    return { outcome };
  }

  async #outcome(db, session, round, event, receivedAt) {
    if (!round) return 'no_round';
    if (round.status !== 'open' || receivedAt >= round.deadline_at.getTime()) return 'late';
    if (round.eligible_ids) {
      const { rows } = await db.query(
        'SELECT id FROM participants WHERE session_id = $1 AND source = $2 AND external_id = $3',
        [session.id, event.source, event.viewer.id],
      );
      if (!rows[0] || !round.eligible_ids.includes(rows[0].id)) return 'ineligible';
    }
    if (!matchesAnswer(event.text, round.answers)) return 'wrong';

    const winner = (await db.query(
      `INSERT INTO participants (session_id, source, external_id, name, score) VALUES ($1, $2, $3, $4, 1)
       ON CONFLICT (session_id, source, external_id) DO UPDATE SET score = participants.score + 1, name = excluded.name
       RETURNING id`,
      [session.id, event.source, event.viewer.id, event.viewer.name],
    )).rows[0];
    const closed = await db.query(
      `UPDATE rounds SET status = 'won', winner_id = $2, winning_text = $3, closed_at = $4 WHERE id = $1 AND status = 'open'`,
      [round.id, winner.id, event.text, new Date(receivedAt)],
    );
    if (closed.rowCount !== 1) throw new Error('Round was closed while its session was locked');
    return 'won';
  }

  // ---------------------------------------------------------------- host commands

  async createSession(hostId, title) {
    const { rows } = await this.#pool.query(
      'INSERT INTO sessions (host_id, title) VALUES ($1, $2) RETURNING id',
      [hostId, cleanText(title, 100, 'اكتب اسم الجلسة (100 حرف كحد أقصى)')],
    );
    return rows[0].id;
  }

  async addQuestion(hostId, sessionId, input) {
    const question = cleanQuestion(input);
    const kind = input.kind === 'tiebreak' ? 'tiebreak' : 'regular';
    return this.#command(hostId, sessionId, async (db, session) => {
      if (session.status === 'finished') throw conflict('انتهت الجلسة');
      if (session.status === 'live' && kind === 'regular') throw conflict('بعد بدء الجلسة يمكن إضافة أسئلة فاصلة فقط');
      const { rows } = await db.query(
        `INSERT INTO session_questions (session_id, position, kind, text, answers, duration_seconds)
         SELECT $1, coalesce(max(position), 0) + 1, $2, $3, $4, $5 FROM session_questions WHERE session_id = $1 RETURNING id`,
        [sessionId, kind, question.text, question.answers, question.seconds],
      );
      if (input.saveToBank === true) {
        await db.query(
          'INSERT INTO questions (host_id, text, answers, duration_seconds) VALUES ($1, $2, $3, $4)',
          [hostId, question.text, question.answers, question.seconds],
        );
      }
      return { id: rows[0].id };
    });
  }

  async updateQuestion(hostId, sessionId, questionId, input) {
    requireId(questionId);
    const question = cleanQuestion(input);
    return this.#command(hostId, sessionId, async (db, session) => {
      requireDraft(session);
      const { rowCount } = await db.query(
        'UPDATE session_questions SET text = $3, answers = $4, duration_seconds = $5 WHERE session_id = $1 AND id = $2',
        [sessionId, questionId, question.text, question.answers, question.seconds],
      );
      if (!rowCount) throw notFound();
    });
  }

  async deleteQuestion(hostId, sessionId, questionId) {
    requireId(questionId);
    return this.#command(hostId, sessionId, async (db, session) => {
      requireDraft(session);
      const { rowCount } = await db.query('DELETE FROM session_questions WHERE session_id = $1 AND id = $2', [sessionId, questionId]);
      if (!rowCount) throw notFound();
    });
  }

  /** Goes live with the first question ready but not yet shown. */
  async startSession(hostId, sessionId) {
    await this.#command(hostId, sessionId, async (db, session) => {
      requireDraft(session);
      const first = await nextRegularQuestion(db, session);
      if (!first) throw conflict('أضف سؤالًا أساسيًا واحدًا على الأقل');
      await db.query(
        `UPDATE sessions SET status = 'live', started_at = $2, current_question_id = $3 WHERE id = $1`,
        [sessionId, new Date(this.#now()), first.id],
      );
    });
    this.#notify(this.#onLive, sessionId);
  }

  async openRound(hostId, sessionId) {
    return this.#command(hostId, sessionId, async (db, session) => {
      requireLive(session);
      if (!session.current_question_id) throw conflict('اختر السؤال الفاصل أولًا');
      const question = (await db.query(
        `SELECT q.*, r.id AS round_id FROM session_questions q LEFT JOIN rounds r ON r.question_id = q.id WHERE q.id = $1`,
        [session.current_question_id],
      )).rows[0];
      if (question.round_id) throw conflict('بدأت هذه الجولة من قبل');
      const eligible = session.phase === 'tiebreak' ? (await leaders(db, sessionId)).map((leader) => leader.id) : null;
      const openedAt = this.#now();
      const deadline = openedAt + question.duration_seconds * 1000;
      const { rows } = await db.query(
        `INSERT INTO rounds (session_id, question_id, eligible_ids, opened_at, deadline_at) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [sessionId, question.id, eligible, new Date(openedAt), new Date(deadline)],
      );
      return { roundId: rows[0].id, deadline };
    }, ({ roundId, deadline }) => this.#schedule(sessionId, roundId, deadline));
  }

  async advance(hostId, sessionId) {
    return this.#command(hostId, sessionId, async (db, session) => {
      requireLive(session);
      if (session.phase !== 'regular') throw conflict('الجلسة في مرحلة السؤال الفاصل');
      const played = await db.query(`SELECT 1 FROM rounds WHERE question_id = $1 AND status <> 'open'`, [session.current_question_id]);
      if (!played.rowCount) throw conflict('أكمل الجولة الحالية أولًا');
      const next = await nextRegularQuestion(db, session);
      if (!next) throw conflict('انتهت الأسئلة الأساسية');
      await db.query('UPDATE sessions SET current_question_id = $2 WHERE id = $1', [sessionId, next.id]);
    });
  }

  /** Ends the session, or moves it to the tiebreak phase when the lead is shared. */
  async finish(hostId, sessionId) {
    const outcome = await this.#command(hostId, sessionId, async (db, session) => {
      requireLive(session);
      await requireNoOpenRound(db, sessionId);
      const top = await leaders(db, sessionId);
      if (top.length > 1) {
        if (session.phase === 'tiebreak') throw conflict('ما زال التعادل قائمًا، شغّل سؤالًا فاصلًا آخر');
        await db.query(`UPDATE sessions SET phase = 'tiebreak', current_question_id = NULL WHERE id = $1`, [sessionId]);
        return { result: 'tiebreak' };
      }
      await db.query(
        `UPDATE sessions SET status = 'finished', finished_at = $2, winner_id = $3 WHERE id = $1`,
        [sessionId, new Date(this.#now()), top[0]?.id ?? null],
      );
      return { result: 'finished' };
    });
    if (outcome.result === 'finished') this.#notify(this.#onFinished, sessionId);
    return outcome;
  }

  async selectTiebreak(hostId, sessionId, questionId) {
    requireId(questionId);
    return this.#command(hostId, sessionId, async (db, session) => {
      requireLive(session);
      if (session.phase !== 'tiebreak') throw conflict('لا يوجد تعادل يحتاج سؤالًا فاصلًا');
      await requireNoOpenRound(db, sessionId);
      if ((await leaders(db, sessionId)).length < 2) throw conflict('حُسم التعادل، يمكنك إنهاء الجلسة');
      const { rowCount } = await db.query(
        `SELECT 1 FROM session_questions q WHERE q.session_id = $1 AND q.id = $2 AND q.kind = 'tiebreak'
         AND NOT EXISTS (SELECT 1 FROM rounds r WHERE r.question_id = q.id)`,
        [sessionId, questionId],
      );
      if (!rowCount) throw conflict('اختر سؤالًا فاصلًا لم يُستخدم');
      await db.query('UPDATE sessions SET current_question_id = $2 WHERE id = $1', [sessionId, questionId]);
    });
  }

  async addOverlay(hostId, sessionId, label) {
    const name = cleanText(label, 60, 'اكتب اسم شاشة العرض');
    return this.#command(hostId, sessionId, async (db) => {
      const { rows } = await db.query(
        'INSERT INTO overlays (session_id, label, token) VALUES ($1, $2, $3) RETURNING id, token',
        [sessionId, name, randomBytes(24).toString('base64url')],
      );
      return rows[0];
    });
  }

  async revokeOverlay(hostId, sessionId, overlayId) {
    requireId(overlayId);
    return this.#command(hostId, sessionId, async (db) => {
      const { rowCount } = await db.query(
        'UPDATE overlays SET revoked_at = now() WHERE session_id = $1 AND id = $2 AND revoked_at IS NULL',
        [sessionId, overlayId],
      );
      if (!rowCount) throw notFound();
    });
  }

  // ---------------------------------------------------------------- internals

  async #command(hostId, rawSessionId, work, afterCommit = () => {}) {
    // The queue key must be one spelling per session.
    const sessionId = requireId(rawSessionId).toLowerCase();
    return this.enqueue(sessionId, async () => {
      const result = await transaction(this.#pool, async (db) => {
        const { rows } = await db.query('SELECT * FROM sessions WHERE id = $1 AND host_id = $2 FOR UPDATE', [sessionId, hostId]);
        if (!rows[0]) throw notFound();
        return work(db, rows[0]);
      });
      afterCommit(result);
      await this.#publish(sessionId);
      return result;
    });
  }

  #schedule(rawSessionId, roundId, deadline, delay = deadline - this.#now()) {
    const sessionId = rawSessionId.toLowerCase();
    this.#clearTimer(sessionId);
    if (this.#stopped) return;
    this.#timers.set(sessionId, setTimeout(() => {
      this.#timers.delete(sessionId);
      this.enqueue(sessionId, () => this.#expire(sessionId, roundId, deadline)).catch((error) => {
        console.error(`Closing round ${roundId} failed, retrying:`, error.message);
        this.#schedule(sessionId, roundId, deadline, CLOSE_RETRY_MS);
      });
    }, Math.max(0, delay)));
  }

  #clearTimer(sessionId) {
    clearTimeout(this.#timers.get(sessionId));
    this.#timers.delete(sessionId);
  }

  /** Comments received before the deadline are ahead of this step in the queue, so they are judged first. */
  async #expire(sessionId, roundId, deadline) {
    if (this.#now() < deadline) return this.#schedule(sessionId, roundId, deadline);
    const { rowCount } = await this.#pool.query(
      `UPDATE rounds SET status = 'timeout', closed_at = deadline_at WHERE id = $1 AND status = 'open'`, [roundId],
    );
    if (rowCount) await this.#publish(sessionId);
  }

  /** The change is already committed: a display failure must not be reported as a failed command. */
  async #publish(sessionId) {
    try {
      this.#onState(sessionId, await loadHostState(this.#pool, sessionId));
    } catch (error) {
      console.error(`Broadcasting session ${sessionId} failed:`, error.message);
    }
  }

  #notify(listener, ...args) {
    Promise.resolve().then(() => listener(...args)).catch((error) => console.error('Engine listener failed:', error.message));
  }
}

export function requireId(id) {
  if (typeof id !== 'string' || !UUID.test(id)) throw notFound();
  return id;
}

function requireDraft(session) {
  if (session.status !== 'draft') throw conflict('لا يمكن التعديل بعد بدء الجلسة');
}

function requireLive(session) {
  if (session.status === 'draft') throw conflict('ابدأ الجلسة أولًا');
  if (session.status === 'finished') throw conflict('انتهت الجلسة');
}

async function requireNoOpenRound(db, sessionId) {
  const { rowCount } = await db.query(`SELECT 1 FROM rounds WHERE session_id = $1 AND status = 'open'`, [sessionId]);
  if (rowCount) throw conflict('انتظر انتهاء الجولة الحالية');
}

async function nextRegularQuestion(db, session) {
  const { rows } = await db.query(
    `SELECT q.id FROM session_questions q WHERE q.session_id = $1 AND q.kind = 'regular'
     AND NOT EXISTS (SELECT 1 FROM rounds r WHERE r.question_id = q.id) ORDER BY q.position LIMIT 1`,
    [session.id],
  );
  return rows[0];
}

async function leaders(db, sessionId) {
  const { rows } = await db.query(
    `SELECT id FROM participants WHERE session_id = $1 AND score > 0
     AND score = (SELECT max(score) FROM participants WHERE session_id = $1)`,
    [sessionId],
  );
  return rows;
}
