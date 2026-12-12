// npm run build: bundles each Lambda function with esbuild into dist/<function>/ (the template's CodeUri).
// Native packages (sharp for images, resvg for rendering) can't be bundled, so they're copied with their
// dependencies into the function's own node_modules. Run it in the arm64 build container (step 12 of docs/install.md),
// so npm ci has installed the linux-arm64 binaries that Lambda's arm64 runtime needs.
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const require = createRequire(path.join(root, 'package.json'));
const dist = path.join(root, 'dist');

const functions = {
  api: { natives: ['sharp'] },
  ws: { natives: [] },
  authorizer: { natives: [] },
  mcp: { natives: ['sharp'] },
  render: { natives: ['@resvg/resvg-js'], fonts: true },
};

const FONTS = [
  ...[400, 600, 700].flatMap((w) => ['normal', 'italic'].map((s) => `@fontsource/inter/files/inter-latin-${w}-${s}.woff`)),
  '@fontsource/jetbrains-mono/files/jetbrains-mono-latin-400-normal.woff',
];

function pkgDir(name, from = root) {
  let dir = from;
  for (;;) {
    const p = path.join(dir, 'node_modules', name);
    if (fs.existsSync(path.join(p, 'package.json'))) return p;
    const up = path.dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
}

/** The package and everything it depends on (optional dependencies only where installed). */
function closure(name, seen = new Map(), from = root) {
  const dir = pkgDir(name, from);
  // Lambda's runtime is glibc Linux, so the musl builds npm may have installed are left out.
  if (!dir || seen.has(name) || /musl/.test(name)) return seen;
  seen.set(name, dir);
  const pj = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  for (const dep of [...Object.keys(pj.dependencies ?? {}), ...Object.keys(pj.optionalDependencies ?? {})]) closure(dep, seen, dir);
  return seen;
}

const nativePlatforms = new Set();
fs.rmSync(dist, { recursive: true, force: true });
for (const [fn, cfg] of Object.entries(functions)) {
  const out = path.join(dist, fn);
  await build({
    entryPoints: [path.join(root, 'src/functions', fn, 'handler.ts')],
    outfile: path.join(out, 'index.js'),
    bundle: true, platform: 'node', target: 'node22', format: 'cjs', minify: true, sourcemap: false, legalComments: 'none',
    external: cfg.natives, logLevel: 'warning',
    // satori and marked are ESM; import.meta.url isn't used on the code paths we call, so a plain shim is enough.
    define: { 'import.meta.url': '__importMetaUrl' },
    banner: { js: 'const __importMetaUrl = require("url").pathToFileURL(__filename).href;' },
  });
  fs.writeFileSync(path.join(out, 'package.json'), JSON.stringify({ type: 'commonjs', private: true }) + '\n');
  for (const native of cfg.natives) {
    for (const [name, dir] of closure(native)) {
      const target = path.join(out, 'node_modules', name);
      fs.cpSync(dir, target, { recursive: true, dereference: true });
      const m = /(linux|darwin|win32)-(x64|arm64)/.exec(name);
      if (m) nativePlatforms.add(`${m[1]}-${m[2]}`);
    }
  }
  if (cfg.fonts) {
    fs.mkdirSync(path.join(out, 'fonts'), { recursive: true });
    for (const f of FONTS) fs.copyFileSync(require.resolve(f), path.join(out, 'fonts', path.basename(f)));
  }
  const size = du(out);
  console.log(`dist/${fn}: ${(size / 1024 / 1024).toFixed(1)} MB`);
}

function du(p) {
  const st = fs.statSync(p);
  if (!st.isDirectory()) return st.size;
  return fs.readdirSync(p).reduce((n, f) => n + du(path.join(p, f)), 0);
}

const platforms = [...nativePlatforms];
console.log(`native binaries copied for: ${platforms.join(', ') || 'none'}`);
if (!platforms.includes('linux-arm64')) {
  console.warn('WARNING: no linux-arm64 native binaries were found. Lambda runs arm64: build in the arm64 container (step 12 of docs/install.md) before deploying.');
  if (process.env.CHARTBEAT_REQUIRE_ARM64) process.exit(1);
}
