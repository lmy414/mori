import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import snapshot from '../vendor/minimax-code/core.json' with { type: 'json' };

const root = new URL('../', import.meta.url);
const upstream = new URL('vendor/minimax-code/', root);
const notices = [];
for (const [file, original] of Object.entries(snapshot.sha256)) {
  const expected = snapshot.localSha256[file] ?? original;
  const bytes = await readFile(new URL(file, upstream));
  if (createHash('sha256').update(bytes).digest('hex') !== expected) {
    throw Error(`MiniMax Code ${snapshot.commit} integrity check failed for ${file}`);
  }
  if (!file.includes('/')) notices.push(bytes.toString('utf8'));
}

// The ordinary run_script Worker is outside this port. The page gate still uses
// browser-script.ts for deadlines and input release after an interrupted action.
await build({
  absWorkingDir: fileURLToPath(root),
  entryPoints: ['src/browser-use/core.mjs'],
  outfile: 'lib/browser-use/core.js',
  platform: 'node',
  format: 'esm',
  target: 'node22',
  bundle: true,
  banner: { js: '/* ' + snapshot.repository + ' @ ' + snapshot.commit + '\n' + notices.join('\n') + '*/' },
  plugins: [{
    name: 'browser-core-programs-only',
    setup(builder) {
      builder.onLoad({ filter: /[\\/]browser-script\.ts$/ }, async ({ path }) => {
        const lines = (await readFile(path, 'utf8')).split('\n');
        return {
          loader: 'ts',
          contents: [
            "import { asNumber } from './browser-state.js';",
            "import { withTimeout } from './operation-timeout.js';",
            ...lines.slice(38, 51), lines[75], ...lines.slice(1273, 1317),
            "export class BrowserScriptRun { constructor() { throw Error('run_script is disabled'); } }"
          ].join('\n')
        };
      });
    }
  }]
});
