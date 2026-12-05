# walletstream

[![CI](https://github.com/nacikaratas/walletstream/actions/workflows/ci.yml/badge.svg)](https://github.com/nacikaratas/walletstream/actions/workflows/ci.yml)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6)
![NestJS](https://img.shields.io/badge/NestJS-11-e0234e)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16-336791)
![Tests](https://img.shields.io/badge/tests-63%20passing-brightgreen)
![License](https://img.shields.io/badge/license-MIT-blue)

**An event-sourced digital wallet on plain PostgreSQL: append-only event store, optimistic concurrency, snapshots, CQRS projections fed by `LISTEN/NOTIFY`, full replay and time travel.**

Day 04 of a 15-project series on fintech / ERP backend engineering. Day 01 ([`ledger-core`](https://github.com/nacikaratas/ledger-core)) models money as a CRUD double-entry ledger; this project models the same domain as an event log and [compares the two](docs/adr/0001-event-sourcing-vs-crud-ledger.md).

![Console](docs/screenshots/01-console-overview.png)

| Time travel (drag back through the event stream) | 40 parallel withdrawals, one balance |
|---|---|
| ![Time travel](docs/screenshots/02-time-travel.png) | ![Concurrency](docs/screenshots/03-concurrent-withdrawals.png) |

| Replay: rebuild the read model from event #1 | Snapshot vs full replay on a 100k-event stream |
|---|---|
| ![Replay](docs/screenshots/04-projection-replay.png) | ![Snapshots](docs/screenshots/06-explain-snapshot-vs-replay.png) |

More: [Swagger UI](docs/screenshots/05-swagger-ui.png), [projector + idempotency EXPLAIN](docs/screenshots/07-explain-projector-and-idempotency.png).

## Features

- **Append-only event store** in one `events` table. `UPDATE`, `DELETE` and `TRUNCATE` are rejected by triggers.
- **Optimistic concurrency** with `UNIQUE(stream_id, version)`: losers reload, re-decide and retry (bounded, with jitter).
- **Pure aggregate** (`decide` / `evolve` functions, no framework imports): open, deposit, withdraw, freeze, unfreeze, close, transfer. No overdrafts, currency checks, closed is terminal.
- **Atomic transfers** across two streams in one transaction, deadlock-free (ADR 0003).
- **Idempotent commands**: `Idempotency-Key` header becomes a `commandId`; a partial unique index makes duplicates a no-op even when they race.
- **Snapshots** every N events; loading uses snapshot + tail (about 1000x cheaper than replaying 100k events, measured in [`docs/database.md`](docs/database.md)).
- **CQRS projections** (`wallet_balances`, `wallet_transactions`) updated by a projector woken through `LISTEN/NOTIFY`, with a poll fallback and an exactly-once checkpoint.
- **Safe ordering under concurrent commits** (`xid8` + `pg_snapshot_xmin`, ADR 0002) including the story of the real bug that design came out of.
- **Replay**: `POST /admin/projections/rebuild` drops the read model and rebuilds it from event #1.
- **Time travel**: `GET /wallets/:id/at?version=n` or `?at=<timestamp>`.
- **Consistent reads on demand**: `GET /wallets/:id?consistent=true` folds the stream instead of using the projection.
- **Next.js console**: wallets, commands, history, event stream, balance curve with a time-travel slider, projection lag, one-click rebuild.

## Architecture

```mermaid
flowchart LR
    subgraph Client
      UI[Next.js console]
      API_USER[curl / Swagger]
    end
    subgraph API[NestJS API: interface layer]
      CMD[Command endpoints]
      QRY[Query endpoints]
    end
    subgraph APP[Application layer]
      SVC[WalletService<br/>load -> decide -> append -> retry]
    end
    subgraph DOM[Domain: pure functions]
      AGG[Wallet aggregate<br/>decide / evolve]
    end
    subgraph PG[(PostgreSQL)]
      EV[(events<br/>append-only)]
      SN[(snapshots)]
      RM[(wallet_balances<br/>wallet_transactions)]
      CP[(projection_checkpoints)]
    end
    PRJ[Projector<br/>LISTEN wallet_events + poll]

    UI --> CMD & QRY
    API_USER --> CMD & QRY
    CMD --> SVC --> AGG
    SVC -- "append(expectedVersion)" --> EV
    SVC <-- "latest snapshot" --> SN
    EV -- "trigger: NOTIFY at COMMIT" --> PRJ
    PRJ -- "batch + checkpoint in one tx" --> RM
    PRJ --- CP
    QRY -- "eventually consistent" --> RM
    QRY -- "?consistent=true / time travel" --> SVC
```

Dependencies point inwards: `interface -> application -> domain`; `infrastructure` implements the application ports (`EventStore`, `SnapshotStore`, `ReadModel`, `ProjectionControl`). The composition root is [`src/composition.ts`](src/composition.ts).

## Tech stack

TypeScript (strict) · NestJS 11 · PostgreSQL 16 · Kysely + `node-pg-migrate` (plain SQL migrations) · zod · Jest + Testcontainers · Next.js 15 · Docker Compose · GitHub Actions.

## Quick start

```bash
docker compose up --build
```

- Console: <http://localhost:3001>
- API + Swagger: <http://localhost:3000/docs>

Local development without Docker for the app (PostgreSQL still needed):

```bash
docker compose up -d db
cp .env.example .env           # DATABASE_URL points at localhost:5432
npm install
npm run migrate
npm run dev                    # API on :3000, projector in-process
cd web && npm install && npm run dev   # console on :3001
```

## API examples

```bash
# open a wallet
curl -s -X POST localhost:3000/wallets -H 'content-type: application/json' \
  -d '{"ownerName":"Ada Lovelace","currency":"EUR"}'
# {"walletId":"7c0e...","version":1,"balance":0,"status":"open","eventsAppended":1,"replayed":false}

# deposit 125.00 EUR (amounts are minor units); safe to retry with the same key
curl -s -X POST localhost:3000/wallets/$ID/deposit -H 'content-type: application/json' \
  -H 'Idempotency-Key: pay-2026-12-001' -d '{"amount":12500,"reference":"salary"}'

# transfer, atomic across two streams
curl -s -X POST localhost:3000/transfers -H 'content-type: application/json' \
  -d "{\"fromWalletId\":\"$A\",\"toWalletId\":\"$B\",\"amount\":4000,\"reference\":\"rent\"}"

# read model (fast) vs event store (authoritative)
curl -s localhost:3000/wallets/$ID
curl -s "localhost:3000/wallets/$ID?consistent=true"

# time travel
curl -s "localhost:3000/wallets/$ID/at?version=3"
curl -s "localhost:3000/wallets/$ID/at?at=2026-12-05T10:00:00Z"

# raw stream, history, projection health, replay
curl -s localhost:3000/wallets/$ID/events
curl -s localhost:3000/wallets/$ID/transactions
curl -s localhost:3000/admin/projections
curl -s -X POST localhost:3000/admin/projections/rebuild
```

Errors share one shape: `{"error":{"code":"INSUFFICIENT_FUNDS","message":"...","details":{...}}}` (422 for rule violations, 409 for conflicts, 400 for validation, 404 for unknown wallets).

## Tests

```bash
npm run test:unit       # 32 unit tests, domain coverage 100% (threshold 80%)
npm run test:cov
npx jest test/integration --runInBand   # 31 tests on real PostgreSQL via Testcontainers (Docker required)
```

63 tests in total. Highlights:

- 50 concurrent deposits to one wallet: all applied once, versions contiguous.
- 100 concurrent withdrawals from a balance of 500: exactly 50 succeed, never overdrawn.
- 60 crossing transfers between two wallets: no deadlock, money conserved.
- 20 parallel copies of the same command: applied once.
- Append-only triggers reject UPDATE / DELETE / TRUNCATE.
- A writer that commits after a later position is **not skipped** by the projector.
- Live projector under write contention equals the aggregate (regression test for ADR 0002's bug).
- Rebuilding from event #1 reproduces the read model byte for byte; a wiped read model is restored from the log.

## Project structure

```
src/
  domain/          wallet aggregate (decide/evolve), events, errors. No framework imports.
  application/     WalletService (commands, retries, snapshots, time travel), ports, projection mapping
  infrastructure/  Kysely adapters: event store, snapshot store, read model, projector (LISTEN/NOTIFY)
  interface/http/  controllers, zod schemas, exception filter
  composition.ts   wires ports to adapters
migrations/        versioned plain-SQL migrations
test/unit|integration|support
web/               Next.js console
docs/              ADRs, database design, screenshots, EXPLAIN evidence
```

## Engineering decisions

- [ADR 0001: event sourcing vs the CRUD ledger of Day 01](docs/adr/0001-event-sourcing-vs-crud-ledger.md)
- [ADR 0002: projector ordering, `xid8` horizon and a real bug](docs/adr/0002-projection-ordering-and-checkpoints.md)
- [ADR 0003: transfers as one transaction instead of a saga](docs/adr/0003-transfer-atomicity.md)
- [Database design, indexes and EXPLAIN ANALYZE](docs/database.md)

## Live demo (free tier, optional)

No hosted demo is provisioned. To publish one at zero cost:

1. **Database**: create a free Neon project. Use the **direct** (non-pooled) connection string: `LISTEN/NOTIFY` does not work through a transaction-mode pooler. Run `DATABASE_URL=... npm run migrate` once.
2. **API**: deploy this repo's `Dockerfile` to Render (free web service) or Koyeb. Environment: `DATABASE_URL`, `PORT=3000`, `CORS_ORIGIN=https://<your-vercel-domain>`, `RUN_PROJECTOR=true`, `ENABLE_ADMIN=false` (keep admin off on a public demo).
3. **Console**: import the `web/` folder into Vercel, set `NEXT_PUBLIC_API_URL` to the API URL.

## Roadmap

- Event upcasting (versioned event schemas) and a schema-evolution test.
- Blue/green projection rebuild (build into a second table set, then swap) so readers never block during a rebuild.
- Outbox/stream publisher so other services can consume wallet events.
- Per-tenant streams with row-level security (see Day 02, `tenant-forge`).
- Metrics endpoint (projection lag, retry counts per command).

## License

MIT

---

## 🇹🇷 Türkçe Özet

**walletstream**, olay kaynaklı (event sourcing) bir dijital cüzdan backend'idir. Bakiye bir satırda saklanmaz; cüzdanın başına gelen her şey değiştirilemez bir **olay günlüğüne** (`events` tablosu) eklenir ve bakiye bu olayların toplamıdır.

- **Eşzamanlılık:** `UNIQUE(stream_id, version)` ile iyimser kilit. Aynı anda gelen iki yazıcıdan biri kaybeder, durumu yeniden okur ve tekrar dener. 100 eşzamanlı çekimde tam olarak 50'si başarılı olur, bakiye asla eksiye düşmez.
- **CQRS:** Yazma tarafı olaylara, okuma tarafı `wallet_balances` / `wallet_transactions` projeksiyonlarına gider. Projektör `LISTEN/NOTIFY` ile uyandırılır ve kontrol noktasını (checkpoint) olaylarla aynı transaction'da ilerletir.
- **Snapshot:** 100.000 olaylı bir akışı baştan oynatmak ~77 ms, snapshot + kuyruk ~0,07 ms.
- **Replay ve zaman yolculuğu:** Okuma modeli silinip ilk olaydan yeniden kurulabilir; `GET /wallets/:id/at?at=...` geçmişteki bakiyeyi verir.
- **Gerçek bir hata ve dersi:** Projektör sıralamasında `ORDER BY` takma ada (metin) bağlandığı için olaylar yanlış sırada uygulandı. Kök neden ve düzeltme ADR 0002'de.
- **Çalıştırma:** `docker compose up --build`, konsol `http://localhost:3001`, Swagger `http://localhost:3000/docs`.
