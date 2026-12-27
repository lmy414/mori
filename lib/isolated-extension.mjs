import fs from 'node:fs/promises';
import path from 'node:path';
import { ROOT } from './paths.mjs';

// A private copy of the built Chromium extension for an isolated run.
//
// The production key is allowlisted by the user's Native Messaging host.
// Running an unpacked copy with a distinct ID and without the native messaging
// permission prevents even the first service-worker startup from contacting
// that host, so an isolated trial never touches the daily installation.
export async function isolatedChromiumExtension(runDir, source = path.join(ROOT, 'adapters/chromium/extension')) {
  const extension = path.join(runDir, 'extension');
  await fs.cp(source, extension, { recursive: true });
  const manifestFile = path.join(extension, 'manifest.json');
  const manifest = JSON.parse(await fs.readFile(manifestFile, 'utf8'));
  delete manifest.key;
  manifest.permissions = manifest.permissions.filter(permission => permission !== 'nativeMessaging');
  await fs.writeFile(manifestFile, JSON.stringify(manifest));
  return extension;
}
