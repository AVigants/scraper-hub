import 'reflect-metadata';
import { StandardSchemaValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { CONTRACT_VERSION } from '../contract/index.js';
import { AppModule } from './app.module.js';

export async function createApp() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { bodyParser: false });
  // 256 KB scripts in, gzipped 5 MB pages back; express inflates Content-Encoding: gzip before the limit applies.
  app.useBodyParser('json', { limit: '64mb' });
  app.useGlobalPipes(new StandardSchemaValidationPipe());
  const doc = new DocumentBuilder().setTitle('ScraperHub').setVersion(CONTRACT_VERSION).addBearerAuth().build();
  SwaggerModule.setup('docs', app, () => SwaggerModule.createDocument(app, doc));
  app.enableShutdownHooks();
  return app;
}
