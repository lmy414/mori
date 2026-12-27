import { createHash } from 'node:crypto';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { transform } from 'esbuild';
import snapshot from '../vendor/minimax-code/transport.json' with { type: 'json' };

const vendor = new URL('../vendor/minimax-code/', import.meta.url);
const notices = [];
let source;
for (const [file, digest] of Object.entries(snapshot.sha256)) {
  const bytes = await readFile(new URL(file, vendor));
  if (createHash('sha256').update(bytes).digest('hex') !== digest) throw Error('Changed upstream file ' + file);
  if (file === 'excerpts/CoreTransport.ts') source = bytes.toString('utf8');
  else notices.push(bytes.toString('utf8'));
}
const { code } = await transform(source + '\nexport { CoreTransport };', {
  loader: 'ts', format: 'esm', target: 'node22',
  banner: '/* ' + snapshot.repository + ' @ ' + snapshot.commit + '\n' + notices.join('\n') + '*/'
});
const output = new URL('../lib/browser-use/', import.meta.url);
await mkdir(output, { recursive: true });
await writeFile(new URL('core-transport.js', output), code);
