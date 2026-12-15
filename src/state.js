const OVERLAY_LEADERBOARD_SIZE = 5;

/** Full state for the session owner. One SQL statement, so it is always a consistent snapshot. */
export async function loadHostState(db, sessionId) {
  const { rows } = await db.query(
    `SELECT s.*,
      (SELECT coalesce(json_agg(json_build_object(
          'id', q.id, 'kind', q.kind, 'text', q.text, 'answers', q.answers, 'seconds', q.duration_seconds,
          'round', CASE WHEN r.id IS NULL THEN NULL ELSE json_build_object(
            'status', r.status, 'eligibleIds', r.eligible_ids, 'winnerId', r.winner_id, 'winningText', r.winning_text,
            'deadline', round(extract(epoch FROM r.deadline_at) * 1000)) END
        ) ORDER BY q.position), '[]')
        FROM session_questions q LEFT JOIN rounds r ON r.question_id = q.id WHERE q.session_id = s.id) AS questions,
      (SELECT coalesce(json_agg(json_build_object('id', p.id, 'name', p.name, 'score', p.score) ORDER BY p.score DESC, p.name, p.id), '[]')
        FROM participants p WHERE p.session_id = s.id) AS leaderboard,
      (SELECT coalesce(json_agg(json_build_object('id', o.id, 'label', o.label, 'token', o.token) ORDER BY o.created_at), '[]')
        FROM overlays o WHERE o.session_id = s.id AND o.revoked_at IS NULL) AS overlays
     FROM sessions s WHERE s.id = $1`,
    [sessionId],
  );
  const session = rows[0];
  if (!session) return null;

  const { leaderboard } = session;
  const nameOf = (id) => leaderboard.find((entry) => entry.id === id)?.name ?? null;
  for (const entry of leaderboard) entry.rank = 1 + leaderboard.filter((other) => other.score > entry.score).length;

  const totals = { regular: 0, tiebreak: 0 };
  const questions = session.questions.map(({ round, ...question }) => ({
    ...question,
    number: ++totals[question.kind],
    round: round && {
      status: round.status,
      deadline: Number(round.deadline),
      winner: nameOf(round.winnerId),
      winningText: round.winningText,
      eligible: round.eligibleIds?.map(nameOf) ?? null,
    },
  }));
  const current = questions.find((question) => question.id === session.current_question_id) ?? null;
  const leaders = leaderboard.filter((entry) => entry.rank === 1);

  return {
    id: session.id,
    title: session.title,
    status: session.status,
    phase: session.phase,
    step: stepOf(session, current),
    questions,
    current,
    regularTotal: totals.regular,
    hasNext: questions.some((question) => question.kind === 'regular' && !question.round && question.id !== current?.id),
    tied: leaders.length > 1 ? leaders.map((entry) => entry.name) : [],
    leaderboard,
    winner: nameOf(session.winner_id),
    overlays: session.overlays,
  };
}

function stepOf(session, current) {
  if (session.status !== 'live') return session.status;
  if (!current) return 'choose_tiebreak';
  if (!current.round) return 'ready';
  return current.round.status === 'open' ? 'open' : 'closed';
}

/**
 * What a broadcast screen may know. Built field by field: the question text stays hidden until
 * its round opens, and the accepted answer until the round closes.
 */
export function toOverlayState(state) {
  const { current, step } = state;
  return {
    title: state.title,
    phase: state.phase,
    step,
    regularTotal: state.regularTotal,
    tied: state.tied,
    winner: state.winner,
    leaderboard: state.leaderboard.slice(0, OVERLAY_LEADERBOARD_SIZE).map(({ name, score, rank }) => ({ name, score, rank })),
    question: current && {
      kind: current.kind,
      number: current.number,
      seconds: current.seconds,
      text: current.round ? current.text : null,
      answer: step === 'closed' ? current.answers[0] : null,
      status: current.round?.status ?? null,
      deadline: current.round?.deadline ?? null,
      winner: current.round?.winner ?? null,
      eligible: current.round?.eligible ?? null,
    },
  };
}
