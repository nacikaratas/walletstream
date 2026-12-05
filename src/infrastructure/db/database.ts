import { Kysely, PostgresDialect } from 'kysely';
import { Pool, types } from 'pg';
import { Database } from './schema';

// int8 (20) -> number: amounts are minor-unit integers capped far below 2^53; positions too.
types.setTypeParser(20, (value) => Number(value));

export function createPool(databaseUrl: string, poolSize = 20): Pool {
  return new Pool({ connectionString: databaseUrl, max: poolSize });
}

export function createDatabase(databaseUrl: string, poolSize = 20): Kysely<Database> {
  return new Kysely<Database>({
    dialect: new PostgresDialect({ pool: createPool(databaseUrl, poolSize) }),
  });
}
