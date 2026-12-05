import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { buildServices } from './composition';
import { loadConfig } from './config';
import { createApp } from './create-app';
import { createDatabase } from './infrastructure/db/database';

async function bootstrap(): Promise<void> {
  const config = loadConfig();
  const logger = new Logger('walletstream');
  const db = createDatabase(config.DATABASE_URL, config.DB_POOL_SIZE);
  const services = buildServices(db, config, (message, error) => logger.error(message, error));
  const app = await createApp({ config, db, services });

  if (config.RUN_PROJECTOR) services.projector.start();

  app.enableShutdownHooks();
  process.on('SIGTERM', () => {
    void services.projector.stop();
  });
  await app.listen(config.PORT);
  logger.log(`listening on :${config.PORT} (projector ${config.RUN_PROJECTOR ? 'on' : 'off'})`);
}

bootstrap().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
