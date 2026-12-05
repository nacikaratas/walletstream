import { randomUUID } from 'node:crypto';
import { Kysely } from 'kysely';
import { Clock, IdGenerator } from './application/ports';
import { WalletService } from './application/wallet-service';
import { AppConfig } from './config';
import { PgEventStore } from './infrastructure/db/pg-event-store';
import { PgProjector } from './infrastructure/db/pg-projector';
import { PgReadModel } from './infrastructure/db/pg-read-model';
import { PgSnapshotStore } from './infrastructure/db/pg-snapshot-store';
import { Database } from './infrastructure/db/schema';

export interface Services {
  events: PgEventStore;
  snapshots: PgSnapshotStore;
  readModel: PgReadModel;
  projector: PgProjector;
  wallets: WalletService;
}

export const systemClock: Clock = { now: () => new Date() };
export const uuidGenerator: IdGenerator = { next: () => randomUUID() };

/** The composition root: the only place where ports are wired to their PostgreSQL adapters. */
export function buildServices(
  db: Kysely<Database>,
  config: AppConfig,
  log: (message: string, error?: unknown) => void = () => undefined,
  clock: Clock = systemClock,
): Services {
  const events = new PgEventStore(db);
  const snapshots = new PgSnapshotStore(db);
  const readModel = new PgReadModel(db);
  const projector = new PgProjector(db, config.DATABASE_URL, {
    batchSize: config.PROJECTOR_BATCH_SIZE,
    pollIntervalMs: config.PROJECTOR_POLL_INTERVAL_MS,
    log,
  });
  const wallets = new WalletService(events, snapshots, clock, uuidGenerator, {
    snapshotEvery: config.SNAPSHOT_EVERY,
    maxRetries: config.MAX_COMMAND_RETRIES,
  });
  return { events, snapshots, readModel, projector, wallets };
}
