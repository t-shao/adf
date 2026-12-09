import { spawn } from 'node:child_process';

export function webSessionUrl(port: number, token: string): string {
  return `http://127.0.0.1:${port}/#token=${encodeURIComponent(token)}`;
}

export function browserLaunchCommand(url: string, platform = process.platform) {
  if (platform === 'darwin') return { executable: 'open', args: [url] };
  if (platform === 'linux') return { executable: 'xdg-open', args: [url] };
  throw new Error(`Automatic browser opening is unsupported on ${platform}`);
}

export function openBrowser(url: string): void {
  const { executable, args } = browserLaunchCommand(url);
  const child = spawn(executable, args, { detached: true, stdio: 'ignore', shell: false });
  child.once('error', error => process.stderr.write(`Could not open browser: ${error.message}\n`));
  child.unref();
}
