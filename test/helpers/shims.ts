import { createServer as createHttp, request as httpRequest } from 'node:http';
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net';

// Local proxies for the exit tests, ported from serp-api's test/socks-shim.js. `log` = "host:port" of every connection a client asked for.
// bindIp: the source address of the connections out (127.0.0.2, ...): an IP echo that answers the peer address then reports a different IP per proxy.
export type Shim = { port: number; log: string[]; close: () => Promise<void> };
type Opts = { port?: number; bindIp?: string };

function listen(server: Server, sockets: Set<Socket>, port = 0): Promise<{ port: number; close: () => Promise<void> }> {
  server.on('connection', (s) => (sockets.add(s), s.on('close', () => sockets.delete(s)), s.on('error', () => {})));
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () =>
      resolve({
        port: (server.address() as AddressInfo).port,
        close: () => new Promise<void>((done) => (server.close(() => done()), sockets.forEach((s) => s.destroy()))),
      }),
    );
  });
}

// SOCKS5 without auth. mode `reject` answers every CONNECT with "connection refused by the target" (SOCKS code 5): a relay that is listed but dead.
export async function startSocks({ port, bindIp, mode = 'ok' }: Opts & { mode?: 'ok' | 'reject' } = {}): Promise<Shim> {
  const log: string[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((client) => {
    client.once('data', () => {
      client.write(Buffer.from([0x05, 0x00]));
      client.once('data', (req) => {
        const host = req[3] === 0x01 ? [...req.subarray(4, 8)].join('.') : req.subarray(5, 5 + req[4]).toString();
        const off = req[3] === 0x01 ? 8 : 5 + req[4];
        const target = req.readUInt16BE(off);
        if (mode === 'reject') return void client.end(Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
        log.push(`${host}:${target}`);
        const up = connect({ host, port: target, ...(bindIp && { localAddress: bindIp }) }, () => {
          client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          client.pipe(up);
          up.pipe(client);
        });
        sockets.add(up);
        up.on('close', () => (sockets.delete(up), client.destroy()));
        up.on('error', () => client.destroy());
      });
    });
  });
  return { log, ...(await listen(server, sockets, port)) };
}

// An HTTP proxy (CONNECT and absolute-URI GET). `auth` = "user:pass": without it the proxy answers 407, as a paid provider's does.
export async function startHttpProxy({ port, bindIp, auth }: Opts & { auth?: string } = {}): Promise<Shim> {
  const log: string[] = [];
  const sockets = new Set<Socket>();
  const allowed = (h: string | undefined) => !auth || h === `Basic ${Buffer.from(auth).toString('base64')}`;
  const server = createHttp((req, res) => {
    if (!allowed(req.headers['proxy-authorization'])) return void res.writeHead(407, { 'proxy-authenticate': 'Basic realm="shim"' }).end();
    const u = new URL(req.url!);
    log.push(`${u.hostname}:${u.port || 80}`);
    const headers = { ...req.headers };
    delete headers['proxy-authorization'];
    delete headers['proxy-connection'];
    const up = httpRequest({ host: u.hostname, port: u.port || 80, path: u.pathname + u.search, method: req.method, headers, ...(bindIp && { localAddress: bindIp }) }, (r) => (res.writeHead(r.statusCode!, r.headers), r.pipe(res)));
    up.on('error', () => res.destroy());
    req.pipe(up);
  });
  server.on('connect', (req, client: Socket, head) => {
    if (!allowed(req.headers['proxy-authorization'])) return void client.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="shim"\r\nContent-Length: 0\r\n\r\n');
    const [host, targetPort] = req.url!.split(':');
    log.push(req.url!);
    const up = connect({ host, port: Number(targetPort), ...(bindIp && { localAddress: bindIp }) }, () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) up.write(head);
      client.pipe(up);
      up.pipe(client);
    });
    sockets.add(up);
    up.on('close', () => (sockets.delete(up), client.destroy()));
    up.on('error', () => client.destroy());
  });
  return { log, ...(await listen(server, sockets, port)) };
}
