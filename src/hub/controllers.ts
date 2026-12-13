import { BadRequestException, Body, Controller, Delete, Get, HttpCode, NotFoundException, Param, Post, Query, Req, Res, UnauthorizedException } from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import type { z } from 'zod';
import type { Request, Response } from 'express';
import { ClaimRequest, EnrollRequest, LeaseRequest, WorkerResult } from '../contract/index.js';
import { CurrentClient, CurrentWorker, Public, WorkerOnly } from './auth.js';
import type { ClientRow } from './clients.service.js';
import { config } from './config.js';
import { DispatchService } from './dispatch.service.js';
import { JobsService, MAX_BATCH, MAX_WAIT_S } from './jobs.service.js';
import { type WorkerRow, WorkersService } from './workers.service.js';

const FINAL = ['done', 'failed', 'cancelled'];

// ?wait=<seconds>: absent = don't wait; a number is clamped to 90 s (under Cloudflare's 100 s).
export function waitMs(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  const s = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
  if (!Number.isFinite(s) || s < 0) throw new BadRequestException(['wait: seconds, a number from 0 to 90']);
  return Math.min(s, MAX_WAIT_S) * 1000;
}

@ApiBearerAuth()
@Controller('v1/jobs')
export class JobsController {
  constructor(private readonly jobs: JobsService) {}

  // One job, or { jobs: [...] } up to 1000 (→ batch_id, tickets, rejected). ?wait holds a single job until it is done.
  @Post()
  @HttpCode(202)
  async submit(@CurrentClient() client: ClientRow, @Body() body: unknown, @Query('wait') wait: string | undefined, @Res({ passthrough: true }) res: Response) {
    if (body && typeof body === 'object' && !Array.isArray(body) && 'jobs' in body) {
      const { jobs, ...rest } = body as { jobs: unknown };
      if (wait !== undefined) throw new BadRequestException(['wait: not for a batch; poll GET /v1/batches/:id']);
      if (Object.keys(rest).length) throw new BadRequestException([`Unrecognized key: "${Object.keys(rest)[0]}"`]);
      if (!Array.isArray(jobs) || jobs.length < 1 || jobs.length > MAX_BATCH) throw new BadRequestException([`jobs: an array of 1 to ${MAX_BATCH} jobs`]);
      return this.jobs.submitBatch(client, jobs);
    }
    const ms = waitMs(wait);
    const p = await this.jobs.parse(body);
    if (!p.spec) throw new BadRequestException(p.errors);
    const ticket = this.jobs.submit(client, p.spec);
    if (ms === undefined) return ticket;
    await this.jobs.waitDone(client, ticket.id, ms);
    return this.reply(client, ticket.id, res);
  }

  @Get(':id')
  async get(@CurrentClient() client: ClientRow, @Param('id') id: string, @Query('wait') wait: string | undefined, @Res({ passthrough: true }) res: Response) {
    const ms = waitMs(wait);
    if (ms !== undefined) await this.jobs.waitDone(client, id, ms);
    return ms === undefined ? this.jobs.get(client, id) : this.reply(client, id, res);
  }

  // A ?wait answer: 200 with the final state, or 202 with the current one when the time ran out.
  private reply(client: ClientRow, id: string, res: Response) {
    const job = this.jobs.get(client, id);
    res.status(FINAL.includes(job.status) ? 200 : 202);
    return job;
  }

  @Delete(':id')
  cancel(@CurrentClient() client: ClientRow, @Param('id') id: string) {
    return this.jobs.cancel(client, id);
  }
}

@ApiBearerAuth()
@Controller('v1/batches')
export class BatchesController {
  constructor(private readonly jobs: JobsService) {}

  @Get(':id')
  get(@CurrentClient() client: ClientRow, @Param('id') id: string, @Query() q: { results?: string; status?: string; after?: string; limit?: string }) {
    return this.jobs.batch(client, id, q);
  }

  @Delete(':id')
  cancel(@CurrentClient() client: ClientRow, @Param('id') id: string) {
    return this.jobs.cancelBatch(client, id);
  }
}

@ApiBearerAuth()
@WorkerOnly()
@Controller('v1/worker')
export class WorkerController {
  constructor(
    private readonly dispatch: DispatchService,
    private readonly workers: WorkersService,
  ) {}

  // A new box asks for its own key with the hub's ENROLL_TOKEN as its bearer; no token configured = no such route. The key is shown once.
  @Post('enroll')
  @Public()
  @HttpCode(200)
  enroll(@Req() req: Request, @Body() raw: unknown) {
    if (!config().enrollToken) throw new NotFoundException();
    if (!this.workers.tokenOk(req.headers.authorization?.match(/^Bearer (.+)$/)?.[1])) throw new UnauthorizedException();
    const body = EnrollRequest.safeParse(raw); // after the token check: a stranger learns nothing from the validation errors
    if (!body.success) throw new BadRequestException(body.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`));
    return { name: body.data.name, key: this.workers.enroll(body.data.name) };
  }

  // Held while idle; a worker that hangs up stops being served (abort), and a stopping hub answers 503.
  // The exam's pages are served by this hub: exam jobs point at the address this worker used to reach it.
  @Post('claim')
  @HttpCode(200)
  claim(@CurrentWorker() worker: WorkerRow, @Body({ schema: ClaimRequest }) body: ClaimRequest, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const ac = new AbortController();
    res.on('close', () => !res.writableFinished && ac.abort());
    return this.dispatch.claim(worker, body, ac.signal, `${req.protocol}://${req.get('host')}`);
  }

  @Post('lease')
  @HttpCode(200)
  lease(@CurrentWorker() worker: WorkerRow, @Body({ schema: LeaseRequest }) body: z.infer<typeof LeaseRequest>) {
    return this.dispatch.lease(worker, body.attempt_ids, body.stats);
  }

  @Post('result')
  @HttpCode(200)
  result(@CurrentWorker() worker: WorkerRow, @Body({ schema: WorkerResult }) body: WorkerResult) {
    return this.dispatch.result(worker, body);
  }
}
