import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Param, Put } from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import { HostRule, site } from '../contract/index.js';
import { Db } from './db.js';
import { Exits, proxyLabels } from './exits.service.js';
import { Pacing } from './pacing.service.js';
import { Queues } from './queues.service.js';

// :site is normalized like a job's site (www.a.com and a.com are one host); anything that isn't a host is a 400.
const siteParam = (raw: string) => {
  try {
    return site(raw);
  } catch {
    throw new BadRequestException(['site: a host name or IP']);
  }
};

@ApiBearerAuth()
@Controller('v1/fleet')
export class FleetController {
  constructor(
    private readonly db: Db,
    private readonly exits: Exits,
    private readonly pacing: Pacing,
    private readonly queues: Queues,
  ) {}

  // Who is there, what they can do, which exits are benched where, what waits. JSON for scripts and Grafana, not a dashboard.
  @Get()
  fleet() {
    const now = Date.now();
    const benched = this.pacing.benched(now);
    const online = new Set(this.exits.online().map((w) => w.id));
    const inFlight = new Map(
      (this.db.prepare("SELECT a.worker_id AS id, COUNT(*) AS c FROM jobs j JOIN attempts a ON a.id = j.attempt_id WHERE j.status = 'running' GROUP BY a.worker_id").all() as { id: number; c: number }[]).map((r) => [r.id, r.c]),
    );
    const workers = (this.db.prepare('SELECT id, name, labels, version, last_seen, exam_at, exam_token FROM workers ORDER BY id').all() as { id: number; name: string; labels: string; version: string | null; last_seen: string | null; exam_at: string | null; exam_token: string | null }[]).map((w) => {
      const rows = this.db.prepare('SELECT name, pool, country, public_ip, up FROM exits WHERE worker_id = ? ORDER BY name').all(w.id) as { name: string; pool: string; country: string | null; public_ip: string | null; up: number }[];
      const exits = rows.map(({ up, ...e }) => {
        const ip = e.public_ip ?? `worker${w.id}:${e.name}`;
        return { ...e, ...(!up && { down: true }), benched: benched.filter(([i]) => i === ip).map(([, s, until]) => ({ site: s, until: new Date(until).toISOString() })) };
      });
      return { name: w.name, labels: [...(JSON.parse(w.labels) as string[]), ...proxyLabels(rows.map((r) => ({ ...r, up: !!r.up })))].sort(), version: w.version, last_seen: w.last_seen, exam_at: w.exam_at, examining: !!w.exam_token, online: online.has(w.id), in_flight: inFlight.get(w.id) ?? 0, exits };
    });
    return { workers, queues: this.queues.depth() };
  }
}

@ApiBearerAuth()
@Controller('v1/hosts')
export class HostsController {
  constructor(private readonly pacing: Pacing) {}

  // Absent = the defaults (`custom: false`).
  private view(s: string) {
    return { site: s, ...this.pacing.rule(s), custom: this.pacing.hasRule(s) };
  }

  @Get(':site')
  get(@Param('site') raw: string) {
    return this.view(siteParam(raw));
  }

  @Put(':site')
  put(@Param('site') raw: string, @Body({ schema: HostRule }) body: HostRule) {
    const s = siteParam(raw);
    this.pacing.putRule(s, body);
    return this.view(s);
  }

  @Delete(':site')
  @HttpCode(200)
  delete(@Param('site') raw: string) {
    const s = siteParam(raw);
    this.pacing.deleteRule(s);
    return this.view(s);
  }
}
