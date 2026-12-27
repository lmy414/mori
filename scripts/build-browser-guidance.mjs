import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import manifest from '../vendor/minimax-code/guidance.json' with { type: 'json' };
import { createGuideDelivery } from '../lib/browser-use/guidance.mjs';

for (const [file, expected] of Object.entries(manifest.sha256)) {
  const bytes = await readFile(new URL('../vendor/minimax-code/' + file, import.meta.url));
  if (createHash('sha256').update(bytes).digest('hex') !== expected) {
    throw Error('Changed upstream Browser guidance ' + file);
  }
}
createGuideDelivery();
