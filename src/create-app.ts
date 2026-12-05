import { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AppModule, AppOptions } from './app.module';
import { AllExceptionsFilter } from './interface/http/exception.filter';

export async function createApp(
  options: AppOptions & { logger?: false },
): Promise<INestApplication> {
  const app = await NestFactory.create(AppModule.register(options), {
    logger: options.logger ?? ['log', 'warn', 'error'],
  });
  app.useGlobalFilters(new AllExceptionsFilter());
  app.enableCors({ origin: options.config.CORS_ORIGIN.split(',') });
  const document = SwaggerModule.createDocument(
    app,
    new DocumentBuilder()
      .setTitle('walletstream')
      .setDescription(
        'Event-sourced digital wallet. Commands append events to a PostgreSQL event store with ' +
          'optimistic concurrency; queries read CQRS projections kept up to date through LISTEN/NOTIFY. ' +
          'Replay and time travel included.',
      )
      .setVersion('1.0.0')
      .build(),
  );
  SwaggerModule.setup('docs', app, document);
  return app;
}
