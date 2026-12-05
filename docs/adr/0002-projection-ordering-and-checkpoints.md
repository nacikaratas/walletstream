# ADR 0002: How the projector orders events and stays correct while writers commit concurrently

- Status: accepted (revised after a real bug, see "What went wrong")

## Context

The read model is built by a projector that consumes the event log and remembers a checkpoint. The obvious design, `WHERE global_position > :checkpoint ORDER BY global_position`, is **unsafe in PostgreSQL**:

`global_position` is an identity column. It is assigned when a row is *inserted*, but rows become *visible* when their transaction *commits*. Two writers can interleave:

```
tx A  INSERT -> position 6   (still open)
tx B  INSERT -> position 7   COMMIT
projector reads: sees 7, stores checkpoint = 7
tx A  COMMIT                 position 6 is now behind the checkpoint: lost forever
```

## Decision

1. Every event stores the id of the transaction that wrote it: `tx_id xid8 DEFAULT pg_current_xact_id()`.
2. The projector consumes events ordered by `(tx_id, global_position)` and **only those with `tx_id < pg_snapshot_xmin(pg_current_snapshot())`**, i.e. older than the oldest transaction still running. Everything below that horizon is finished, so nothing can later appear behind the checkpoint.
3. The checkpoint is the pair `(tx_id, global_position)` of the last applied event, stored in `projection_checkpoints`.
4. One batch = one database transaction: apply the events to the read model **and** advance the checkpoint. A crash between the two is impossible, so each event takes effect exactly once. `wallet_transactions.position` is a primary key as a second guard.
5. Several projector instances are safe: the checkpoint row is claimed with `FOR UPDATE SKIP LOCKED`; the losers do nothing.
6. `LISTEN/NOTIFY` (a trigger on `events`) wakes the projector at COMMIT time; a poll timer is only a safety net for a missed notification.

Per-stream order is preserved: a writer can only append version *n+1* after it has *read* version *n* committed, so its transaction id is necessarily newer than the writer of version *n*.

## What went wrong (and the regression test)

The first implementation selected `tx_id::text AS tx_id` and then wrote `ORDER BY tx_id`. In SQL an unqualified `ORDER BY` name resolves to the **output column first**, so the sort was on the *text*: `'1002' < '976'`. As soon as transaction ids crossed a digit boundary under write contention, the projector applied a wallet's events out of order, a balance went negative and the CHECK constraint on the projection rejected the batch, stalling the projector.

It passed every deterministic test because ids stayed in a narrow range. The fix qualifies the column (`ORDER BY events.tx_id`) and renames the alias. `test/integration/live-projection.test.ts` now runs the projector live while 40 writers race and asserts that every `balance_after` equals the running sum in position order.

## Consequences

- A long-running open transaction anywhere in the database holds back the horizon and therefore the projection (lag grows). That is the price of never skipping events; monitor `lag`.
- Gaps in `global_position` are normal (rolled-back inserts consume identities). Nothing relies on contiguity.
- The same mechanism makes full replay trivial: reset the checkpoint to `(0, 0)` and run the same batches (`POST /admin/projections/rebuild`).
