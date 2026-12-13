import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { AuthGuard } from './auth.js';
import { ClientsService } from './clients.service.js';
import { Db } from './db.js';
import { HealthController } from './health.controller.js';

@Module({
  controllers: [HealthController],
  providers: [Db, ClientsService, { provide: APP_GUARD, useClass: AuthGuard }],
})
export class AppModule {}
