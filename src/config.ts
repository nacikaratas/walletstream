import { z } from 'zod';

const boolOff = z
  .enum(['true', 'false'])
  .default('false')
  .transform((v) => v === 'true');
const bool = z
  .enum(['true', 'false'])
  .default('true')
  .transform((v) => v === 'true');

const schema = z.object({
  DATABASE_URL: z.string().url(),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  CORS_ORIGIN: z.string().default('http://localhost:3001'),
  DB_POOL_SIZE: z.coerce.number().int().min(1).max(100).default(20),
  /** Run the projection worker inside the API process (can be split out). */
  RUN_PROJECTOR: bool,
  /** Safety-net poll for the projector if a NOTIFY is ever missed (e.g. reconnect). */
  PROJECTOR_POLL_INTERVAL_MS: z.coerce.number().int().min(10).default(2000),
  PROJECTOR_BATCH_SIZE: z.coerce.number().int().min(1).max(5000).default(500),
  SNAPSHOT_EVERY: z.coerce.number().int().min(1).default(50),
  MAX_COMMAND_RETRIES: z.coerce.number().int().min(0).max(200).default(25),
  /** Enables POST /admin/projections/rebuild. */
  ENABLE_ADMIN: boolOff,
});

export type AppConfig = z.infer<typeof schema>;

/** Validates the environment once at start-up so the app fails fast on bad configuration. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid configuration: ${problems}`);
  }
  return parsed.data;
}
