// chartbeat-ws: $connect (redeems the one-time ticket), $disconnect and ping on wss://ws.<domain>.
import { awsDeps } from '../../lib/aws.ts';
import { disconnect, redeemTicket } from '../../core/pairing.ts';
import { HttpError } from '../../lib/errors.ts';
import type { Deps } from '../../lib/types.ts';

let deps: Deps | undefined;

export interface WsEvent {
  requestContext: { routeKey: string; connectionId: string; eventType?: string };
  queryStringParameters?: Record<string, string | undefined>;
  body?: string;
}

export async function handle(event: WsEvent, d: Deps) {
  const { routeKey, connectionId } = event.requestContext;
  try {
    if (routeKey === '$connect') {
      const r = await redeemTicket(d, event.queryStringParameters?.ticket, connectionId);
      d.log('connected', { screen: r.screen });
      return { statusCode: 200 };
    }
    if (routeKey === '$disconnect') {
      await disconnect(d, connectionId);
      return { statusCode: 200 };
    }
    // ping only keeps the connection from idling out (API Gateway drops idle sockets after 10 minutes); no reply.
    if (routeKey === 'ping') return { statusCode: 200 };
    return { statusCode: 400, body: 'Unknown action' };
  } catch (e) {
    if (e instanceof HttpError) return { statusCode: e.status, body: e.message };
    d.log('ws error', { error: String(e) });
    return { statusCode: 500 };
  }
}

/** The Lambda entry point. Lambda passes (event, context), so the dependencies are never taken from the second argument. */
export const handler = (event: WsEvent) => handle(event, (deps ??= awsDeps()));
