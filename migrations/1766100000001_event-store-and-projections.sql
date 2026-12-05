-- Up Migration

-- ============================================================================
-- Write side: the append-only event store
-- ============================================================================
CREATE TABLE events (
  global_position bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id        uuid        NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  stream_id       uuid        NOT NULL,
  version         integer     NOT NULL CHECK (version >= 1),
  type            text        NOT NULL CHECK (type IN (
                    'WalletOpened','MoneyDeposited','MoneyWithdrawn','TransferSent',
                    'TransferReceived','WalletFrozen','WalletUnfrozen','WalletClosed')),
  data            jsonb       NOT NULL,
  metadata        jsonb       NOT NULL DEFAULT '{}'::jsonb,
  occurred_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- Transaction that wrote the row. Readers use it to know which positions are safe to consume (ADR 0002).
  tx_id           xid8        NOT NULL DEFAULT pg_current_xact_id(),
  -- THE optimistic-concurrency guard: two writers deciding from the same version cannot both win.
  CONSTRAINT events_stream_version_uq UNIQUE (stream_id, version)
);

-- Command idempotency enforced by the database: one event per (stream, commandId).
-- (every command produces at most one event per stream)
CREATE UNIQUE INDEX events_command_uq
  ON events (stream_id, (metadata ->> 'commandId'))
  WHERE (metadata ->> 'commandId') IS NOT NULL;

-- Projector read path: ordered by (tx_id, global_position), see ADR 0002.
CREATE INDEX events_tx_order_idx ON events (tx_id, global_position);

-- The log is append-only: no UPDATE, DELETE or TRUNCATE, not even for the table owner's application role.
CREATE FUNCTION events_forbid_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'events is append-only (% attempted)', TG_OP USING ERRCODE = 'restrict_violation';
END $$;

CREATE TRIGGER events_no_update_delete
  BEFORE UPDATE OR DELETE ON events
  FOR EACH ROW EXECUTE FUNCTION events_forbid_mutation();
CREATE TRIGGER events_no_truncate
  BEFORE TRUNCATE ON events
  FOR EACH STATEMENT EXECUTE FUNCTION events_forbid_mutation();

-- Wake projection workers. NOTIFY is delivered at COMMIT, so listeners never hear about rolled-back events.
-- Identical payloads inside one transaction are collapsed by PostgreSQL.
CREATE FUNCTION events_notify() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('wallet_events', NEW.stream_id::text);
  RETURN NEW;
END $$;

CREATE TRIGGER events_after_insert_notify
  AFTER INSERT ON events
  FOR EACH ROW EXECUTE FUNCTION events_notify();

-- Aggregate snapshots: a disposable cache of "state at version N" so loads do not replay the whole stream.
CREATE TABLE snapshots (
  stream_id  uuid        NOT NULL,
  version    integer     NOT NULL CHECK (version >= 1),
  state      jsonb       NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (stream_id, version)
);

-- ============================================================================
-- Read side: projections (CQRS). Fully derivable from `events`; can be dropped and rebuilt at any time.
-- ============================================================================
CREATE TABLE projection_checkpoints (
  name            text   PRIMARY KEY,
  tx_id           xid8   NOT NULL,
  global_position bigint NOT NULL,
  events_applied  bigint NOT NULL DEFAULT 0 CHECK (events_applied >= 0)
);
INSERT INTO projection_checkpoints (name, tx_id, global_position) VALUES ('wallets', '0'::xid8, 0);

CREATE TABLE wallet_balances (
  wallet_id  uuid        PRIMARY KEY,
  owner_name text        NOT NULL,
  currency   char(3)     NOT NULL CHECK (currency = upper(currency)),
  -- same invariant as the aggregate, enforced a second time where the data lives
  balance    bigint      NOT NULL DEFAULT 0 CHECK (balance >= 0),
  status     text        NOT NULL CHECK (status IN ('open','frozen','closed')),
  version    integer     NOT NULL CHECK (version >= 1),
  opened_at  timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);
CREATE INDEX wallet_balances_owner_idx ON wallet_balances (owner_name);

CREATE TABLE wallet_transactions (
  -- global_position of the source event: re-applying an event can never double-count it
  position             bigint      PRIMARY KEY,
  wallet_id            uuid        NOT NULL REFERENCES wallet_balances (wallet_id),
  type                 text        NOT NULL CHECK (type IN ('deposit','withdrawal','transfer_out','transfer_in')),
  amount               bigint      NOT NULL CHECK (amount > 0),
  balance_after        bigint      NOT NULL CHECK (balance_after >= 0),
  counterparty_wallet_id uuid,
  reference            text,
  occurred_at          timestamptz NOT NULL
);
-- "latest N transactions of a wallet" is an index-only walk, newest first.
CREATE INDEX wallet_transactions_wallet_idx ON wallet_transactions (wallet_id, position DESC);
