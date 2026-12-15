export interface OpenBrowserOptions {
  headless?: boolean;
}

/** Opens the default browser. Never logs the URL (it may contain the launch token). */
export function openBrowser(url: string, opts: OpenBrowserOptions = {}): boolean {
  if (opts.headless || process.env.BOOKWRITER_HEADLESS === '1' || process.env.CI === '1') return false;
  try {
    if (process.platform === 'win32') {
      Bun.spawn(['cmd', '/c', 'start', '""', url], { stdout: 'ignore', stderr: 'ignore', stdin: 'ignore' });
    } else if (process.platform === 'darwin') {
      Bun.spawn(['open', url], { stdout: 'ignore', stderr: 'ignore' });
    } else {
      Bun.spawn(['xdg-open', url], { stdout: 'ignore', stderr: 'ignore' });
    }
    return true;
  } catch {
    return false;
  }
}
