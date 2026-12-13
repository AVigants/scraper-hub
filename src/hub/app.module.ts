import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { AuthGuard } from './auth.js';
import { ClientsService } from './clients.service.js';
import { JobsController, WorkerController } from './controllers.js';
import { Db } from './db.js';
import { DispatchService } from './dispatch.service.js';
import { HealthController } from './health.controller.js';
import { JobsService } from './jobs.service.js';
import { WorkersService } from './workers.service.js';

@Module({
  controllers: [HealthController, JobsController, WorkerController],
  providers: [Db, ClientsService, WorkersService, JobsService, DispatchService, { provide: APP_GUARD, useClass: AuthGuard }],
})
export class AppModule {}
