// chartbeat-mcp: the remote MCP server at https://mcp.<domain>/mcp (stateless Streamable HTTP, JSON answers).
// The bearer key is checked against Parameter Store on every request; there is no authorizer on this API.
import { awsDeps } from '../../lib/aws.ts';
import { bearer, checkSenderKey } from '../../core/pairing.ts';
import { handleRpc } from '../../core/mcp.ts';
import type { Deps } from '../../lib/types.ts';
import type { HttpEventV2 } from '../api/handler.ts';

let deps: Deps | undefined;

const json = (statusCode: number, body: unknown, headers: Record<string, string> = {}) =>
  ({ statusCode, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers }, body: JSON.stringify(body) });

export interface McpResult { statusCode: number; headers: Record<string, string>; body: string }

export async function handle(event: HttpEventV2, d: Deps): Promise<McpResult> {
  const method = event.requestContext.http.method.toUpperCase();
  const path = event.rawPath.replace(/\/+$/, '');
  if (path !== '/mcp') return json(404, { error: 'not_found' });
  if (method !== 'POST') return json(405, { error: 'method_not_allowed', message: 'This server answers POST only (stateless mode)' }, { allow: 'POST' });

  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(event.headers ?? {})) if (v !== undefined) headers[k.toLowerCase()] = v;
  const who = await checkSenderKey(d, bearer(headers.authorization));
  if (!who) {
    // Never the header's value: only whether it came and had the Bearer prefix, so a misconfigured client can be told apart.
    const auth = headers.authorization;
    d.log('mcp unauthorized', {
      ip: event.requestContext.http.sourceIp,
      header: auth === undefined ? 'missing' : /^\s*Bearer\s/i.test(auth) ? 'bearer' : 'no-bearer-prefix',
    });
    return json(401, { error: 'unauthorized', message: 'Send Authorization: Bearer <key>' }, { 'www-authenticate': 'Bearer realm="chartbeat"' });
  }
  const body = event.body ? Buffer.from(event.body, event.isBase64Encoded ? 'base64' : 'utf8').toString('utf8') : '';
  if (body.length > 6 * 1024 * 1024) return json(413, { error: 'too_large' });
  const out = await handleRpc(d, { type: 'sender', name: who }, body);
  if (out === undefined) return { statusCode: 202, headers: { 'cache-control': 'no-store' }, body: '' };
  return json(200, out);
}

/** The Lambda entry point. Lambda passes (event, context), so the dependencies are never taken from the second argument. */
export const handler = (event: HttpEventV2) => handle(event, (deps ??= awsDeps()));
