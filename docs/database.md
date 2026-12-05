# Database design

PostgreSQL 16. Schema is plain SQL in [`migrations/`](../migrations), applied with `node-pg-migrate`; queries go through Kysely.

## ER diagram

```mermaid
erDiagram
    events {
        bigint global_position PK "identity, ordering key of the log"
        uuid event_id UK
        uuid stream_id "one stream per wallet"
        int version "1..n inside the stream"
        text type "CHECK in (8 event types)"
        jsonb data
        jsonb metadata "commandId for idempotency"
        timestamptz occurred_at
        xid8 tx_id "writer transaction, see ADR 0002"
    }
    snapshots {
        uuid stream_id PK
        int version PK
        jsonb state
    }
    projection_checkpoints {
        text name PK
        xid8 tx_id
        bigint global_position
        bigint events_applied
    }
    wallet_balances {
        uuid wallet_id PK
        text owner_name
        char3 currency
        bigint balance "CHECK >= 0"
        text status
        int version
    }
    wallet_transactions {
        bigint position PK "= events.global_position"
        uuid wallet_id FK
        text type
        bigint amount "CHECK > 0"
        bigint balance_after "CHECK >= 0"
        uuid counterparty_wallet_id
    }
    events ||--o{ snapshots : "derived cache of a stream"
    events ||..o{ wallet_transactions : "projected into"
    wallet_balances ||--o{ wallet_transactions : has
    projection_checkpoints ||..|| wallet_balances : "tracks progress of"
```

The first two tables are the **write side** (authoritative). `wallet_balances`, `wallet_transactions` and the checkpoint are the **read side**: they can be truncated and rebuilt from `events` at any moment (`POST /admin/projections/rebuild`).

## Constraints that enforce the model

| Where | Constraint | What it guarantees |
|---|---|---|
| `events` | `UNIQUE (stream_id, version)` | Optimistic concurrency: two writers deciding from the same version cannot both win |
| `events` | partial `UNIQUE (stream_id, (metadata->>'commandId')) WHERE ... IS NOT NULL` | A command is applied at most once per stream, even when two copies race |
| `events` | `BEFORE UPDATE OR DELETE` row trigger + `BEFORE TRUNCATE` statement trigger | The log is append-only; history cannot be rewritten |
| `events` | `CHECK (type IN (...))`, `CHECK (version >= 1)` | No unknown event types in the log |
| `events` | `AFTER INSERT` trigger -> `pg_notify('wallet_events', stream_id)` | Wakes projectors at COMMIT; rolled-back events never notify |
| `wallet_balances` | `CHECK (balance >= 0)` | The no-overdraft rule a second time, on the projection |
| `wallet_transactions` | `PRIMARY KEY (position)` | Re-applying an event cannot create a second row |
| `wallet_transactions` | `FK wallet_id -> wallet_balances` | No history for unknown wallets |

## Indexes and why

| Index | Serves | Why |
|---|---|---|
| `events_stream_version_uq (stream_id, version)` | Aggregate load (`WHERE stream_id = ? AND version >= ?`) and the concurrency guard | One index is both the correctness mechanism and the hot read path |
| `events_tx_order_idx (tx_id, global_position)` | Projector batches | The batch predicate is a row comparison `(tx_id, global_position) > (?, ?)`; a btree on the same columns turns it into an index range scan |
| `events_command_uq` (partial, on `stream_id, metadata->>'commandId'`) | Idempotency probe | Tiny (16 kB at 500k events) because only events carrying a `commandId` are indexed |
| `snapshots (stream_id, version)` PK | Latest snapshot | Backward index scan, `LIMIT 1` |
| `wallet_transactions (wallet_id, position DESC)` | "Latest N transactions of a wallet" | Newest-first index walk, no sort |
| `wallet_balances (owner_name)` | Lookups by owner | Cheap, read model only |

## Measured on 500,001 events

Scratch database: one hot stream of 100,000 events plus 4,000 streams of 100 events. Reproduce with `npm run screenshots` (needs the compose stack). Raw output: [`explain-event-store.txt`](explain-event-store.txt). Sizes: table 75 MB, `events_stream_version_uq` 22 MB, `events_tx_order_idx` 15 MB, partial command index 16 kB.

| Query | Plan | Execution time |
|---|---|---|
| Load the hot aggregate, **full replay** (100,000 rows) | Parallel scan + merge | **~77 ms** |
| Load the same aggregate with a **snapshot** at v99,990 (tail of 10 events) | Index scan on `events_stream_version_uq` | **~0.07 ms** |
| Latest snapshot lookup | Backward scan on the snapshot PK | ~0.04 ms |
| Projector batch: next 500 safe events | Index scan on `events_tx_order_idx` using the row comparison | ~0.2 ms |
| Idempotency probe by `commandId` | Index scan on `events_command_uq` | ~0.03 ms |

Snapshot loading is roughly **1000x** cheaper than replaying a 100k-event stream; that gap is why `SNAPSHOT_EVERY` exists.

```
Index Scan using events_tx_order_idx on events (actual time=0.032..0.126 rows=500 loops=1)
  Index Cond: ((ROW(tx_id, global_position) > ROW('1001'::xid8, '400000'::bigint))
               AND (tx_id < pg_snapshot_xmin(pg_current_snapshot())))
  Buffers: shared hit=14 read=1
Execution Time: 0.221 ms
```

## Techniques on show

- Append-only log enforced in the database (triggers), not just by convention.
- Optimistic concurrency through a unique constraint; transactional multi-stream append with deterministic lock order.
- `xid8` + `pg_snapshot_xmin` to read an ordered log safely while writers commit out of order (ADR 0002).
- `LISTEN/NOTIFY` fed by a trigger; `FOR UPDATE SKIP LOCKED` to elect the active projector.
- Partial unique expression index for idempotency; `CHECK` constraints mirroring domain invariants on the read side.
- Bulk `INSERT ... SELECT generate_series` for realistic data volumes in the EXPLAIN evidence.
