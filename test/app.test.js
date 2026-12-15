import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { ChatAdapter } from '../src/adapters/adapter.js';
import { SimulatorAdapter } from '../src/adapters/simulator.js';
import { createClient, createTestDatabase, openSocket, question, startApp } from './helpers.js';

class FakeLiveAdapter extends ChatAdapter {
  calls = [];
  constructor() { super('fake-live'); }
  async openSession(id) { this.calls.push(['open', id]); }
  async closeSession(id) { this.calls.push(['close', id]); }
}

let database, app, live;
before(async () => {
  database = await createTestDatabase();
  live = new FakeLiveAdapter();
  app = await startApp(database.pool, { adapters: [new SimulatorAdapter(), live] });
});
after(async () => { await app.close(); await database.drop(); });

async function newHost() {
  const client = createClient(app.base);
  await client.ok('POST', '/register', { username: `host-${randomUUID().slice(0, 8)}`, password: 'password-123' });
  return client;
}

async function newSession(client, questions, { start = true } = {}) {
  const { id } = await client.ok('POST', '/sessions', { title: 'مسابقة' });
  for (const item of questions) await client.ok('POST', `/sessions/${id}/questions`, item);
  const overlay = await client.ok('POST', `/sessions/${id}/overlays`, { label: 'OBS' });
  if (start) await client.ok('POST', `/sessions/${id}/start`);
  return {
    id, overlay,
    act: (name, body) => client.ok('POST', `/sessions/${id}/${name}`, body),
    hostSocket: () => openSocket(app.base, `/ws/host?session=${id}`, { cookie: client.cookie }),
    overlaySocket: () => openSocket(app.base, `/ws/overlay?token=${overlay.token}`),
  };
}

test('full game: dashboard and overlay agree on round winner, leaderboard and final winner', async () => {
  const quiz = await newSession(await newHost(), [
    question('ما عاصمة فرنسا؟', ['باريس']), question('ما عاصمة اليابان؟', ['طوكيو']), question('كم ضلعًا للمثلث؟', ['3', 'ثلاثة'], { kind: 'tiebreak' }),
  ]);
  const [dashboard, overlay] = [quiz.hostSocket(), quiz.overlaySocket()];
  await Promise.all([dashboard.until((s) => s.step === 'ready'), overlay.until((s) => s.step === 'ready')]);

  await quiz.act('open');
  await overlay.until((s) => s.step === 'open' && s.question.text === 'ما عاصمة فرنسا؟');
  assert.equal(await dashboard.say('سارة', 'لندن'), 'wrong');
  assert.equal(await dashboard.say('خالد', 'بَاريس'), 'won');
  for (const screen of [dashboard, overlay]) {
    const state = await screen.until((s) => s.step === 'closed');
    assert.equal((state.question ?? state.current.round).winner, 'خالد');
    assert.deepEqual(state.leaderboard.map((entry) => [entry.name, entry.score]), [['خالد', 1]]);
  }

  await quiz.act('advance');
  await quiz.act('open');
  assert.equal(await dashboard.say('سارة', 'طوكيو'), 'won');
  assert.deepEqual(await quiz.act('finish'), { result: 'tiebreak' });
  const tie = await overlay.until((s) => s.step === 'choose_tiebreak');
  assert.deepEqual([...tie.tied].sort(), ['خالد', 'سارة']);

  await quiz.act('tiebreak', { questionId: dashboard.state.questions[2].id });
  await quiz.act('open');
  await overlay.until((s) => s.step === 'open' && s.question.kind === 'tiebreak' && s.question.eligible.length === 2);
  assert.equal(await dashboard.say('نورة', 'ثلاثة'), 'ineligible');
  assert.equal(await dashboard.say('سارة', 'ثلاثة'), 'won');
  assert.deepEqual(await quiz.act('finish'), { result: 'finished' });
  for (const screen of [dashboard, overlay]) {
    const state = await screen.until((s) => s.step === 'finished');
    assert.equal(state.winner, 'سارة');
    assert.deepEqual(state.leaderboard.map((entry) => [entry.name, entry.score]), [['سارة', 2], ['خالد', 1]]);
  }
  await Promise.all([dashboard.close(), overlay.close()]);
});

test('the overlay never receives unopened questions or answers of an open round', async () => {
  const quiz = await newSession(await newHost(), [question('سؤال سري', ['جواب سري']), question('سؤال لاحق', ['جواب لاحق'])]);
  const overlay = quiz.overlaySocket();
  await overlay.until((s) => s.step === 'ready');
  assert.ok(!JSON.stringify(overlay.messages).includes('سري'));
  await quiz.act('open');
  await overlay.until((s) => s.step === 'open');
  const seen = JSON.stringify(overlay.messages);
  assert.ok(seen.includes('سؤال سري') && !seen.includes('جواب') && !seen.includes('لاحق') && !seen.includes(quiz.overlay.token));
  await overlay.close();
});

test('an overlay that reconnects gets the current question, deadline and scores', async () => {
  const quiz = await newSession(await newHost(), [question('الأول', ['واحد']), question('الثاني', ['اثنان'])]);
  const dashboard = quiz.hostSocket();
  await dashboard.until(() => true);
  const first = quiz.overlaySocket();
  await first.until((s) => s.step === 'ready');
  await first.drop();

  await quiz.act('open');
  assert.equal(await dashboard.say('سارة', 'واحد'), 'won');
  await quiz.act('advance');
  await quiz.act('open');

  const second = quiz.overlaySocket();
  const state = await second.until(() => true);
  assert.equal(state.step, 'open');
  assert.equal(state.question.text, 'الثاني');
  assert.equal(state.question.deadline, dashboard.state.current.round.deadline);
  assert.deepEqual(state.leaderboard, [{ name: 'سارة', score: 1, rank: 1 }]);
  await Promise.all([second.close(), dashboard.close()]);
});

test('two parallel broadcasts stay inside their own screens', async () => {
  const [a, b] = await Promise.all([1, 2].map(async () => newSession(await newHost(), [question('سؤال', ['نعم'])])));
  const sockets = [a.hostSocket(), a.overlaySocket(), b.hostSocket(), b.overlaySocket()];
  const [hostA, screenA, hostB, screenB] = sockets;
  await Promise.all(sockets.map((socket) => socket.until(() => true)));
  await Promise.all([a.act('open'), b.act('open')]);
  assert.deepEqual(await Promise.all([hostA.say('فائز-أ', 'نعم'), hostB.say('فائز-ب', 'نعم')]), ['won', 'won']);
  await Promise.all([screenA, screenB].map((screen) => screen.until((s) => s.step === 'closed')));
  for (const [own, other, pair] of [['فائز-أ', 'فائز-ب', [hostA, screenA]], ['فائز-ب', 'فائز-أ', [hostB, screenB]]]) {
    for (const socket of pair) {
      const seen = JSON.stringify(socket.messages);
      assert.ok(seen.includes(own) && !seen.includes(other));
    }
  }
  await Promise.all(sockets.map((socket) => socket.close()));
});

test('a host cannot read, control or connect to another host\'s session', async () => {
  const quiz = await newSession(await newHost(), [question('س', ['ج'])]);
  const stranger = await newHost();
  for (const [method, path, body] of [
    ['GET', ''], ['POST', '/open'], ['POST', '/advance'], ['POST', '/finish'], ['POST', '/overlays', { label: 'x' }],
    ['POST', '/questions', question('س', ['ج'], { kind: 'tiebreak' })], ['DELETE', `/overlays/${quiz.overlay.id}`],
  ]) {
    assert.equal((await stranger.request(method, `/sessions/${quiz.id}${path}`, body)).status, 404, `${method} ${path}`);
  }
  assert.equal(await openSocket(app.base, `/ws/host?session=${quiz.id}`, { cookie: stranger.cookie }).closed, 4001);
  assert.equal(await openSocket(app.base, `/ws/host?session=${quiz.id}`).closed, 4001);
  assert.equal((await createClient(app.base).request('GET', '/sessions')).status, 401);
});

test('revoking one screen disconnects it at once and leaves the others running', async () => {
  const client = await newHost();
  const quiz = await newSession(client, [question('س', ['ج'])]);
  const other = await client.ok('POST', `/sessions/${quiz.id}/overlays`, { label: 'احتياطية' });
  const revoked = quiz.overlaySocket();
  const kept = openSocket(app.base, `/ws/overlay?token=${other.token}`);
  await Promise.all([revoked.until(() => true), kept.until(() => true)]);
  await client.ok('DELETE', `/sessions/${quiz.id}/overlays/${quiz.overlay.id}`);
  assert.equal(await revoked.closed, 4001);
  assert.equal(await quiz.overlaySocket().closed, 4001, 'and it cannot come back');
  await quiz.act('open');
  await kept.until((s) => s.step === 'open');
  await kept.close();
});

test('an overlay connection is read-only', async () => {
  const quiz = await newSession(await newHost(), [question('س', ['ج'])]);
  const [dashboard, overlay] = [quiz.hostSocket(), quiz.overlaySocket()];
  await Promise.all([dashboard.until(() => true), overlay.until(() => true)]);
  await quiz.act('open');
  overlay.chat('متسلل', 'ج');
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(await dashboard.say('سارة', 'ج'), 'won');
  await Promise.all([dashboard.close(), overlay.close()]);
});

test('any adapter can feed the engine, and is told when sessions open and close', async () => {
  const quiz = await newSession(await newHost(), [question('س', ['ج'])]);
  await quiz.act('open');
  const result = await live.emit(quiz.id, { eventId: 'live-1', viewer: { id: '42', name: 'متابع' }, text: 'ج' });
  assert.equal(result.outcome, 'won');
  await quiz.act('finish');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(live.calls.filter(([, id]) => id === quiz.id), [['open', quiz.id], ['close', quiz.id]]);
});

test('login, logout and cross-site protection', async () => {
  const username = `user-${randomUUID().slice(0, 8)}`;
  const first = createClient(app.base);
  await first.ok('POST', '/register', { username, password: 'password-123' });
  assert.equal((await first.request('POST', '/register', { username, password: 'password-123' })).status, 409);
  assert.equal((await first.request('POST', '/sessions', { title: 'x' }, { origin: 'https://evil.example' })).status, 400);

  const second = createClient(app.base);
  assert.equal((await second.request('POST', '/login', { username, password: 'wrong-password' })).status, 401);
  await second.ok('POST', '/login', { username, password: 'password-123' });
  const { id } = await second.ok('POST', '/sessions', { title: 'x' });
  const evil = openSocket(app.base, `/ws/host?session=${id}`, { cookie: second.cookie, origin: 'https://evil.example' });
  assert.equal(await evil.closed, 4001);

  const oldCookie = second.cookie;
  const socket = openSocket(app.base, `/ws/host?session=${id}`, { cookie: oldCookie });
  await socket.until(() => true);
  await second.ok('POST', '/logout');
  assert.equal(await socket.closed, 4001);
  assert.equal((await fetch(`${app.base}/api/me`, { headers: { cookie: oldCookie } })).status, 401);
  assert.equal((await first.request('GET', '/me')).status, 200, 'other logins stay valid');

  const guesses = await Promise.all(Array.from({ length: 14 }, () => createClient(app.base).request('POST', '/login', { username, password: 'bad-password' })));
  assert.ok(guesses.some((guess) => guess.status === 429));
});

test('seed questions are available and drafts are editable until the start', async () => {
  const client = await newHost();
  const bank = await client.ok('GET', '/bank');
  assert.ok(bank.length >= 10 && bank.every((item) => item.seed && item.answers.length));
  const quiz = await newSession(client, [question('قديم', ['ج'], { saveToBank: true })], { start: false });
  assert.equal((await client.ok('GET', '/bank')).length, bank.length + 1);
  const [item] = (await client.ok('GET', `/sessions/${quiz.id}`)).questions;
  await client.ok('PUT', `/sessions/${quiz.id}/questions/${item.id}`, question('جديد', ['ج', ' ج ', '']));
  const [edited] = (await client.ok('GET', `/sessions/${quiz.id}`)).questions;
  assert.deepEqual([edited.text, edited.answers], ['جديد', ['ج']]);
  assert.equal((await client.request('POST', `/sessions/${quiz.id}/questions`, question('س', ['  ']))).status, 400);
  assert.equal((await client.request('POST', `/sessions/${quiz.id}/questions`, question('س', ['ج'], { seconds: 2 }))).status, 400);
  await client.ok('DELETE', `/sessions/${quiz.id}/questions/${item.id}`);
  assert.equal((await client.request('POST', `/sessions/${quiz.id}/start`)).status, 409, 'needs a question');
});
