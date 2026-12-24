/** A problem with the content or the request, answered as a message to the sender rather than a crash. */
export class RenderError extends Error {
  code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}
