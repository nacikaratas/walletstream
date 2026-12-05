import { DynamicModule, Module } from '@nestjs/common';
import { Kysely } from 'kysely';
import { Clock } from './application/ports';
import { AppConfig } from './config';
import { Services, buildServices } from './composition';
import { Database } from './infrastructure/db/schema';
import { OpsController, WalletController } from './interface/http/controllers';
import { APP_CONFIG, PROJECTION_CONTROL, READ_MODEL, WALLETS } from './tokens';

export interface AppOptions {
  config: AppConfig;
  db: Kysely<Database>;
  /** Pre-built services (tests / main share one instance with the projector lifecycle). */
  services?: Services;
  clock?: Clock;
}

@Module({})
export class AppModule {
  static register(options: AppOptions): DynamicModule {
    const services = options.services ?? buildServices(options.db, options.config);
    return {
      module: AppModule,
      controllers: [WalletController, OpsController],
      providers: [
        { provide: APP_CONFIG, useValue: options.config },
        { provide: WALLETS, useValue: services.wallets },
        { provide: READ_MODEL, useValue: services.readModel },
        { provide: PROJECTION_CONTROL, useValue: services.projector },
      ],
    };
  }
}
