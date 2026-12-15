CREATE TABLE hosts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  username text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE logins (
  token_hash text PRIMARY KEY,
  host_id uuid NOT NULL REFERENCES hosts ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);

-- Reusable question bank. host_id IS NULL marks the shared seed questions.
CREATE TABLE questions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  host_id uuid REFERENCES hosts ON DELETE CASCADE,
  seed_key text UNIQUE,
  text text NOT NULL,
  answers text[] NOT NULL CHECK (cardinality(answers) > 0),
  duration_seconds int NOT NULL CHECK (duration_seconds BETWEEN 5 AND 300),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  host_id uuid NOT NULL REFERENCES hosts ON DELETE CASCADE,
  title text NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'live', 'finished')),
  phase text NOT NULL DEFAULT 'regular' CHECK (phase IN ('regular', 'tiebreak')),
  current_question_id uuid,
  winner_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz
);
CREATE INDEX ON sessions (host_id, created_at DESC);

-- A copy, so editing the bank never rewrites the history of a session.
CREATE TABLE session_questions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL REFERENCES sessions ON DELETE CASCADE,
  position int NOT NULL,
  kind text NOT NULL DEFAULT 'regular' CHECK (kind IN ('regular', 'tiebreak')),
  text text NOT NULL,
  answers text[] NOT NULL CHECK (cardinality(answers) > 0),
  duration_seconds int NOT NULL CHECK (duration_seconds BETWEEN 5 AND 300),
  UNIQUE (session_id, position),
  UNIQUE (session_id, id)
);

-- Only viewers who have won a round get a row here.
CREATE TABLE participants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL REFERENCES sessions ON DELETE CASCADE,
  source text NOT NULL,
  external_id text NOT NULL,
  name text NOT NULL,
  score int NOT NULL DEFAULT 0 CHECK (score >= 0),
  UNIQUE (session_id, source, external_id),
  UNIQUE (session_id, id)
);

CREATE TABLE rounds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL REFERENCES sessions ON DELETE CASCADE,
  question_id uuid NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'won', 'timeout')),
  -- NULL: everyone may answer. Tiebreakers list the tied leaders.
  eligible_ids uuid[],
  opened_at timestamptz NOT NULL,
  deadline_at timestamptz NOT NULL,
  closed_at timestamptz,
  winner_id uuid,
  winning_text text,
  CHECK ((status = 'won') = (winner_id IS NOT NULL)),
  CHECK ((status = 'open') = (closed_at IS NULL)),
  FOREIGN KEY (session_id, question_id) REFERENCES session_questions (session_id, id) ON DELETE CASCADE,
  FOREIGN KEY (session_id, winner_id) REFERENCES participants (session_id, id)
);
CREATE UNIQUE INDEX one_open_round_per_session ON rounds (session_id) WHERE status = 'open';

ALTER TABLE sessions
  ADD FOREIGN KEY (id, current_question_id) REFERENCES session_questions (session_id, id),
  ADD FOREIGN KEY (id, winner_id) REFERENCES participants (session_id, id);

-- Every comment is recorded, so a redelivered event is recognised even in a later round.
CREATE TABLE chat_events (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES sessions ON DELETE CASCADE,
  source text NOT NULL,
  event_id text NOT NULL,
  viewer_id text NOT NULL,
  viewer_name text NOT NULL,
  text text NOT NULL,
  received_at timestamptz NOT NULL,
  round_id uuid REFERENCES rounds ON DELETE CASCADE,
  outcome text NOT NULL,
  UNIQUE (session_id, source, event_id)
);

-- One revocable read-only token per broadcast screen.
CREATE TABLE overlays (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL REFERENCES sessions ON DELETE CASCADE,
  label text NOT NULL,
  token text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);
