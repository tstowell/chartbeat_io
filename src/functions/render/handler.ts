// chartbeat-render: invoked directly by chartbeat-api and chartbeat-mcp (never through API Gateway).
// It gets everything in the request and returns the PNG; it can only write its own logs.
import { render, RenderError } from '../../render/renderer.ts';

export interface RenderEvent { markdown?: string; html?: string; svg?: string; width: number; height: number; theme?: 'light' | 'dark' }

export async function handler(event: RenderEvent) {
  try {
    const out = await render(event);
    console.log(JSON.stringify({ msg: 'render', width: event.width, height: event.height, theme: event.theme, kind: event.markdown !== undefined ? 'markdown' : event.svg !== undefined ? 'svg' : 'html', bytes: out.png.length, truncated: out.truncated, scale: out.scale, ms: out.ms }));
    return { png: out.png.toString('base64'), truncated: out.truncated, warnings: out.warnings };
  } catch (e) {
    if (e instanceof RenderError) return { error: e.code, message: e.message };
    throw e;
  }
}
