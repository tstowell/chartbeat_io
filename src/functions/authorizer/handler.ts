// chartbeat-authorizer: Lambda authorizer for the HTTP API (simple responses, cached 300 s per route + header).
import { awsDeps } from '../../lib/aws.ts';
import { authorize } from '../../core/pairing.ts';
import type { Deps } from '../../lib/types.ts';

let deps: Deps | undefined;

export interface AuthorizerEvent { routeKey: string; headers?: Record<string, string | undefined>; identitySource?: string[] }

export async function handle(event: AuthorizerEvent, d: Deps) {
  const header = event.headers?.authorization ?? event.headers?.Authorization ?? event.identitySource?.[0];
  try {
    return await authorize(d, event.routeKey, header);
  } catch (e) {
    d.log('authorizer error', { error: String(e) });
    return { isAuthorized: false };
  }
}

/** The Lambda entry point. Lambda passes (event, context), so the dependencies are never taken from the second argument. */
export const handler = (event: AuthorizerEvent) => handle(event, (deps ??= awsDeps()));
