// npm run build:web -- --account 123456789012 --region us-east-1 [--domain chartbeat.io] [--out dist-web]
// Writes the screen page with config.js and a Content-Security-Policy naming the exact images bucket host.
import fs from 'node:fs';
import path from 'node:path';

const args = Object.fromEntries(process.argv.slice(2).reduce((a, v, i, all) => (v.startsWith('--') ? [...a, [v.slice(2), all[i + 1]]] : a), []));
const account = args.account ?? process.env.ACCT;
const region = args.region ?? process.env.REGION;
const domain = args.domain ?? process.env.DOMAIN ?? 'chartbeat.io';
const out = path.resolve(args.out ?? 'dist-web');
if (!/^\d{12}$/.test(account ?? '') || !/^[a-z]{2}(-[a-z]+)+-\d$/.test(region ?? '') || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) {
  console.error('Usage: npm run build:web -- --account <12-digit account id> --region <aws region> [--domain chartbeat.io]');
  process.exit(2);
}
const api = `https://api.${domain}/v1`;
const ws = `wss://ws.${domain}`;
const images = `https://chartbeat-images-${account}.s3.${region}.amazonaws.com`;
const csp = [
  "default-src 'none'", "script-src 'self'", "style-src 'self'", `img-src ${images}`,
  `connect-src https://api.${domain} ${ws}`, "base-uri 'none'", "form-action 'none'", "object-src 'none'",
].join('; ');
const src = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../web');
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, 'index.html'), fs.readFileSync(path.join(src, 'index.html'), 'utf8').replace('__CSP__', csp));
for (const f of ['app.js', 'style.css']) fs.copyFileSync(path.join(src, f), path.join(out, f));
fs.writeFileSync(path.join(out, 'config.js'), `window.CHARTBEAT_CONFIG = ${JSON.stringify({ api, ws })};\n`);
console.log(`Wrote ${out} for ${domain} (images from ${images})`);
