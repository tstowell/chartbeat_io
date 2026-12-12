// chartbeat-api: every HTTP route behind api.<domain>. The authorizer has already checked the credential.
import { awsDeps } from '../../lib/aws.ts';
import { handleApi, type ApiRequest } from '../../core/api.ts';
import type { Deps, Principal } from '../../lib/types.ts';

let deps: Deps | undefined;

export interface HttpEventV2 {
  rawPath: string;
  rawQueryString?: string;
  headers?: Record<string, string | undefined>;
  body?: string;
  isBase64Encoded?: boolean;
  requestContext: { http: { method: string; sourceIp: string }; authorizer?: { lambda?: { principalType?: string; name?: string; tokenId?: string } } };
}

export function toRequest(event: HttpEventV2): ApiRequest {
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(event.headers ?? {})) if (v !== undefined) headers[k.toLowerCase()] = v;
  const a = event.requestContext.authorizer?.lambda;
  const principal: Principal | undefined = !a?.name ? undefined
    : a.principalType === 'sender' ? { type: 'sender', name: a.name }
    : a.principalType === 'screen' ? { type: 'screen', name: a.name, tokenId: a.tokenId } : undefined;
  return {
    method: event.requestContext.http.method.toUpperCase(),
    path: event.rawPath.replace(/^\/v1(?=\/)/, ''),
    query: new URLSearchParams(event.rawQueryString ?? ''),
    headers,
    body: event.body ? Buffer.from(event.body, event.isBase64Encoded ? 'base64' : 'utf8') : Buffer.alloc(0),
    principal,
    sourceIp: event.requestContext.http.sourceIp,
  };
}

export async function handle(event: HttpEventV2, d: Deps) {
  const res = await handleApi(d, toRequest(event));
  const binary = Buffer.isBuffer(res.body);
  return {
    statusCode: res.status,
    headers: { 'cache-control': 'no-store', ...res.headers },
    body: binary ? (res.body as Buffer).toString('base64') : res.body,
    isBase64Encoded: binary,
  };
}

/** The Lambda entry point. Lambda passes (event, context), so the dependencies are never taken from the second argument. */
export const handler = (event: HttpEventV2) => handle(event, (deps ??= awsDeps()));
