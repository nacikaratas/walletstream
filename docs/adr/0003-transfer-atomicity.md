# ADR 0003: A transfer is one database transaction across two streams, not a saga

- Status: accepted

## Context

A transfer changes two aggregates (two streams): `TransferSent` on the source wallet and `TransferReceived` on the destination. Strict event-sourcing orthodoxy says one transaction per aggregate, with a process manager / saga coordinating the two. `payflow` (Day 03) shows that pattern for the case where the other side is an external system.

## Decision

Both events are appended in **one PostgreSQL transaction**, each stream guarded by its own `expectedVersion`. Either both land or neither does. The two aggregates are decided together by a pure function (`transfer(from, to, ...)`) that also checks currency match and funds.

Deadlocks are avoided by appending streams in a fixed order (sorted by stream id), so opposite-direction transfers between the same two wallets take their locks in the same order. A test fires 60 crossing transfers between two wallets and asserts no deadlock and conserved money.

Idempotency: the transfer id is the `commandId`, stored on both events; `UNIQUE(stream_id, commandId)` (partial unique index) makes a duplicate request a no-op even when two copies race.

## Consequences

- No intermediate state ("sent but not received") ever exists, so there is no compensation logic and no money in flight.
- Both wallets must live in the same database. Sharding wallets across databases would require replacing this with a saga (reserve, credit, confirm / compensate).
- A conflict on either stream rolls back both and the whole decision is retried with fresh state.
