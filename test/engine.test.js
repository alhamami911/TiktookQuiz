import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { normalizeAnswer, matchesAnswer } from '../src/arabic.js';
import { transaction } from '../src/db.js';
import { QuizEngine } from '../src/engine.js';
import { loadHostState } from '../src/state.js';
import { createHost, createTestDatabase, question } from './helpers.js';

let database, pool, host;
before(async () => { database = await createTestDatabase(); pool = database.pool; host = await createHost(pool); });
after(() => database.drop());

const eventFor = (sessionId, viewer, text, eventId = randomUUID()) => ({
  source: 'test', sessionId, eventId, viewer: { id: viewer, name: viewer }, text,
});

async function setup(t, { regular = 1, tiebreak = 0, now } = {}) {
  const engine = new QuizEngine(pool, { now });
  t.after(() => engine.stop());
  const id = await engine.createSession(host, 'جلسة اختبار');
  for (let n = 1; n <= regular; n++) await engine.addQuestion(host, id, question(`سؤال ${n}`, [`جواب ${n}`]));
  const spare = [];
  for (let n = 1; n <= tiebreak; n++) spare.push((await engine.addQuestion(host, id, question(`فاصل ${n}`, [`فصل ${n}`], { kind: 'tiebreak' }))).id);
  await engine.startSession(host, id);
  return {
    engine, id, spare,
    say: async (viewer, text, eventId) => (await engine.receive(eventFor(id, viewer, text, eventId))).outcome,
    open: () => engine.openRound(host, id),
    advance: () => engine.advance(host, id),
    finish: () => engine.finish(host, id),
    tiebreak: (questionId) => engine.selectTiebreak(host, id, questionId),
    state: () => loadHostState(pool, id),
    scores: async () => Object.fromEntries((await loadHostState(pool, id)).leaderboard.map((entry) => [entry.name, entry.score])),
  };
}

/** A clock the test moves by hand. */
function fakeClock() {
  const clock = { time: Date.now(), now: () => clock.time };
  return clock;
}

test('normalisation removes tashkeel and unifies spaces only', () => {
  assert.equal(normalizeAnswer('  بَارِيسُ \n '), 'باريس');
  assert.equal(normalizeAnswer('كوكب   المشتري'), 'كوكب المشتري');
  assert.equal(normalizeAnswer('بـــاريس'), 'باريس');
  assert.equal(normalizeAnswer('‏باريس‏'), 'باريس');
  assert.equal(normalizeAnswer('أحمد'), 'أحمد', 'a decomposed hamza is the same letter');
  assert.ok(matchesAnswer('المُشْتَرِي', ['كوكب المشتري', 'المشتري']));
  assert.ok(!matchesAnswer('الجواب باريس', ['باريس']), 'the whole comment must be the answer');
  assert.ok(!matchesAnswer('سوره البقره', ['سورة البقرة']), 'spelling variants must be configured');
  assert.ok(!matchesAnswer('ًٌٍ', ['باريس']));
});

test('only the first correct answer wins, whatever arrives after it', async (t) => {
  const quiz = await setup(t);
  await quiz.open();
  const outcomes = await Promise.all([quiz.say('سارة', 'خطأ'), quiz.say('نورة', 'جواب 1'), quiz.say('خالد', 'جواب 1')]);
  assert.deepEqual(outcomes, ['wrong', 'won', 'late']);
  assert.deepEqual(await quiz.scores(), { نورة: 1 });
  assert.equal((await quiz.state()).current.round.winner, 'نورة');
});

test('60 simultaneous correct answers award exactly one point, to the first received', async (t) => {
  const quiz = await setup(t);
  await quiz.open();
  const outcomes = await Promise.all(Array.from({ length: 60 }, (_, n) => quiz.say(`v${n}`, 'جواب 1')));
  assert.equal(outcomes.filter((outcome) => outcome === 'won').length, 1);
  assert.equal(outcomes[0], 'won');
  assert.deepEqual(await quiz.scores(), { v0: 1 });
});

test('the database alone still prevents a double award across separate engine instances', async (t) => {
  const quiz = await setup(t);
  await quiz.open();
  const engines = Array.from({ length: 4 }, () => new QuizEngine(pool));
  const results = await Promise.all(engines.flatMap((engine, e) => Array.from({ length: 5 }, (_, n) => engine.receive(eventFor(quiz.id, `e${e}-${n}`, 'جواب 1')))));
  assert.equal(results.filter((result) => result.outcome === 'won').length, 1);
  const { rows } = await pool.query('SELECT sum(score)::int AS total FROM participants WHERE session_id = $1', [quiz.id]);
  assert.equal(rows[0].total, 1);
});

test('a failure while awarding leaves neither a closed round nor a point', async (t) => {
  const quiz = await setup(t);
  await quiz.open();
  await pool.query(`CREATE FUNCTION fail_award() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'boom'; END $$`);
  await pool.query(`CREATE TRIGGER fail_award BEFORE UPDATE ON rounds FOR EACH ROW WHEN (new.status = 'won') EXECUTE FUNCTION fail_award()`);
  try {
    await assert.rejects(quiz.say('سارة', 'جواب 1', 'same-event'), /boom/);
  } finally {
    await pool.query('DROP FUNCTION fail_award() CASCADE');
  }
  assert.deepEqual(await quiz.scores(), {});
  assert.equal((await quiz.state()).step, 'open');
  assert.equal(await quiz.say('سارة', 'جواب 1', 'same-event'), 'won', 'the source may redeliver the lost event');
});

test('a redelivered event never scores, not even in a later round', async (t) => {
  const quiz = await setup(t, { regular: 2 });
  assert.equal(await quiz.say('سارة', 'جواب 2', 'early'), 'no_round');
  await quiz.open();
  assert.equal(await quiz.say('سارة', 'جواب 1', 'e1'), 'won');
  assert.equal(await quiz.say('سارة', 'جواب 1', 'e1'), 'duplicate');
  await quiz.advance();
  await quiz.open();
  assert.equal(await quiz.say('سارة', 'جواب 2', 'early'), 'duplicate');
  assert.equal(await quiz.say('سارة', 'جواب 2', 'e1'), 'duplicate');
  assert.deepEqual(await quiz.scores(), { سارة: 1 });
});

test('the deadline is exact: 1 ms before wins, the deadline itself is late', async (t) => {
  const clock = fakeClock();
  const early = await setup(t, { now: clock.now });
  await early.open();
  clock.time += 29_999;
  assert.equal(await early.say('سارة', 'جواب 1'), 'won');

  const late = await setup(t, { now: clock.now });
  await late.open();
  clock.time += 30_000;
  assert.equal(await late.say('سارة', 'جواب 1'), 'late');
  assert.deepEqual(await late.scores(), {});
});

test('an answer received before the deadline but processed after it still wins', async (t) => {
  const clock = fakeClock();
  const quiz = await setup(t, { now: clock.now });
  await quiz.open();
  let release;
  const busy = quiz.engine.enqueue(quiz.id, () => new Promise((resolve) => { release = resolve; }));
  await sleep(5);
  clock.time += 29_000;
  const pending = quiz.say('سارة', 'جواب 1');
  clock.time += 5_000;
  release();
  await busy;
  assert.equal(await pending, 'won');
});

test('a round times out by itself with zero points and rejects late answers', async (t) => {
  const engine = new QuizEngine(pool);
  t.after(() => engine.stop());
  const id = await engine.createSession(host, 'مهلة');
  await engine.addQuestion(host, id, question('س', ['ج'], { seconds: 5 }));
  await engine.startSession(host, id);
  await engine.openRound(host, id);
  await sleep(5300);
  const state = await loadHostState(pool, id);
  assert.equal(state.current.round.status, 'timeout');
  assert.equal((await engine.receive(eventFor(id, 'سارة', 'ج'))).outcome, 'late');
  assert.deepEqual(state.leaderboard, []);
});

test('restarting the server closes a round whose deadline passed while it was down', async (t) => {
  const clock = fakeClock();
  const quiz = await setup(t, { now: clock.now });
  await quiz.open();
  await quiz.engine.stop();
  const restarted = new QuizEngine(pool, { now: () => clock.time + 60_000 });
  t.after(() => restarted.stop());
  await restarted.start();
  for (let n = 0; n < 50 && (await quiz.state()).step === 'open'; n++) await sleep(20);
  assert.equal((await quiz.state()).current.round.status, 'timeout');
});

test('sessions are isolated: events, answers and scores never cross over', async (t) => {
  const [a, b] = [await setup(t), await setup(t)];
  await a.open();
  assert.equal(await b.say('سارة', 'جواب 1', 'shared-id'), 'no_round');
  assert.equal(await a.say('سارة', 'جواب 1', 'shared-id'), 'won', 'event ids are scoped to their session');
  assert.deepEqual(await a.scores(), { سارة: 1 });
  assert.deepEqual(await b.scores(), {});
  assert.equal((await b.state()).step, 'ready');
  assert.equal((await a.engine.receive(eventFor(randomUUID(), 'سارة', 'جواب 1'))).outcome, 'out_of_session');
  assert.equal((await a.engine.receive(eventFor('not-a-session', 'سارة', 'جواب 1'))).outcome, 'invalid');
});

test('highest cumulative score wins and a finished session ignores events', async (t) => {
  const quiz = await setup(t, { regular: 3 });
  for (const [n, winner] of [[1, 'سارة'], [2, 'خالد'], [3, 'سارة']]) {
    await quiz.open();
    assert.equal(await quiz.say(winner, `جواب ${n}`), 'won');
    if (n < 3) await quiz.advance();
  }
  assert.deepEqual(await quiz.finish(), { result: 'finished' });
  const state = await quiz.state();
  assert.equal(state.winner, 'سارة');
  assert.deepEqual(state.leaderboard.map(({ name, score, rank }) => [name, score, rank]), [['سارة', 2, 1], ['خالد', 1, 2]]);
  assert.equal(await quiz.say('خالد', 'جواب 3'), 'out_of_session');
});

test('a tie runs tiebreakers for the tied leaders only, repeated until one wins', async (t) => {
  const clock = fakeClock();
  const quiz = await setup(t, { regular: 5, tiebreak: 2, now: clock.now });
  const winners = ['سارة', 'خالد', 'سارة', 'خالد', 'نورة'];
  for (const [n, winner] of winners.entries()) {
    await quiz.open();
    await quiz.say(winner, `جواب ${n + 1}`);
    if (n < winners.length - 1) await quiz.advance();
  }
  assert.deepEqual(await quiz.finish(), { result: 'tiebreak' });
  assert.equal((await quiz.state()).step, 'choose_tiebreak');
  await assert.rejects(quiz.finish(), { status: 409 });
  await assert.rejects(quiz.open(), { status: 409 });

  await quiz.tiebreak(quiz.spare[0]);
  await quiz.open();
  assert.deepEqual((await quiz.state()).current.round.eligible.sort(), ['خالد', 'سارة']);
  assert.equal(await quiz.say('نورة', 'فصل 1'), 'ineligible', 'has points, but is not a tied leader');
  assert.equal(await quiz.say('غريب', 'فصل 1'), 'ineligible');
  clock.time += 30_000;
  await quiz.engine.start(); // picks up the expired round, as the timer would
  for (let n = 0; n < 50 && (await quiz.state()).step === 'open'; n++) await sleep(20);
  assert.equal((await quiz.state()).current.round.status, 'timeout');
  await assert.rejects(quiz.finish(), { status: 409 });
  await assert.rejects(quiz.tiebreak(quiz.spare[0]), { status: 409 });

  await quiz.tiebreak(quiz.spare[1]);
  await quiz.open();
  assert.equal(await quiz.say('خالد', 'فصل 2'), 'won');
  assert.deepEqual(await quiz.finish(), { result: 'finished' });
  assert.equal((await quiz.state()).winner, 'خالد');
  assert.deepEqual(await quiz.scores(), { خالد: 3, سارة: 2, نورة: 1 });
});

test('a session where nobody scores finishes without a winner', async (t) => {
  const clock = fakeClock();
  const quiz = await setup(t, { now: clock.now });
  await quiz.open();
  await assert.rejects(quiz.finish(), { status: 409 }, 'cannot finish during a round');
  clock.time += 30_000;
  await quiz.engine.start();
  for (let n = 0; n < 50 && (await quiz.state()).step === 'open'; n++) await sleep(20);
  assert.deepEqual(await quiz.finish(), { result: 'finished' });
  const state = await quiz.state();
  assert.equal(state.status, 'finished');
  assert.equal(state.winner, null);
});

test('double clicks and out-of-order commands are refused', async (t) => {
  const quiz = await setup(t, { regular: 2, tiebreak: 1 });
  await assert.rejects(quiz.advance(), { status: 409 });
  const opened = await Promise.allSettled([quiz.open(), quiz.open()]);
  assert.deepEqual(opened.map((result) => result.status), ['fulfilled', 'rejected']);
  await quiz.say('سارة', 'جواب 1');
  const advanced = await Promise.allSettled([quiz.advance(), quiz.advance()]);
  assert.deepEqual(advanced.map((result) => result.status), ['fulfilled', 'rejected']);
  await assert.rejects(quiz.tiebreak(quiz.spare[0]), { status: 409 });
  await assert.rejects(quiz.engine.addQuestion(host, quiz.id, question('س', ['ج'])), { status: 409 });
});

test('the schema refuses a second open round and a winner from another session', async (t) => {
  const [a, b] = [await setup(t, { regular: 2 }), await setup(t)];
  await a.open();
  await b.open();
  await b.say('سارة', 'جواب 1');
  const spare = (await a.state()).questions[1].id;
  await assert.rejects(pool.query(
    `INSERT INTO rounds (session_id, question_id, opened_at, deadline_at) VALUES ($1, $2, now(), now())`, [a.id, spare]), /one_open_round/);
  const outsider = (await b.state()).leaderboard[0].id;
  await assert.rejects(transaction(pool, (db) => db.query(
    `UPDATE rounds SET status = 'won', closed_at = now(), winner_id = $2 WHERE session_id = $1`, [a.id, outsider])), /foreign key/);
});
