import { spawn, type ChildProcess } from 'node:child_process';
import type { LocalServerState, LocalServerStatus } from '../../shared/domain';
import { ProviderError } from '../providers';
import type { EventSink } from './events';

/** What the manager needs to know about a provider. */
export interface ServerTarget {
  id: string;
  name: string;
  baseUrl: string | null;
  startCommand: string | null;
}

export interface LocalServerOptions {
  /** How long a server may take to answer after starting (large models load slowly). */
  startTimeoutMs?: number;
  /** How often to check whether a starting server answers. */
  pollIntervalMs?: number;
  /** Whether a server answers at `baseUrl`; for tests. */
  probe?(baseUrl: string, signal: AbortSignal): Promise<boolean>;
  /** Starts the command; for tests. */
  spawn?(command: string): ChildProcess;
  /** Stops a started server and the processes it started; for tests. */
  kill?(child: ChildProcess): void;
}

const LOG_LINES = 200;
const PROBE_TIMEOUT_MS = 2_000;

interface Server {
  state: LocalServerState;
  error: string | null;
  child: ChildProcess | null;
  /** Resolves once the server answers; rejects if it fails to start. */
  ready: Promise<void> | null;
  /** Tells a start in progress that the user stopped it. */
  cancelStart: (() => void) | null;
  log: string[];
}

/** Any HTTP answer counts: a server that rejects the request is still up. */
async function httpProbe(baseUrl: string, signal: AbortSignal): Promise<boolean> {
  try {
    await fetch(`${baseUrl}/models`, { signal: AbortSignal.any([signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]) });
    return true;
  } catch {
    return false;
  }
}

function shellSpawn(command: string): ChildProcess {
  return spawn(command, {
    shell: true,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    // Its own process group on macOS/Linux, so the whole group can be stopped.
    detached: process.platform !== 'win32'
  });
}

/** Stops the shell and everything it started (servers often run as child processes). */
function killTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill());
  } else {
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      child.kill('SIGTERM');
    }
  }
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true }
    );
  });

/**
 * Starts local model servers (Ollama, vLLM, LM Studio's CLI, ...) when an agent needs one, using
 * the start command the user gave the provider. A server that already answers is used as is.
 * Servers AgentDesk started are stopped when it quits.
 */
export class LocalServerManager {
  private readonly servers = new Map<string, Server>();
  private readonly startTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly probe: NonNullable<LocalServerOptions['probe']>;
  private readonly spawnCommand: NonNullable<LocalServerOptions['spawn']>;
  private readonly kill: NonNullable<LocalServerOptions['kill']>;

  constructor(
    private readonly events: EventSink,
    options: LocalServerOptions = {}
  ) {
    this.startTimeoutMs = options.startTimeoutMs ?? 5 * 60_000;
    this.pollIntervalMs = options.pollIntervalMs ?? 1_000;
    this.probe = options.probe ?? httpProbe;
    this.spawnCommand = options.spawn ?? shellSpawn;
    this.kill = options.kill ?? killTree;
  }

  private server(id: string): Server {
    let server = this.servers.get(id);
    if (!server) {
      server = { state: 'stopped', error: null, child: null, ready: null, cancelStart: null, log: [] };
      this.servers.set(id, server);
    }
    return server;
  }

  private statusOf(id: string): LocalServerStatus {
    const server = this.servers.get(id);
    return {
      providerId: id,
      state: server?.state ?? 'stopped',
      ownedByApp: Boolean(server?.child && server.child.exitCode === null && server.child.signalCode === null),
      error: server?.error ?? null
    };
  }

  private set(id: string, state: LocalServerState, error: string | null = null): void {
    const server = this.server(id);
    server.state = state;
    server.error = error;
    this.events.emit({ type: 'local_server.changed', status: this.statusOf(id) });
  }

  /** The current state; for a server AgentDesk is not managing, checks whether it answers. */
  async status(target: ServerTarget): Promise<LocalServerStatus> {
    const server = this.servers.get(target.id);
    if (target.baseUrl && server?.state !== 'starting' && !server?.child) {
      const up = await this.probe(target.baseUrl, AbortSignal.timeout(PROBE_TIMEOUT_MS));
      const state: LocalServerState = up ? 'running' : server?.state === 'failed' ? 'failed' : 'stopped';
      if (state !== (server?.state ?? 'stopped')) this.set(target.id, state, state === 'failed' ? (server?.error ?? null) : null);
    }
    return this.statusOf(target.id);
  }

  /** The server's recent output, if AgentDesk started it. */
  log(id: string): string {
    return this.servers.get(id)?.log.join('\n') ?? '';
  }

  /**
   * Makes sure the provider's server answers, starting it if needed. Does nothing for
   * providers without a start command. Throws a ProviderError if it can't be started.
   */
  async ensureRunning(target: ServerTarget, signal?: AbortSignal): Promise<void> {
    if (!target.startCommand || !target.baseUrl) return;
    const server = this.server(target.id);
    if (server.state === 'running' && server.child) return;
    if (server.state !== 'starting' && (await this.probe(target.baseUrl, signal ?? AbortSignal.timeout(PROBE_TIMEOUT_MS)))) {
      if (server.state !== 'running') this.set(target.id, 'running');
      return;
    }
    signal?.throwIfAborted();
    const ready = server.state === 'starting' && server.ready ? server.ready : this.start(target);
    // Waiting can be stopped; the server keeps starting for the next request.
    if (!signal) return ready;
    await Promise.race([
      ready,
      new Promise<never>((_, reject) => {
        if (signal.aborted) reject(signal.reason);
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      })
    ]);
  }

  /** Runs the start command and waits until the server answers. */
  start(target: ServerTarget): Promise<void> {
    const server = this.server(target.id);
    if (server.state === 'starting' && server.ready) return server.ready;
    if (!target.startCommand || !target.baseUrl) return Promise.reject(new ProviderError(`${target.name} has no start command.`));

    server.log = [`$ ${target.startCommand}`];
    let child: ChildProcess;
    try {
      child = this.spawnCommand(target.startCommand);
    } catch (error) {
      const message = `The start command could not be run: ${error instanceof Error ? error.message : String(error)}`;
      this.set(target.id, 'failed', message);
      return Promise.reject(new ProviderError(message));
    }
    server.child = child;
    const append = (chunk: Buffer | string) => {
      for (const line of String(chunk).split(/\r?\n/)) if (line.trim()) server.log.push(line);
      if (server.log.length > LOG_LINES) server.log.splice(0, server.log.length - LOG_LINES);
    };
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);

    let exited: string | null = null;
    const onExit = (code: number | null, signalName: string | null) => {
      exited = signalName ? `stopped by ${signalName}` : `exited with code ${code}`;
      server.log.push(`[${exited}]`);
      if (server.child === child) {
        server.child = null;
        // A server that stops after starting is reported as stopped (or failed if it crashed).
        if (server.state === 'running') this.set(target.id, code === 0 || signalName ? 'stopped' : 'failed', code ? `The server ${exited}.` : null);
      }
    };
    child.on('exit', onExit);
    child.on('error', (error) => {
      server.log.push(`[${error.message}]`);
      if (!exited) onExit(1, null);
    });

    let cancelled = false;
    server.cancelStart = () => {
      cancelled = true;
    };
    this.set(target.id, 'starting');
    const baseUrl = target.baseUrl;
    const deadline = Date.now() + this.startTimeoutMs;
    const ready = (async () => {
      for (;;) {
        if (cancelled) throw new ProviderError(`${target.name}: the server was stopped while it was starting.`);
        if (exited) throw this.failure(target, `The start command ${exited} before the server answered.`);
        if (await this.probe(baseUrl, AbortSignal.timeout(PROBE_TIMEOUT_MS))) {
          if (exited) throw this.failure(target, `The start command ${exited} before the server answered.`);
          this.set(target.id, 'running');
          return;
        }
        if (Date.now() >= deadline) {
          this.kill(child);
          throw this.failure(target, `The server did not answer at ${baseUrl} within ${Math.round(this.startTimeoutMs / 1000)} seconds.`);
        }
        await sleep(this.pollIntervalMs);
      }
    })();
    server.ready = ready.finally(() => {
      if (server.ready === tracked) {
        server.ready = null;
        server.cancelStart = null;
      }
    });
    const tracked = server.ready;
    // Nobody may be waiting (e.g. started from Settings): don't report an unhandled rejection.
    tracked.catch(() => {});
    return tracked;
  }

  private failure(target: ServerTarget, reason: string): ProviderError {
    const server = this.server(target.id);
    server.child = null;
    this.set(target.id, 'failed', reason);
    const tail = server.log.slice(-5).join('\n');
    return new ProviderError(`${target.name}: ${reason}${tail ? `\nLast output:\n${tail}` : ''}`);
  }

  /** Stops a server AgentDesk started. Servers it didn't start are left alone. */
  stop(id: string): void {
    const server = this.servers.get(id);
    server?.cancelStart?.();
    if (!server?.child) return;
    const child = server.child;
    server.child = null;
    this.kill(child);
    this.set(id, 'stopped');
  }

  /** The app is quitting. */
  stopAll(): void {
    for (const [id, server] of this.servers) if (server.child) this.stop(id);
  }
}
