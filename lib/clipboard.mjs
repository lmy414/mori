import { spawnSync } from 'node:child_process';
import { statSync } from 'node:fs';
import path from 'node:path';

const TIMEOUT_MS = 10000;
const FAILED = '系统剪贴板操作失败';
const MISSING = '未找到可用的系统剪贴板工具，请安装 xclip、xsel 或 wl-clipboard。';

const windowsCommand = read =>
  '[Console]::InputEncoding=[Text.UTF8Encoding]::new($false);[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);' +
  (read ? '$v=Get-Clipboard -Raw;[Console]::Write($v)' : '$v=[Console]::In.ReadToEnd();Set-Clipboard -Value $v');

const windowsOptions = { encoding: 'utf8', windowsHide: true, timeout: TIMEOUT_MS };
// Clipboard helpers fork to keep owning the selection, so writes must not hold
// pipes open. Reading still needs stdout piped.
const detachedWrite = { stdio: ['pipe', 'ignore', 'ignore'] };

function executableOnPath(env, name) {
  for (const directory of String(env.PATH || '').split(path.delimiter)) {
    if (!directory) continue;
    try {
      if (statSync(`${directory}/${name}`).isFile()) return `${directory}/${name}`;
    } catch { /* keep scanning */ }
  }
  return '';
}

export function clipboardBackend(env = process.env, platform = process.platform) {
  if (platform === 'win32') {
    return {
      kind: 'windows',
      read: { command: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command', windowsCommand(true)], options: windowsOptions },
      write: { command: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command', windowsCommand(false)], options: windowsOptions },
    };
  }
  if (platform === 'linux') {
    if (env.WAYLAND_DISPLAY && executableOnPath(env, 'wl-copy') && executableOnPath(env, 'wl-paste')) {
      return {
        kind: 'wayland',
        read: { command: 'wl-paste', args: ['--no-newline'], options: windowsOptions },
        write: { command: 'wl-copy', args: [], options: { ...windowsOptions, ...detachedWrite } },
      };
    }
    if (executableOnPath(env, 'xclip')) {
      return {
        kind: 'xclip',
        read: { command: 'xclip', args: ['-selection', 'clipboard', '-o'], options: windowsOptions },
        write: { command: 'xclip', args: ['-selection', 'clipboard', '-i'], options: { ...windowsOptions, ...detachedWrite } },
      };
    }
    if (executableOnPath(env, 'xsel')) {
      return {
        kind: 'xsel',
        read: { command: 'xsel', args: ['--clipboard', '--output'], options: windowsOptions },
        write: { command: 'xsel', args: ['--clipboard', '--input'], options: { ...windowsOptions, ...detachedWrite } },
      };
    }
  }
  return null;
}

export function readClipboard(env = process.env, platform = process.platform) {
  const backend = clipboardBackend(env, platform);
  if (!backend) throw Error(MISSING);
  const result = spawnSync(backend.read.command, backend.read.args, { ...backend.read.options, env });
  if (result.status !== 0) throw Error(FAILED);
  return result.stdout;
}

export function writeClipboard(text, env = process.env, platform = process.platform) {
  const backend = clipboardBackend(env, platform);
  if (!backend) throw Error(MISSING);
  const value = String(text || '');
  const result = spawnSync(backend.write.command, backend.write.args, { input: value, ...backend.write.options, env });
  if (result.status !== 0) throw Error(FAILED);
  return value.length;
}
