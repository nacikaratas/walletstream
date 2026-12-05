# ADR 0001: Event sourcing for wallets, compared with the CRUD double-entry ledger (ledger-core)

- Status: accepted
- Context: Day 01 (`ledger-core`) models money as a classic relational ledger. Day 04 models it as an event log. Both are valid; this records why they differ and when each wins.

## Context

A wallet needs: exact balances, a complete history, protection against concurrent overdrafts, and the ability to answer "what was the balance at 14:03 last Tuesday?".

`ledger-core` stores **current facts in tables** (journal entries and lines, immutable by trigger, balance derived with window functions and a materialised view). `walletstream` stores **what happened** as an append-only event log and derives everything else.

## Decision

Model each wallet as an event-sourced aggregate stored in PostgreSQL (`events` table, one stream per wallet) with CQRS projections for reads.

## Comparison

| Concern | CRUD double-entry ledger (`ledger-core`) | Event sourcing (`walletstream`) |
|---|---|---|
| Source of truth | Rows in `journal_entries` / `lines` | The `events` log; every other table is derived |
| Invariant ("debits = credits", "no overdraft") | Deferred constraint trigger inside the DB | Aggregate `decide` function (pure, unit-tested) + CHECK on the projection as a second line of defence |
| Concurrency control | `SERIALIZABLE` + retry on serialization failure | Optimistic concurrency: `UNIQUE(stream_id, version)`; the loser reloads and re-decides |
| Audit trail | Immutable rows; corrections are reversing entries | Built in: the log *is* the audit trail, nothing is ever updated |
| "State at time T" | Needs bitemporal columns or reconstruction from lines | `rehydrate(events where occurred_at <= T)`, no extra schema |
| Read path | Direct SQL on the ledger, always consistent | Projection (eventually consistent) or fold of the stream (consistent, `?consistent=true`) |
| Changing the model later | `ALTER TABLE` + data migration | Replay the log into a new projection; old events keep their shape (upcasting if event shapes change) |
| Cost | Familiar, fewer moving parts | A projector, checkpoints, lag, snapshots, replay tooling |

## Consequences

- Reads are **eventually consistent** by default. The API exposes the lag (`GET /admin/projections`) and offers a consistent read for read-your-writes needs.
- Hot aggregates serialise on `UNIQUE(stream_id, version)`: 50 parallel deposits to one wallet all succeed but cost retries (tested). A single very hot wallet is therefore the scaling limit; many wallets scale horizontally in the database.
- Stream length is bounded in cost by **snapshots** (default every 50 events; see `docs/database.md` for a 100,000-event measurement).
- Events are forever: a wrong event is corrected by appending a compensating event, never by editing. A trigger enforces this (UPDATE/DELETE/TRUNCATE on `events` raise).
- Choose the CRUD ledger when the questions are accounting reports across many accounts; choose event sourcing when the history and temporal questions are the product.
