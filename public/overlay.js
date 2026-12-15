import { connectLive, createCountdown, h, points } from '/shared.js';

const $ = (id) => document.getElementById(id);
const token = location.pathname.split('/').pop();
let roundMs = 1;

const countdown = createCountdown((left) => {
  const seconds = Math.ceil(left / 1000);
  $('seconds').textContent = seconds;
  $('seconds').classList.toggle('hurry', seconds <= 5);
  $('fill').style.transform = `scaleX(${Math.min(1, left / roundMs)})`;
});

/** What to show for each step: { label, headline, detail, tone, rule }. */
function describe(state) {
  const { question, step } = state;
  const isTiebreak = state.phase === 'tiebreak';
  const label = question && (isTiebreak ? 'السؤال الفاصل' : `السؤال ${question.number} من ${state.regularTotal}`);
  const tiedNames = state.tied.join('، ');
  switch (step) {
    case 'draft':
      return { label: 'قريبًا', headline: state.title };
    case 'ready':
      return { label, headline: 'استعدوا للسؤال', detail: isTiebreak ? `للمتعادلين فقط: ${tiedNames}` : null, rule: true };
    case 'open':
      return { label, headline: question.text, detail: question.eligible && `للمتعادلين فقط: ${question.eligible.join('، ')}`, rule: true };
    case 'closed':
      return question.status === 'won'
        ? { label: 'الفائز بالسؤال', headline: question.winner, detail: `الإجابة الصحيحة: ${question.answer}`, tone: 'won' }
        : { label: 'انتهى الوقت', headline: 'لا فائز في هذا السؤال', detail: `الإجابة الصحيحة: ${question.answer}`, tone: 'timeout' };
    case 'choose_tiebreak':
      return { label: 'تعادل في الصدارة', headline: tiedNames, detail: 'سؤال فاصل يحسم الفوز' };
    default:
      return state.winner
        ? { label: 'الفائز بالمسابقة', headline: state.winner, detail: points(state.leaderboard[0].score), tone: 'won' }
        : { label: 'انتهت المسابقة', headline: 'لا فائز في هذه الجلسة', tone: 'timeout' };
  }
}

function show(id, text) {
  $(id).hidden = !text;
  $(id).textContent = text ?? '';
}

function render(state) {
  const view = describe(state);
  const isOpen = state.step === 'open';
  document.body.dataset.step = state.step;
  $('card').dataset.tone = view.tone ?? '';
  show('label', view.label);
  show('headline', view.headline);
  show('detail', view.detail);
  $('headline').classList.toggle('long', view.headline.length > 70);
  $('rule').hidden = !view.rule;
  $('seconds').hidden = $('bar').hidden = !isOpen;
  roundMs = (state.question?.seconds ?? 1) * 1000;
  countdown.set(isOpen ? state.question.deadline : null);

  $('board').hidden = state.leaderboard.length === 0;
  $('rows').replaceChildren(...state.leaderboard.map((entry) => h('li', {},
    h('span', { class: 'rank' }, String(entry.rank)), h('bdi', { class: 'name' }, entry.name), h('span', { class: 'score' }, points(entry.score)))));
  $('screen').hidden = false;
}

connectLive(`/ws/overlay?token=${encodeURIComponent(token)}`, {
  onMessage(message) {
    countdown.sync(message.serverNow);
    render(message.state);
  },
  // A short disconnection keeps the last picture on air. A revoked link clears the screen.
  onEnded() {
    $('screen').hidden = true;
    document.body.dataset.step = 'ended';
  },
});
