import { Controller, Get } from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import { readFileSync } from 'node:fs';
import { CurrentClient, Public } from './auth.js';
import type { ClientRow } from './clients.service.js';

const VERSION = (JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as { version: string }).version;

@Controller('v1')
export class HealthController {
  @Public()
  @Get('health')
  health() {
    return { ok: true, version: VERSION, uptime_s: Math.round(process.uptime()) };
  }

  @ApiBearerAuth()
  @Get('whoami')
  whoami(@CurrentClient() client: ClientRow) {
    return { client: client.name };
  }
}
