import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import { json } from 'express';
import { AppModule, AppOverrides } from './app.module';
import { AppConfig } from './config';
import { accessLogMiddleware, requestIdMiddleware, securityHeadersMiddleware } from './common/http';
import { APP_LOGGER, AppLogger } from './common/logger';

export async function createApp(config: AppConfig, overrides: AppOverrides = {}): Promise<INestApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule.forRoot(config, overrides), { logger: false, bodyParser: false });
  const logger = app.get<AppLogger>(APP_LOGGER);
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(requestIdMiddleware);
  app.use(securityHeadersMiddleware);
  app.use(accessLogMiddleware(logger));
  app.use(cookieParser());
  app.use(json({ limit: '1mb', type: ['application/json', 'application/*+json'] }));
  app.setGlobalPrefix('api/v1');
  app.enableShutdownHooks();
  return app;
}
