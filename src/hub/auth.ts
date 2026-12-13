import { CanActivate, createParamDecorator, ExecutionContext, Injectable, SetMetadata, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { type ClientRow, ClientsService } from './clients.service.js';

export const Public = () => SetMetadata('public', true);

export const CurrentClient = createParamDecorator((_: unknown, ctx: ExecutionContext) => ctx.switchToHttp().getRequest().client as ClientRow);

// Authorization: Bearer <client key>; the key is the identity (never a name from the body)
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly clients: ClientsService,
  ) {}

  canActivate(ctx: ExecutionContext): boolean {
    if (this.reflector.getAllAndOverride('public', [ctx.getHandler(), ctx.getClass()])) return true;
    const req = ctx.switchToHttp().getRequest<Request & { client?: ClientRow }>();
    const bearer = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
    req.client = bearer ? this.clients.byKey(bearer) : undefined;
    if (!req.client) throw new UnauthorizedException();
    return true;
  }
}
