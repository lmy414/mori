import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import snapshot from '../vendor/minimax-code/programs.json' with { type: 'json' };

const root = new URL('../', import.meta.url);
const upstream = new URL('vendor/minimax-code/', root);
const contract = 'packages/agent-tools/src/desktop/local-browser-program.ts';
for (const [file, original] of Object.entries(snapshot.sha256)) {
  const expected = snapshot.localSha256[file] ?? original;
  const bytes = await readFile(new URL(file, upstream));
  if (createHash('sha256').update(bytes).digest('hex') !== expected) {
    throw Error(`MiniMax Code ${snapshot.commit} integrity check failed for ${file}`);
  }
}

// This pinned module also defines TypeBox schemas and desktop tool descriptions.
// Select its three constants and readBrowserProgramInput verbatim without importing that workspace.
const lines = (await readFile(new URL(contract, upstream), 'utf8')).split('\n');
const input = [...lines.slice(18, 21), ...lines.slice(173, 203)].join('\n');

await build({
  absWorkingDir: fileURLToPath(root),
  entryPoints: {
    programs: 'src/browser-use/programs.mjs',
    'browser-program-worker': 'vendor/minimax-code/packages/local-runtime-v2/src/service/browser-use/program/browser-program-worker.ts'
  },
  outdir: 'lib/browser-use',
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  external: ['quickjs-emscripten'],
  banner: { js: '/* Includes MiniMax Code (MIT). See vendor/minimax-code/LICENSE and NOTICE. */' },
  plugins: [{
    name: 'browser-program-workspace',
    setup(builder) {
      builder.onResolve({ filter: /^@mavis\/agent-tools\/desktop$/ }, () => ({ path: contract, namespace: 'program' }));
      builder.onLoad({ filter: /.*/, namespace: 'program' }, () => ({ contents: input, loader: 'ts' }));
      builder.onResolve({ filter: /^\.\.\/\.\.\/\.\.\/infra\/logging\/logger\.js$/ }, () => ({
        path: fileURLToPath(new URL('src/browser-use/program-logger.mjs', root))
      }));
    }
  }]
});
