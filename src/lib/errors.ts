export class HttpError extends Error {
  status: number;
  code: string;
  extra: Record<string, unknown>;
  headers: Record<string, string>;
  constructor(status: number, code: string, message?: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
    super(message ?? code);
    this.status = status;
    this.code = code;
    this.extra = extra;
    this.headers = headers;
  }
}

export const badRequest = (msg: string, extra: Record<string, unknown> = {}) => new HttpError(400, 'bad_request', msg, extra);
export const notFound = (msg: string) => new HttpError(404, 'not_found', msg);
export const conflict = (code: string, msg: string, extra: Record<string, unknown> = {}) => new HttpError(409, code, msg, extra);
