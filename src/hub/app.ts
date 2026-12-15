import 'reflect-metadata';
import { StandardSchemaValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module.js';
import { setupDocs } from './openapi.js';

export async function createApp() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { bodyParser: false });
  // 256 KB scripts in, gzipped 5 MB pages back; express inflates Content-Encoding: gzip before the limit applies.
  app.useBodyParser('json', { limit: '64mb' });
  app.useGlobalPipes(new StandardSchemaValidationPipe());
  setupDocs(app);
  app.enableShutdownHooks();
  return app;
}
