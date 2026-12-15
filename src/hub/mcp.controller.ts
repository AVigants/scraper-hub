import { Controller, Delete, Get, Post, Req, Res, UnauthorizedException } from '@nestjs/common';
import { ApiExcludeEndpoint } from '@nestjs/swagger';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isIPv6 } from 'node:net';
import type { Request, Response } from 'express';
import { createMcpServer, hubApi } from '../mcp/tools.js';
import { Public } from './auth.js';
import { ClientsService } from './clients.service.js';

// MCP over Streamable HTTP, stateless: a server + transport per request. The tools call this hub's own client API over loopback with the caller's key.
// Public to the global guard: a missing key and a worker key are both a 401 here (the guard answers 403 to the wrong kind).
@Public()
@Controller('mcp')
export class McpController {
  constructor(private readonly clients: ClientsService) {}

  @Post()
  async handle(@Req() req: Request, @Res() res: Response) {
    const key = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
    if (!key || !this.clients.byKey(key)) throw new UnauthorizedException();
    const addr = req.socket.localAddress ?? '127.0.0.1'; // the address this request arrived on: right also when BIND is not loopback
    const server = createMcpServer(hubApi(`http://${isIPv6(addr) ? `[${addr}]` : addr}:${req.socket.localPort}`, key));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      transport.close();
      server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  }

  @Get()
  @ApiExcludeEndpoint()
  noGet(@Res() res: Response) {
    res.status(405).set('Allow', 'POST').end();
  }

  @Delete()
  @ApiExcludeEndpoint()
  noDelete(@Res() res: Response) {
    res.status(405).set('Allow', 'POST').end();
  }
}
