import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Param, Post } from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import { ClaimRequest, JobSpec, LeaseRequest, validateUrl, WorkerResult } from '../contract/index.js';
import { CurrentClient, CurrentWorker, WorkerOnly } from './auth.js';
import type { ClientRow } from './clients.service.js';
import { config } from './config.js';
import { DispatchService } from './dispatch.service.js';
import { JobsService } from './jobs.service.js';
import type { WorkerRow } from './workers.service.js';

@ApiBearerAuth()
@Controller('v1/jobs')
export class JobsController {
  constructor(private readonly jobs: JobsService) {}

  @Post()
  @HttpCode(202)
  async submit(@CurrentClient() client: ClientRow, @Body({ schema: JobSpec }) spec: JobSpec) {
    const check = await validateUrl(spec.url, config().ssrfAllowHosts);
    if (!check.ok) throw new BadRequestException([`url: ${check.error}`]);
    return this.jobs.submit(client, spec);
  }

  @Get(':id')
  get(@CurrentClient() client: ClientRow, @Param('id') id: string) {
    return this.jobs.get(client, id);
  }

  @Delete(':id')
  cancel(@CurrentClient() client: ClientRow, @Param('id') id: string) {
    return this.jobs.cancel(client, id);
  }
}

@ApiBearerAuth()
@WorkerOnly()
@Controller('v1/worker')
export class WorkerController {
  constructor(private readonly dispatch: DispatchService) {}

  @Post('claim')
  @HttpCode(200)
  claim(@CurrentWorker() worker: WorkerRow, @Body({ schema: ClaimRequest }) body: ClaimRequest) {
    return this.dispatch.claim(worker, body);
  }

  @Post('lease')
  @HttpCode(200)
  lease(@CurrentWorker() worker: WorkerRow, @Body({ schema: LeaseRequest }) body: { attempt_ids: string[] }) {
    return this.dispatch.lease(worker, body.attempt_ids);
  }

  @Post('result')
  @HttpCode(200)
  result(@CurrentWorker() worker: WorkerRow, @Body({ schema: WorkerResult }) body: WorkerResult) {
    return this.dispatch.result(worker, body);
  }
}
