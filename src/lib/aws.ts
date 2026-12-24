// Production Deps: DynamoDB, S3, API Gateway management, Lambda (render), SNS and Parameter Store.
import { randomBytes } from 'node:crypto';
import { DynamoDBClient, ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, ScanCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, PutObjectTaggingCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { ApiGatewayManagementApiClient, DeleteConnectionCommand, GoneException, PostToConnectionCommand } from '@aws-sdk/client-apigatewaymanagementapi';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { PublishCommand, SNSClient } from '@aws-sdk/client-sns';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import type { Alerts, Deps, Item, Keys, Renderer, RenderRequest, Sockets, Store, Table } from './types.ts';
import { HttpError } from './errors.ts';

const env = (k: string, fallback?: string) => {
  const v = process.env[k] ?? fallback;
  if (v === undefined) throw new Error(`Missing environment variable ${k}`);
  return v;
};

export class DynamoTable implements Table {
  doc: DynamoDBDocumentClient;
  name: string;
  constructor(name: string, client = new DynamoDBClient({})) {
    this.name = name;
    this.doc = DynamoDBDocumentClient.from(client, { marshallOptions: { removeUndefinedValues: true } });
  }
  async get(pk: string, sk: string) {
    return (await this.doc.send(new GetCommand({ TableName: this.name, Key: { pk, sk }, ConsistentRead: true }))).Item;
  }
  async put(item: Item, opts: { ifNotExists?: boolean; ifEquals?: Record<string, unknown> } = {}) {
    const names: Record<string, string> = {}, values: Record<string, unknown> = {};
    let cond: string | undefined;
    if (opts.ifNotExists) cond = 'attribute_not_exists(pk)';
    if (opts.ifEquals) {
      cond = Object.keys(opts.ifEquals).map((f, i) => { names[`#c${i}`] = f; values[`:c${i}`] = opts.ifEquals![f]; return `#c${i} = :c${i}`; }).join(' AND ');
    }
    try {
      await this.doc.send(new PutCommand({
        TableName: this.name, Item: item, ConditionExpression: cond,
        ExpressionAttributeNames: Object.keys(names).length ? names : undefined,
        ExpressionAttributeValues: Object.keys(values).length ? values : undefined,
      }));
      return true;
    } catch (e) {
      if (e instanceof ConditionalCheckFailedException) return false;
      throw e;
    }
  }
  async delete(pk: string, sk: string, opts: { ifExists?: boolean } = {}) {
    try {
      const out = await this.doc.send(new DeleteCommand({
        TableName: this.name, Key: { pk, sk }, ReturnValues: 'ALL_OLD',
        ConditionExpression: opts.ifExists ? 'attribute_exists(pk)' : undefined,
      }));
      return out.Attributes;
    } catch (e) {
      if (e instanceof ConditionalCheckFailedException) return undefined;
      throw e;
    }
  }
  async query(pk: string, skPrefix = '') {
    const items: Item[] = [];
    let start: Record<string, unknown> | undefined;
    do {
      const out = await this.doc.send(new QueryCommand({
        TableName: this.name, ExclusiveStartKey: start, ConsistentRead: true,
        KeyConditionExpression: skPrefix ? 'pk = :pk AND begins_with(sk, :sp)' : 'pk = :pk',
        ExpressionAttributeValues: skPrefix ? { ':pk': pk, ':sp': skPrefix } : { ':pk': pk },
      }));
      items.push(...(out.Items ?? []));
      start = out.LastEvaluatedKey;
    } while (start);
    return items;
  }
  async scan(f: { pkPrefix?: string; sk?: string; skPrefix?: string }) {
    const parts: string[] = [], values: Record<string, unknown> = {};
    if (f.pkPrefix) { parts.push('begins_with(pk, :pp)'); values[':pp'] = f.pkPrefix; }
    if (f.sk !== undefined) { parts.push('sk = :sk'); values[':sk'] = f.sk; }
    if (f.skPrefix) { parts.push('begins_with(sk, :sp)'); values[':sp'] = f.skPrefix; }
    const items: Item[] = [];
    let start: Record<string, unknown> | undefined;
    do {
      const out = await this.doc.send(new ScanCommand({
        TableName: this.name, ExclusiveStartKey: start, ConsistentRead: true,
        FilterExpression: parts.length ? parts.join(' AND ') : undefined,
        ExpressionAttributeValues: parts.length ? values : undefined,
      }));
      items.push(...(out.Items ?? []));
      start = out.LastEvaluatedKey;
    } while (start);
    return items;
  }
  async add(pk: string, sk: string, field: string, by: number, set: Item = {}) {
    const names: Record<string, string> = { '#f': field }, values: Record<string, unknown> = { ':by': by };
    const sets = Object.keys(set).map((k, i) => { names[`#s${i}`] = k; values[`:s${i}`] = set[k]; return `#s${i} = :s${i}`; });
    const out = await this.doc.send(new UpdateCommand({
      TableName: this.name, Key: { pk, sk },
      UpdateExpression: `ADD #f :by${sets.length ? ` SET ${sets.join(', ')}` : ''}`,
      ExpressionAttributeNames: names, ExpressionAttributeValues: values, ReturnValues: 'UPDATED_NEW',
    }));
    return Number(out.Attributes?.[field] ?? by);
  }
}

export class S3Store implements Store {
  s3 = new S3Client({});
  bucket: string;
  constructor(bucket: string) { this.bucket = bucket; }
  async put(key: string, body: Buffer, contentType: string) {
    await this.s3.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: contentType, CacheControl: 'private, max-age=604800, immutable' }));
  }
  async get(key: string) {
    const out = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    return Buffer.from(await out.Body!.transformToByteArray());
  }
  async delete(key: string) { await this.s3.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key })); }
  async tag(key: string, tags: Record<string, string>) {
    await this.s3.send(new PutObjectTaggingCommand({ Bucket: this.bucket, Key: key, Tagging: { TagSet: Object.entries(tags).map(([Key, Value]) => ({ Key, Value })) } }));
  }
  async presign(key: string, seconds: number) {
    return getSignedUrl(this.s3, new GetObjectCommand({ Bucket: this.bucket, Key: key }), { expiresIn: seconds });
  }
}

export class ApiGatewaySockets implements Sockets {
  client: ApiGatewayManagementApiClient;
  constructor(endpoint: string) { this.client = new ApiGatewayManagementApiClient({ endpoint }); }
  async send(connectionId: string, message: unknown) {
    try {
      await this.client.send(new PostToConnectionCommand({ ConnectionId: connectionId, Data: Buffer.from(JSON.stringify(message)) }));
      return true;
    } catch (e) {
      if (e instanceof GoneException || (e as any)?.$metadata?.httpStatusCode === 410) return false;
      throw e;
    }
  }
  async close(connectionId: string) {
    try { await this.client.send(new DeleteConnectionCommand({ ConnectionId: connectionId })); } catch { /* already gone */ }
  }
}

export class LambdaRenderer implements Renderer {
  lambda = new LambdaClient({});
  fn: string;
  constructor(fn: string) { this.fn = fn; }
  async render(req: RenderRequest) {
    const out = await this.lambda.send(new InvokeCommand({ FunctionName: this.fn, Payload: Buffer.from(JSON.stringify(req)) }));
    const text = Buffer.from(out.Payload ?? []).toString('utf8');
    const body = text ? JSON.parse(text) : {};
    // A drawing that is too much work runs out of time or memory every time, so the sender is told not to retry (422, not 502).
    if (out.FunctionError && req.svg !== undefined && /timed out|signal: killed|out of memory/i.test(String(body.errorMessage))) {
      throw new HttpError(422, 'render_failed', 'The SVG takes too long or too much memory to draw; simplify it (large blurs and patterns cost the most)');
    }
    if (out.FunctionError) throw new HttpError(502, 'render_failed', `Rendering failed: ${body.errorMessage ?? out.FunctionError}`);
    if (body.error) throw new HttpError(422, 'render_failed', String(body.message ?? body.error));
    return { png: Buffer.from(body.png, 'base64'), truncated: !!body.truncated, warnings: body.warnings ?? [] };
  }
}

export class SnsAlerts implements Alerts {
  sns = new SNSClient({});
  topic?: string;
  constructor(topic?: string) { this.topic = topic || undefined; }
  async publish(subject: string, message: string) {
    if (!this.topic) { console.log(JSON.stringify({ msg: 'alert (no topic set)', subject })); return; }
    try {
      await this.sns.send(new PublishCommand({ TopicArn: this.topic, Subject: subject.slice(0, 99), Message: message }));
    } catch (e) {
      console.log(JSON.stringify({ msg: 'alert failed', subject, error: String(e) }));
    }
  }
}

/** Reads /chartbeat/keys/<name> on every call, so a replaced hash takes effect at once inside the function. */
export class SsmKeys implements Keys {
  ssm = new SSMClient({});
  prefix: string;
  names: string[];
  constructor(prefix: string, names: string[]) { this.prefix = prefix; this.names = names; }
  async hashes() {
    const out = await Promise.all(this.names.map(async (name) => {
      try {
        const r = await this.ssm.send(new GetParameterCommand({ Name: `${this.prefix}${name}` }));
        return { name, hash: String(r.Parameter?.Value ?? '').trim().toLowerCase() };
      } catch (e) {
        if ((e as Error).name === 'ParameterNotFound') return null;
        throw e;
      }
    }));
    return out.filter((x): x is { name: string; hash: string } => !!x && /^[0-9a-f]{64}$/.test(x.hash));
  }
}

const log = (message: string, fields: Record<string, unknown> = {}) => console.log(JSON.stringify({ msg: message, ...fields }));

/** Builds Deps from the environment. Parts a function doesn't use are created lazily. */
export function awsDeps(): Deps {
  let table: Table | undefined, store: Store | undefined, sockets: Sockets | undefined, renderer: Renderer | undefined, alerts: Alerts | undefined, keys: Keys | undefined;
  return {
    get table() { return (table ??= new DynamoTable(env('TABLE_NAME'))); },
    get store() { return (store ??= new S3Store(env('IMAGES_BUCKET'))); },
    get sockets() { return (sockets ??= new ApiGatewaySockets(env('WS_ENDPOINT'))); },
    get renderer() { return (renderer ??= new LambdaRenderer(env('RENDER_FUNCTION', 'chartbeat-render'))); },
    get alerts() { return (alerts ??= new SnsAlerts(process.env.ALERTS_TOPIC_ARN)); },
    get keys() { return (keys ??= new SsmKeys(env('KEY_PREFIX', '/chartbeat/keys/'), env('KEY_NAMES', 'owner,agent').split(',').map((s) => s.trim()).filter(Boolean))); },
    config: {
      pairNumberMaxTries: Number(process.env.PAIR_NUMBER_MAX_TRIES ?? 3) || 3,
      screenTokenMaxAgeDays: Number(process.env.SCREEN_TOKEN_MAX_AGE_DAYS ?? 0) || 0,
    },
    now: () => Date.now(),
    random: (n: number) => randomBytes(n),
    log,
  } as Deps;
}
