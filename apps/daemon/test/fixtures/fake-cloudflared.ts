// A stand-in for cloudflared and Cloudflare's edge, for tests. `--version` answers like the real
// one. `tunnel --no-autoupdate run` reads TUNNEL_TOKEN, which, like a real token, says which tunnel
// to serve: here base64url JSON with the origin, the public hostname and where to write the edge's
// port. It then plays the edge on 127.0.0.1: requests arrive with the public Host, get Cloudflare's
// forwarding headers, and go to the origin. Like the edge, it compresses (and so holds back) a
// response unless it says `no-transform`, and drops a response that sends nothing for `idleMs`
// (Cloudflare: 100 seconds). A token it cannot read makes it exit, as a wrong token does.
import { writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';

interface Tunnel {
  origin: string;
  hostname: string;
  portFile: string;
  idleMs?: number;
}

const args = process.argv.slice(2);
if (args[0] === '--version') {
  process.stdout.write('cloudflared version 2026.11.0 (fake)\n');
  process.exit(0);
}
if (args.join(' ') !== 'tunnel --no-autoupdate run') {
  process.stderr.write(`unexpected arguments: ${args.join(' ')}\n`);
  process.exit(2);
}

let tunnel: Tunnel;
try {
  tunnel = JSON.parse(
    Buffer.from(process.env['TUNNEL_TOKEN'] ?? '', 'base64url').toString('utf8'),
  ) as Tunnel;
  if (typeof tunnel.origin !== 'string') throw new Error('no origin');
} catch {
  process.stderr.write('Provided Tunnel token is not valid.\n');
  process.exit(1);
}

const origin = new URL(tunnel.origin);
const idleMs = tunnel.idleMs ?? 100_000;

const edge = createServer((req, res) => {
  const upstream = request(
    {
      host: origin.hostname,
      port: origin.port,
      method: req.method,
      path: req.url,
      headers: {
        ...req.headers,
        host: tunnel.hostname,
        'cf-connecting-ip': '203.0.113.7',
        'x-forwarded-for': '203.0.113.7',
        'x-forwarded-proto': 'https',
        'cf-ray': '0000000000000000-NRT',
      },
    },
    (reply) => {
      res.writeHead(reply.statusCode ?? 502, reply.headers);
      res.flushHeaders();
      const transform = !String(reply.headers['cache-control'] ?? '').includes('no-transform');
      let idle: NodeJS.Timeout | undefined;
      const quiet = () => {
        clearTimeout(idle);
        idle = setTimeout(() => {
          reply.destroy();
          res.destroy();
        }, idleMs);
      };
      quiet();
      const held: Buffer[] = [];
      reply.on('data', (chunk: Buffer) => {
        quiet();
        if (transform) held.push(chunk);
        else res.write(chunk);
      });
      reply.on('end', () => {
        clearTimeout(idle);
        res.end(Buffer.concat(held));
      });
      reply.on('close', () => clearTimeout(idle));
      res.on('close', () => reply.destroy());
    },
  );
  upstream.on('error', () => {
    if (!res.headersSent) res.writeHead(502);
    res.end();
  });
  req.pipe(upstream);
});

edge.listen(0, '127.0.0.1', () => {
  const address = edge.address();
  if (address && typeof address === 'object') writeFileSync(tunnel.portFile, String(address.port));
});
