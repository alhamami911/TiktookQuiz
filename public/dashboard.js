import { connectLive, createCountdown, h, points } from '/shared.js';

const $ = (id) => document.getElementById(id);
const VIEWERS = ['سارة', 'خالد', 'نورة', 'فهد', 'ريم'];
const STATUS = { draft: 'قيد الإعداد', live: 'مباشرة', finished: 'منتهية' };
const OUTCOMES = {
  won: 'فاز بالجولة', wrong: 'إجابة خاطئة', late: 'وصلت بعد إغلاق الجولة', duplicate: 'مكرر، لم يُحتسب',
  ineligible: 'ليس من المتعادلين', no_round: 'لا توجد جولة مفتوحة', out_of_session: 'الجلسة منتهية',
  invalid: 'تعليق غير صالح', error: 'تعذر الإرسال',
};

let session = null; // latest state from the server
let live = null; // WebSocket of the open session
let bank = [];
let editingId = null;
let lastChat = null;
let autoplay = null; // token object of the running automatic demo

const countdown = createCountdown((left) => { $('timer').textContent = Math.ceil(left / 1000); });

// ------------------------------------------------------------------ requests

function showError(message) {
  $('error').hidden = !message;
  $('error').textContent = message ?? '';
}

async function api(method, path, body) {
  let response;
  try {
    response = await fetch(`/api${path}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body && JSON.stringify(body),
    });
  } catch {
    throw new Error('تعذر الاتصال بالخادم');
  }
  const result = await response.json().catch(() => ({}));
  if (response.ok) return result;
  if (response.status === 401 && path !== '/login') showView('login-view');
  throw new Error(result.error ?? 'حدث خطأ، أعد المحاولة');
}

const onSession = (method, path, body) => api(method, `/sessions/${session.id}${path}`, body);

/** Runs a user action once at a time and shows its error. */
async function run(button, action) {
  if (button?.disabled) return;
  showError();
  if (button) button.disabled = true;
  try {
    await action();
  } catch (error) {
    showError(error.message);
  } finally {
    if (button) button.disabled = false;
  }
}

const onClick = (id, action) => $(id).addEventListener('click', (event) => run(event.currentTarget, action));
const onSubmit = (id, action) => $(id).addEventListener('submit', (event) => {
  event.preventDefault();
  run(event.submitter, () => action(new FormData(event.target), event.target, event.submitter));
});

// ------------------------------------------------------------------ navigation

function showView(view) {
  for (const id of ['login-view', 'list-view', 'session-view']) $(id).hidden = id !== view;
  $('account').hidden = view === 'login-view';
}

function leaveSession() {
  live?.close();
  live = null;
  session = null;
  autoplay = null;
  lastChat = null;
  $('online').hidden = true;
  $('feed').replaceChildren();
  resetQuestionForm();
}

async function route() {
  leaveSession();
  showError();
  try {
    const target = location.hash;
    $('username').textContent = (await api('GET', '/me')).username;
    const id = target.match(/^#\/session\/([\w-]+)$/)?.[1];
    if (!id) {
      const sessions = await api('GET', '/sessions');
      if (location.hash !== target) return;
      renderList(sessions);
      return;
    }
    await loadBank();
    if (location.hash !== target) return;
    live = connectLive(`/ws/host?session=${id}`, {
      onMessage: receive,
      onOnline: (online) => { $('online').hidden = online; },
      onEnded: () => {
        location.hash = '#/';
        route();
      },
    });
  } catch (error) {
    if ($('login-view').hidden) showError(error.message);
  }
}

function receive(message) {
  if (message.type === 'state') {
    countdown.sync(message.serverNow);
    session = message.state;
    renderSession();
  } else if (message.type === 'chat') {
    const { viewer, text, outcome } = message.chat;
    $('feed').prepend(h('li', { 'data-outcome': outcome },
      h('span', { class: 'grow' }, h('strong', {}, h('bdi', {}, viewer)), ': ', h('bdi', {}, text)),
      h('span', { class: `outcome ${outcome}` }, OUTCOMES[outcome])));
    while ($('feed').children.length > 100) $('feed').lastChild.remove();
  } else if (message.type === 'chat_result' && ['invalid', 'error', 'out_of_session'].includes(message.outcome)) {
    showError(OUTCOMES[message.outcome]);
  }
}

// ------------------------------------------------------------------ session list

function renderList(sessions) {
  $('sessions').replaceChildren(...(sessions.length ? sessions.map((item) => h('li', {},
    h('a', { class: 'grow', href: `#/session/${item.id}` }, h('bdi', {}, item.title)),
    item.winner && h('span', {}, 'الفائز: ', h('bdi', {}, item.winner)),
    h('span', { class: 'tag' }, `الأسئلة: ${item.questions}`),
    h('span', { class: 'tag' }, STATUS[item.status]),
  )) : [h('li', { class: 'empty' }, 'لا توجد جلسات بعد. ابدأ بجلسة تجريبية جاهزة لترى كيف تعمل.')]));
  showView('list-view');
}

async function createSession(title) {
  const { id } = await api('POST', '/sessions', { title });
  await api('POST', `/sessions/${id}/overlays`, { label: 'الشاشة الرئيسية' });
  return id;
}

onSubmit('create-form', async (data, form) => {
  const id = await createSession(data.get('title'));
  form.reset();
  location.hash = `#/session/${id}`;
});

onClick('demo', async () => {
  const seeds = (await api('GET', '/bank')).filter((item) => item.seed).slice(0, 5);
  const id = await createSession('جلسة تجريبية');
  for (const [index, { text, answers, seconds }] of seeds.entries()) {
    await api('POST', `/sessions/${id}/questions`, { text, answers, seconds, kind: index < 4 ? 'regular' : 'tiebreak' });
  }
  location.hash = `#/session/${id}`;
});

onSubmit('login-form', async (data, form, button) => {
  await api('POST', button?.value === 'register' ? '/register' : '/login', Object.fromEntries(data));
  form.reset();
  await route();
});

onClick('logout', async () => {
  await api('POST', '/logout');
  leaveSession();
  location.hash = '#/';
  showView('login-view');
});

// ------------------------------------------------------------------ session page

const unusedTiebreaks = () => session.questions.filter((item) => item.kind === 'tiebreak' && !item.round && item.id !== session.current?.id);

/** Title, explanation and buttons for the current step. The first button is the natural next action. */
function describeStage() {
  const { step, current, phase } = session;
  const tiedNames = session.tied.join('، ');
  const label = current && (current.kind === 'tiebreak' ? 'السؤال الفاصل' : `السؤال ${current.number} من ${session.regularTotal}`);
  const finish = ['إنهاء الجلسة', () => onSession('POST', '/finish')];
  const pickTiebreak = unusedTiebreaks().map((item) => [`فاصل: ${item.text}`, () => onSession('POST', '/tiebreak', { questionId: item.id })]);
  const needTiebreak = pickTiebreak.length ? 'اختر السؤال الفاصل.' : 'أضف سؤالًا فاصلًا من النموذج بالأسفل.';

  switch (step) {
    case 'draft':
      return session.regularTotal
        ? { title: 'جاهزة للبدء', detail: 'بعد البدء لا يمكن تعديل الأسئلة الأساسية.', actions: [['بدء الجلسة', () => onSession('POST', '/start')]] }
        : { title: 'أضف أول سؤال', detail: 'اختر سؤالًا من البنك أو اكتب سؤالك.', actions: [] };
    case 'ready':
      return {
        title: current.text,
        detail: `${label}. لن يظهر السؤال للجمهور قبل بدء الجولة.${phase === 'tiebreak' ? ` يشارك فقط: ${tiedNames}` : ''}`,
        actions: [['بدء الجولة', () => onSession('POST', '/open')], ...(phase === 'regular' ? [earlyFinish(finish)] : pickTiebreak)],
      };
    case 'open':
      return {
        title: current.text,
        detail: `${label}. الإجابات المقبولة: ${current.answers.join('، ')}${current.round.eligible ? `. يشارك فقط: ${current.round.eligible.join('، ')}` : ''}`,
        actions: [],
      };
    case 'closed': {
      const { status, winner } = current.round;
      const title = status === 'won' ? `فاز بالجولة: ${winner}` : 'انتهى الوقت دون فائز';
      if (phase === 'tiebreak') {
        return status === 'won'
          ? { title, detail: 'حُسم التعادل.', actions: [finish] }
          : { title, detail: `ما زال التعادل قائمًا بين ${tiedNames}. ${needTiebreak}`, actions: pickTiebreak };
      }
      if (session.hasNext) return { title, detail: label, actions: [['السؤال التالي', () => onSession('POST', '/advance')], earlyFinish(finish)] };
      return tiedNames
        ? { title, detail: `انتهت الأسئلة بتعادل بين ${tiedNames}.`, actions: [['الانتقال إلى السؤال الفاصل', finish[1]]] }
        : { title, detail: 'انتهت الأسئلة الأساسية.', actions: [finish] };
    }
    case 'choose_tiebreak':
      return { title: `تعادل بين ${tiedNames}`, detail: needTiebreak, actions: pickTiebreak };
    default:
      return session.winner
        ? { title: `الفائز بالمسابقة: ${session.winner}`, detail: points(session.leaderboard[0].score), actions: [] }
        : { title: 'انتهت الجلسة دون فائز', detail: 'لم يحصل أي مشارك على نقاط.', actions: [] };
  }
}

/** Ending with questions left needs a second click, so one slip cannot end the broadcast. */
function earlyFinish([, action]) {
  return ['إنهاء الجلسة الآن', action, true];
}

function actionButton([label, action, needsConfirmation], index) {
  let armed = !needsConfirmation;
  return h('button', {
    type: 'button',
    class: index === 0 ? 'primary' : '',
    onclick(event) {
      const button = event.currentTarget;
      if (armed) { run(button, action); return; }
      armed = true;
      button.textContent = 'اضغط مجددًا لتأكيد الإنهاء';
      button.classList.add('danger');
    },
  }, label);
}

function renderSession() {
  const stage = describeStage();
  document.body.dataset.step = session.step;
  $('title').textContent = session.title;
  $('status').textContent = STATUS[session.status];
  $('stage-title').textContent = stage.title;
  $('stage-detail').textContent = stage.detail;
  $('stage-actions').replaceChildren(...stage.actions.map(actionButton));
  $('timer').hidden = session.step !== 'open';
  countdown.set(session.step === 'open' ? session.current.round.deadline : null);

  const isDraft = session.status === 'draft';
  // Once live, the only thing left to write is a tiebreak question, and only while the lead is tied.
  $('question-form').hidden = !isDraft && !(session.phase === 'tiebreak' && session.tied.length && session.step !== 'open');
  $('kind-field').hidden = !isDraft || editingId !== null;
  if (!isDraft) {
    if (editingId) resetQuestionForm();
    $('question-form').elements.kind.value = 'tiebreak';
    $('form-title').textContent = 'إضافة سؤال فاصل';
  } else if (!editingId) {
    $('form-title').textContent = 'إضافة سؤال';
  }

  $('questions').replaceChildren(...(session.questions.length ? session.questions.map((item) => h('li', {},
    h('span', { class: `grow ${item.id === session.current?.id ? 'current' : ''}` }, item.text,
      h('span', { class: 'sub' }, `${item.answers.join('، ')} · ${item.seconds} ث`)),
    item.kind === 'tiebreak' && h('span', { class: 'tag' }, 'فاصل'),
    item.round && h('span', { class: 'tag' }, { open: 'جارية', timeout: 'دون فائز', won: `فاز: ${item.round.winner}` }[item.round.status]),
    isDraft && h('button', { type: 'button', class: 'link', onclick: () => editQuestion(item) }, 'تعديل'),
    isDraft && h('button', { type: 'button', class: 'link danger', onclick: (event) => run(event.currentTarget, async () => {
      await onSession('DELETE', `/questions/${item.id}`);
      if (editingId === item.id) resetQuestionForm();
    }) }, 'حذف'),
  )) : [h('li', { class: 'empty' }, 'لا توجد أسئلة بعد.')]));

  $('leaderboard').replaceChildren(...(session.leaderboard.length ? session.leaderboard.map((entry) => h('li', {},
    h('span', { class: 'rank' }, String(entry.rank)), h('bdi', { class: 'grow' }, entry.name), h('strong', {}, points(entry.score)),
  )) : [h('li', { class: 'empty' }, 'يظهر الترتيب بعد أول إجابة صحيحة.')]));

  $('overlays').replaceChildren(...(session.overlays.length ? session.overlays.map((item) => {
    const url = `${location.origin}/overlay/${item.token}`;
    return h('li', {},
      h('span', { class: 'grow' }, item.label),
      h('a', { href: url, target: '_blank', rel: 'noopener' }, 'معاينة'),
      h('button', { type: 'button', class: 'link', onclick: (event) => copy(event.currentTarget, url) }, 'نسخ الرابط'),
      h('button', { type: 'button', class: 'link danger', onclick: (event) => run(event.currentTarget, () => onSession('DELETE', `/overlays/${item.id}`)) }, 'تعطيل'),
    );
  }) : [h('li', { class: 'empty' }, 'لا توجد شاشات مفعّلة.')]));

  $('simulator').hidden = session.status !== 'live';
  $('autoplay').textContent = autoplay ? 'إيقاف التشغيل التلقائي' : 'تشغيل الجلسة تلقائيًا';
  showView('session-view');
}

async function copy(button, url) {
  try {
    await navigator.clipboard.writeText(url);
    button.textContent = 'نُسخ';
    setTimeout(() => { button.textContent = 'نسخ الرابط'; }, 1500);
  } catch {
    showError(`انسخ الرابط يدويًا: ${url}`);
  }
}

onSubmit('overlay-form', async (data, form) => {
  await onSession('POST', '/overlays', { label: data.get('label') });
  form.reset();
});

// ------------------------------------------------------------------ question form

async function loadBank() {
  bank = await api('GET', '/bank');
  $('bank').replaceChildren(h('option', { value: '' }, 'أو اكتب سؤالًا جديدًا'), ...bank.map((item) => h('option', { value: item.id }, item.text)));
}

function fillQuestion({ text, answers, seconds }) {
  const { elements } = $('question-form');
  elements.text.value = text;
  elements.answers.value = answers.join('\n');
  elements.seconds.value = seconds;
}

function resetQuestionForm() {
  const wasTiebreak = $('question-form').elements.kind.value;
  editingId = null;
  $('question-form').reset();
  $('question-form').elements.kind.value = wasTiebreak;
  $('save-question').textContent = 'إضافة السؤال';
  $('cancel-edit').hidden = true;
  $('save-field').hidden = false;
  $('kind-field').hidden = session?.status !== 'draft';
  if (session?.status === 'draft') $('form-title').textContent = 'إضافة سؤال';
}

function editQuestion(item) {
  editingId = item.id;
  fillQuestion(item);
  $('form-title').textContent = 'تعديل السؤال';
  $('save-question').textContent = 'حفظ التعديل';
  $('cancel-edit').hidden = false;
  $('save-field').hidden = $('kind-field').hidden = true;
  $('question-form').elements.text.focus();
}

$('cancel-edit').addEventListener('click', resetQuestionForm);
$('bank').addEventListener('change', () => {
  const item = bank.find((entry) => entry.id === $('bank').value);
  if (item) fillQuestion(item);
});

onSubmit('question-form', async (data) => {
  const body = {
    text: data.get('text'), answers: data.get('answers').split('\n'), seconds: Number(data.get('seconds')),
    kind: data.get('kind'), saveToBank: data.has('saveToBank'),
  };
  if (editingId) await onSession('PUT', `/questions/${editingId}`, body);
  else await onSession('POST', '/questions', body);
  resetQuestionForm();
  if (body.saveToBank) await loadBank();
});

// ------------------------------------------------------------------ simulated chat

$('viewers').append(...VIEWERS.map((name) => h('option', { value: name })));

function sendChat(viewer, text, eventId = crypto.getRandomValues(new Uint32Array(4)).join('-')) {
  lastChat = { viewer, text, eventId };
  // The name doubles as the simulated account id, so the same name is always the same viewer.
  if (!live.send({ type: 'chat', eventId, viewer: { id: viewer, name: viewer }, text })) throw new Error('لا يوجد اتصال، لم يُرسل التعليق');
}

function correctAnswer() {
  if (!session.current) throw new Error('لا يوجد سؤال حالي');
  return session.current.answers[0];
}

const chosenViewer = () => $('chat-form').elements.viewer.value.trim() || VIEWERS[0];

onSubmit('chat-form', async (data, form) => {
  sendChat(chosenViewer(), data.get('text'));
  form.elements.text.value = '';
  form.elements.text.focus();
});
onClick('send-correct', async () => sendChat(chosenViewer(), correctAnswer()));
onClick('send-burst', async () => {
  const answer = correctAnswer();
  for (const viewer of VIEWERS) sendChat(viewer, answer);
});
onClick('send-duplicate', async () => {
  if (!lastChat) throw new Error('أرسل تعليقًا أولًا');
  sendChat(lastChat.viewer, lastChat.text, lastChat.eventId);
});

/** Plays the rest of the session with simulated viewers, stopping when the host must decide something. */
onClick('autoplay', async () => {
  if (autoplay) {
    autoplay = null;
    renderSession();
    return;
  }
  const mine = autoplay = {};
  renderSession();
  play(mine).catch((error) => { if (autoplay === mine) showError(error.message); }).finally(() => {
    if (autoplay !== mine) return;
    autoplay = null;
    if (session) renderSession();
  });
});

async function play(mine) {
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const running = () => autoplay === mine && session?.status === 'live';
  let turn = session.questions.filter((item) => item.round).length;
  while (running()) {
    const { step, current } = session;
    if (step === 'ready') {
      await onSession('POST', '/open');
    } else if (step === 'open') {
      const contenders = current.round.eligible ?? VIEWERS.slice(0, 2);
      await pause(1500);
      if (!running()) return;
      sendChat('ريم', 'لا أعرف');
      await pause(1000);
      if (!running()) return;
      const winner = contenders[turn++ % contenders.length];
      for (const viewer of [winner, ...VIEWERS.filter((name) => name !== winner)]) sendChat(viewer, current.answers[0]);
    } else if (step === 'closed' && session.phase === 'regular' && session.hasNext) {
      await onSession('POST', '/advance');
    } else if (step === 'choose_tiebreak' || (step === 'closed' && session.phase === 'tiebreak' && session.tied.length)) {
      const [next] = unusedTiebreaks();
      if (!next) return;
      await onSession('POST', '/tiebreak', { questionId: next.id });
    } else {
      await onSession('POST', '/finish');
    }
    await pause(2500);
  }
}

window.addEventListener('hashchange', route);
route();
