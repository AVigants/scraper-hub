import { CanActivate, createParamDecorator, ExecutionContext, ForbiddenException, Injectable, SetMetadata, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { type ClientRow, ClientsService } from './clients.service.js';
import { type WorkerRow, WorkersService } from './workers.service.js';

export const Public = () => SetMetadata('public', true);
// Route is for worker keys; every other non-public route is for client keys.
export const WorkerOnly = () => SetMetadata('worker', true);

type Authed = Request & { client?: ClientRow; worker?: WorkerRow };

export const CurrentClient = createParamDecorator((_: unknown, ctx: ExecutionContext) => ctx.switchToHttp().getRequest().client as ClientRow);
export const CurrentWorker = createParamDecorator((_: unknown, ctx: ExecutionContext) => ctx.switchToHttp().getRequest().worker as WorkerRow);

// Authorization: Bearer <key>; the key is the identity (never a name from the body). Wrong kind of key → 403.
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly clients: ClientsService,
    private readonly workers: WorkersService,
  ) {}

  canActivate(ctx: ExecutionContext): boolean {
    const meta = (k: string) => this.reflector.getAllAndOverride(k, [ctx.getHandler(), ctx.getClass()]);
    if (meta('public')) return true;
    const req = ctx.switchToHttp().getRequest<Authed>();
    const bearer = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
    req.client = bearer ? this.clients.byKey(bearer) : undefined;
    req.worker = bearer && !req.client ? this.workers.byKey(bearer) : undefined;
    if (!req.client && !req.worker) throw new UnauthorizedException();
    if (meta('worker') ? !req.worker : !req.client) throw new ForbiddenException('this key cannot use this route');
    if (req.worker) this.workers.seen(req.worker.id);
    return true;
  }
}
