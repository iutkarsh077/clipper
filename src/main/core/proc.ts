import { spawn, type ChildProcess } from 'node:child_process';

/**
 * Stops a process and everything it started. On Windows, yt-dlp.exe is a
 * launcher that runs the real program as a child; killing only the launcher
 * leaves the child running and holding its files open, so use taskkill /T.
 */
export function killTree(p: ChildProcess, force = false) {
  if (process.platform === 'win32' && p.pid) {
    try { spawn('taskkill', ['/pid', String(p.pid), '/T', ...(force ? ['/F'] : [])], { windowsHide: true, stdio: 'ignore' }).on('error', () => p.kill()); return; } catch { /* fall through */ }
  }
  p.kill(force ? 'SIGKILL' : 'SIGTERM');
}

export interface RunResult { code: number; stdout: string; stderr: string; }

/** Run a program to completion. Arguments are passed as an array (no shell). */
export function run(cmd: string, args: string[], opts: { timeoutMs?: number; cwd?: string } = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd: opts.cwd, windowsHide: true });
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', (d) => { stdout += d.toString(); });
    p.stderr.on('data', (d) => { stderr += d.toString(); });
    const timer = opts.timeoutMs ? setTimeout(() => killTree(p, true), opts.timeoutMs) : null;
    p.on('error', (e) => { if (timer) clearTimeout(timer); reject(e); });
    p.on('close', (code) => { if (timer) clearTimeout(timer); resolve({ code: code ?? -1, stdout, stderr }); });
  });
}
