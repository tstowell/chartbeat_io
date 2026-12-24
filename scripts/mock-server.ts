// A local stand-in for API Gateway: the real router, authorizer logic and MCP code over in-memory storage.
// npm run mock  (listens on 127.0.0.1:8787; keys "owner-test-key-0123456789abcdef" and "agent-test-key-0123456789abcdef")
// Add --render to use the real Markdown renderer instead of a 1-pixel stand-in.
import http from 'node:http';
import { memoryDeps, type MemoryDeps } from '../src/lib/memory.ts';
import { handleApi } from '../src/core/api.ts';
import { authorize, bearer, checkSenderKey } from '../src/core/pairing.ts';
import { handleRpc } from '../src/core/mcp.ts';
import { HttpError } from '../src/lib/errors.ts';
import type { Renderer } from '../src/lib/types.ts';

const OPEN = new Set(['POST /v1/pair/start', 'POST /v1/pair/poll']);

export async function realRenderer(): Promise<Renderer> {
  const { render, RenderError } = await import('../src/render/renderer.ts');
  return {
    render: async (req) => {
      try {
        const r = await render(req);
        return { png: r.png, truncated: r.truncated, warnings: r.warnings };
      } catch (e) {
        if (e instanceof RenderError) throw new HttpError(422, 'render_failed', e.message); // as LambdaRenderer answers
        throw e;
      }
    },
  };
}

/** The mock runs on the wall clock, so rate limits and expiry behave as deployed. */
export const realClock = (d: MemoryDeps): MemoryDeps => Object.assign(d, { now: () => Date.now() });

export function startMock(opts: { port?: number; deps?: MemoryDeps } = {}): Promise<{ server: http.Server; url: string; deps: MemoryDeps }> {
  const deps = opts.deps ?? realClock(memoryDeps());
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url ?? '/', 'http://localhost');
    const method = (req.method ?? 'GET').toUpperCase();
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers[k] = v;
    const send = (status: number, h: Record<string, string>, b: string | Buffer) => { res.writeHead(status, h); res.end(b); };
    try {
      if (url.pathname === '/mcp') {
        if (method !== 'POST') return send(405, { 'content-type': 'application/json' }, '{"error":"method_not_allowed"}');
        const who = await checkSenderKey(deps, bearer(headers.authorization));
        if (!who) return send(401, { 'content-type': 'application/json', 'www-authenticate': 'Bearer realm="chartbeat"' }, '{"error":"unauthorized"}');
        const out = await handleRpc(deps, { type: 'sender', name: who }, body.toString('utf8'));
        return out === undefined ? send(202, {}, '') : send(200, { 'content-type': 'application/json' }, JSON.stringify(out));
      }
      if (!url.pathname.startsWith('/v1/')) return send(404, { 'content-type': 'application/json' }, '{"message":"Not Found"}');
      const routeKey = OPEN.has(`${method} ${url.pathname}`) ? `${method} ${url.pathname}`
        : url.pathname.startsWith('/v1/screen/') ? `${method} /v1/screen/{proxy+}` : `${method} /v1/{proxy+}`;
      let principal;
      if (!OPEN.has(routeKey)) {
        const auth = await authorize(deps, routeKey, headers.authorization);
        if (!auth.isAuthorized) return send(403, { 'content-type': 'application/json' }, '{"message":"Forbidden"}');
        principal = { type: auth.context.principalType, name: auth.context.name, tokenId: auth.context.tokenId } as const;
      }
      const out = await handleApi(deps, {
        method, path: url.pathname.slice(3), query: url.searchParams, headers, body, principal, sourceIp: req.socket.remoteAddress ?? '127.0.0.1',
      });
      send(out.status, out.headers, out.body);
    } catch (e) {
      send(500, { 'content-type': 'application/json' }, JSON.stringify({ error: 'mock', message: String(e) }));
    }
  });
  return new Promise((resolve) => server.listen(opts.port ?? 0, '127.0.0.1', () => {
    const addr = server.address() as { port: number };
    resolve({ server, url: `http://127.0.0.1:${addr.port}`, deps });
  }));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const renderer = process.argv.includes('--render') ? await realRenderer() : undefined;
  const { url } = await startMock({ port: Number(process.env.PORT ?? 8787), deps: realClock(memoryDeps({ renderer })) });
  console.log(`chartbeat mock API on ${url}/v1 and MCP on ${url}/mcp (keys: owner-test-key-0123456789abcdef, agent-test-key-0123456789abcdef)`);
}
