import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { AuthGuard } from './auth.js';
import { ClientsService } from './clients.service.js';
import { BatchesController, JobsController, WorkerController } from './controllers.js';
import { Db } from './db.js';
import { DispatchService } from './dispatch.service.js';
import { Executions } from './executions.service.js';
import { ExamController } from './exam.controller.js';
import { ExamService } from './exam.service.js';
import { Exits } from './exits.service.js';
import { FleetController, HostsController } from './fleet.controller.js';
import { HealthController } from './health.controller.js';
import { McpController } from './mcp.controller.js';
import { JobsService } from './jobs.service.js';
import { Pacing } from './pacing.service.js';
import { Queues } from './queues.service.js';
import { WorkersService } from './workers.service.js';

@Module({
  controllers: [HealthController, JobsController, BatchesController, WorkerController, FleetController, HostsController, ExamController, McpController],
  providers: [Db, ClientsService, WorkersService, Queues, Executions, Pacing, Exits, ExamService, JobsService, DispatchService, { provide: APP_GUARD, useClass: AuthGuard }],
})
export class AppModule {}
