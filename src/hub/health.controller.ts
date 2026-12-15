import { Controller, Get } from '@nestjs/common';
import { CONTRACT_VERSION } from '../contract/index.js';
import { CurrentClient, Public } from './auth.js';
import type { ClientRow } from './clients.service.js';

@Controller('v1')
export class HealthController {
  @Public()
  @Get('health')
  health() {
    return { ok: true, version: CONTRACT_VERSION, uptime_s: Math.round(process.uptime()) };
  }

  @Get('whoami')
  whoami(@CurrentClient() client: ClientRow) {
    return { client: client.name };
  }
}
