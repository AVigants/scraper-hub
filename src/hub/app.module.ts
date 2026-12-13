import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { AuthGuard } from './auth.js';
import { ClientsService } from './clients.service.js';
import { BatchesController, JobsController, WorkerController } from './controllers.js';
import { Db } from './db.js';
import { DispatchService } from './dispatch.service.js';
import { Executions } from './executions.service.js';
import { HealthController } from './health.controller.js';
import { JobsService } from './jobs.service.js';
import { Queues } from './queues.service.js';
import { WorkersService } from './workers.service.js';

@Module({
  controllers: [HealthController, JobsController, BatchesController, WorkerController],
  providers: [Db, ClientsService, WorkersService, Queues, Executions, JobsService, DispatchService, { provide: APP_GUARD, useClass: AuthGuard }],
})
export class AppModule {}
