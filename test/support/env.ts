import 'reflect-metadata';
import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Kysely } from 'kysely';
import { Services, buildServices } from '../../src/composition';
import { AppConfig, loadConfig } from '../../src/config';
import { createDatabase } from '../../src/infrastructure/db/database';
import { migrateUp } from '../../src/infrastructure/db/migrate';
import { Database } from '../../src/infrastructure/db/schema';

export interface TestDb extends Services {
  container: StartedPostgreSqlContainer;
  url: string;
  db: Kysely<Database>;
  config: AppConfig;
  stop(): Promise<void>;
}

/** Real PostgreSQL 16 in Docker; schema built from the project's own SQL migrations. */
export async function startTestDb(overrides: Record<string, string> = {}): Promise<TestDb> {
  const container = await new PostgreSqlContainer('postgres:16-alpine').start();
  const url = container.getConnectionUri();
  await migrateUp(url);
  const config = loadConfig({
    DATABASE_URL: url,
    PROJECTOR_POLL_INTERVAL_MS: '50',
    SNAPSHOT_EVERY: '10',
    ENABLE_ADMIN: 'true',
    DB_POOL_SIZE: '30',
    ...overrides,
  });
  const db = createDatabase(url, config.DB_POOL_SIZE);
  const services = buildServices(db, config);
  return {
    ...services,
    container,
    url,
    db,
    config,
    async stop() {
      await services.projector.stop();
      await db.destroy();
      await container.stop();
    },
  };
}

export async function waitFor<T>(
  probe: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  timeoutMs = 15_000,
  intervalMs = 25,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}
