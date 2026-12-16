import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';

/** The shell `spawn(..., { shell: true })` uses, as agents and people know it. */
export function shellName(): string {
  return process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
}

/** Runs a command line through the system shell, with its output piped and no console window. */
export function shellSpawn(command: string, options: Pick<SpawnOptions, 'cwd' | 'env'> = {}): ChildProcess {
  return spawn(command, {
    ...options,
    shell: true,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    // Its own process group on macOS/Linux, so the whole group can be stopped.
    detached: process.platform !== 'win32'
  });
}

/** Stops the shell and everything it started (servers and build tools start child processes). */
export function killTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill());
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
  }
}
