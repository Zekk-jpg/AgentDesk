import type { ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import type { CommandDecision, LiveCommand } from '../../shared/domain';
import { newId, nowIso } from '../db/util';
import { UserError } from './errors';
import type { EventSink } from './events';
import { killTree, shellSpawn } from './processes';

export interface CommandServiceOptions {
  /** Starts a command line in a folder; for tests. */
  spawn?(command: string, cwd: string): ChildProcess;
  /** Stops a command and what it started; for tests. */
  kill?(child: ChildProcess): void;
  /** How often new output is pushed to the UI. */
  flushIntervalMs?: number;
}

export interface CommandRequest {
  runId: string;
  conversationId: string;
  agentName: string;
  command: string;
  cwd: string;
  unappliedFiles: string[];
  timeoutSeconds: number;
}

export interface CommandAnswer {
  id: string;
  decision: CommandDecision;
  /** The user also allowed this command from now on (only with `run` / `apply-and-run`). */
  remember: boolean;
}

export interface CommandResult {
  /** Null when the command was stopped or could not start. */
  exitCode: number | null;
  timedOut: boolean;
  /** Stopped because the agent's reply was stopped. */
  stopped: boolean;
  /** Why it could not start, if it didn't. */
  startError: string | null;
  /** What it printed (stdout and stderr together), cleaned of terminal codes; long output is cut in the middle. */
  output: string;
  durationMs: number;
}

interface Entry {
  info: LiveCommand;
  /** Set while the user can still decide. */
  resolve: ((decision: CommandDecision, remember: boolean) => void) | null;
  child: ChildProcess | null;
}

/** Kept of a command's output; the middle of longer output is left out. */
export const MAX_KEPT_OUTPUT = 200_000;
/** Output shown live in the UI. */
const LIVE_TAIL = 6_000;
/** How long to wait for output after the shell exits (programs it started may hold its pipes open). */
const PIPE_GRACE_MS = 500;

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

/** Terminal output as plain text: no color codes, and progress lines (\r) reduced to their last state. */
export function cleanOutput(text: string): string {
  return text
    .replace(ANSI, '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => {
      const parts = line.split('\r');
      return parts.findLast((p) => p.length > 0) ?? '';
    })
    .join('\n');
}

/** `text` cut to about `max` characters: the start and (mostly) the end, with a note in between. */
export function clipMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.2);
  const tail = max - head;
  const left = text.length - head - tail;
  return `${text.slice(0, head)}\n… (${left.toLocaleString('en-US')} characters left out) …\n${text.slice(-tail)}`;
}

/** Collects a stream's text: all of it up to a limit, then the start and a rolling end. */
class OutputBuffer {
  private head = '';
  private tail = '';
  private dropped = 0;
  private readonly headMax = Math.floor(MAX_KEPT_OUTPUT * 0.2);
  private readonly tailMax = MAX_KEPT_OUTPUT - this.headMax;

  add(text: string): void {
    if (this.head.length < this.headMax) {
      const room = this.headMax - this.head.length;
      this.head += text.slice(0, room);
      text = text.slice(room);
    }
    this.tail += text;
    if (this.tail.length > this.tailMax * 2) this.trim();
  }

  private trim(): void {
    const extra = this.tail.length - this.tailMax;
    if (extra > 0) {
      this.dropped += extra;
      this.tail = this.tail.slice(extra);
    }
  }

  recent(max: number): string {
    const all = this.dropped === 0 ? this.head + this.tail : this.tail;
    return all.slice(-max);
  }

  text(): string {
    this.trim();
    if (this.dropped === 0) return this.head + this.tail;
    return `${this.head}\n… (${this.dropped.toLocaleString('en-US')} characters left out) …\n${this.tail}`;
  }
}

/** The environment commands run in: the user's, without what AgentDesk's own launch added. */
function commandEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(npm_|AGENTDESK_)/i.test(key) || key === 'ELECTRON_RENDERER_URL') continue;
    env[key] = value;
  }
  // Plain output is easier to read in the app and for the model.
  env.NO_COLOR = '1';
  env.FORCE_COLOR = '0';
  return env;
}

/**
 * Shell commands agents ask to run. A command waits until the user decides (run it, apply the
 * conversation's file changes and run it, or deny it); nothing runs without that. A running
 * command is stopped when it takes too long or when its reply is stopped. Electron-free.
 */
export class CommandService {
  private readonly entries = new Map<string, Entry>();
  private readonly spawnCommand: NonNullable<CommandServiceOptions['spawn']>;
  private readonly kill: NonNullable<CommandServiceOptions['kill']>;
  private readonly flushIntervalMs: number;

  constructor(
    private readonly events: EventSink,
    options: CommandServiceOptions = {}
  ) {
    this.spawnCommand = options.spawn ?? ((command, cwd) => shellSpawn(command, { cwd, env: commandEnv() }));
    this.kill = options.kill ?? killTree;
    this.flushIntervalMs = options.flushIntervalMs ?? 250;
  }

  /** Commands in a conversation that wait for approval or are running. */
  live(conversationId: string): LiveCommand[] {
    return [...this.entries.values()].filter((e) => e.info.conversationId === conversationId).map((e) => ({ ...e.info }));
  }

  /**
   * Asks the user about a command and waits for the answer. Rejects if `signal` aborts first
   * (the reply was stopped). After `run` or `apply-and-run`, call `execute` or `discard`.
   */
  ask(request: CommandRequest, signal: AbortSignal): Promise<CommandAnswer> {
    signal.throwIfAborted();
    const id = newId();
    const entry: Entry = {
      info: { id, ...request, state: 'awaiting-approval', output: '', startedAt: null, allowedByRule: false },
      resolve: null,
      child: null
    };
    this.entries.set(id, entry);
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        entry.resolve = null;
        this.end(id);
        reject(signal.reason);
      };
      entry.resolve = (decision, remember) => {
        entry.resolve = null;
        signal.removeEventListener('abort', onAbort);
        if (decision === 'deny') this.end(id);
        resolve({ id, decision, remember: remember && decision !== 'deny' });
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.changed(entry);
    });
  }

  /** The user's answer. Only a command that is still waiting can be decided, and only once. */
  decide(id: string, decision: CommandDecision, options: { remember?: boolean } = {}): void {
    const entry = this.entries.get(id);
    if (!entry?.resolve) throw new UserError('This command is no longer waiting for approval.');
    entry.resolve(decision === 'apply-and-run' && entry.info.unappliedFiles.length === 0 ? 'run' : decision, options.remember ?? false);
  }

  /** Takes a command the user allowed beforehand (a rule): it is approved without asking. Call `execute` or `discard` next. */
  admit(request: CommandRequest): string {
    const id = newId();
    this.entries.set(id, {
      info: { id, ...request, state: 'awaiting-approval', output: '', startedAt: null, allowedByRule: true },
      resolve: null,
      child: null
    });
    return id;
  }

  /** Forgets an approved command that won't run after all. */
  discard(id: string): void {
    if (this.entries.has(id)) this.end(id);
  }

  /** Runs an approved command in `cwd` (an absolute path) and waits until it ends. Never throws. */
  execute(id: string, cwd: string, signal: AbortSignal): Promise<CommandResult> {
    const entry = this.entries.get(id);
    if (!entry || entry.resolve) throw new Error('Only an approved command can run.');
    const { command, timeoutSeconds } = entry.info;
    const started = performance.now();
    const output = new OutputBuffer();
    entry.info.state = 'running';
    entry.info.startedAt = nowIso();
    this.changed(entry);

    return new Promise<CommandResult>((resolve) => {
      let timedOut = false;
      let stopped = false;
      let startError: string | null = null;
      let exitCode: number | null = null;
      let flushTimer: ReturnType<typeof setTimeout> | undefined;
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      let finished = false;

      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timeout);
        clearTimeout(flushTimer);
        clearTimeout(graceTimer);
        signal.removeEventListener('abort', onAbort);
        for (const decoder of decoders) output.add(decoder.end());
        child?.stdout?.destroy();
        child?.stderr?.destroy();
        this.end(id);
        resolve({
          exitCode,
          timedOut,
          stopped,
          startError,
          output: cleanOutput(output.text()).trim(),
          durationMs: Math.round(performance.now() - started)
        });
      };
      const flush = () => {
        flushTimer = undefined;
        if (finished) return;
        entry.info.output = cleanOutput(output.recent(LIVE_TAIL));
        this.changed(entry);
      };
      const stop = () => {
        if (child) this.kill(child);
      };
      const onAbort = () => {
        stopped = true;
        stop();
      };

      const timeout = setTimeout(() => {
        timedOut = true;
        stop();
      }, timeoutSeconds * 1000);
      signal.addEventListener('abort', onAbort, { once: true });

      let child: ChildProcess | null = null;
      const decoders = [new StringDecoder('utf8'), new StringDecoder('utf8')];
      try {
        child = this.spawnCommand(command, cwd);
      } catch (error) {
        startError = error instanceof Error ? error.message : String(error);
        finish();
        return;
      }
      entry.child = child;
      if (signal.aborted) onAbort();

      const onData = (decoder: StringDecoder) => (chunk: Buffer | string) => {
        output.add(typeof chunk === 'string' ? chunk : decoder.write(chunk));
        flushTimer ??= setTimeout(flush, this.flushIntervalMs);
      };
      child.stdout?.on('data', onData(decoders[0]!));
      child.stderr?.on('data', onData(decoders[1]!));
      child.on('error', (error) => {
        startError ??= error.message;
        finish();
      });
      child.on('close', (code) => {
        exitCode = code;
        finish();
      });
      // A program the command started in the background can keep the pipes (and 'close') open.
      child.on('exit', (code) => {
        exitCode = code;
        graceTimer = setTimeout(finish, PIPE_GRACE_MS);
      });
    });
  }

  /** The app is quitting: stop every running command. */
  shutdown(): void {
    for (const entry of this.entries.values()) if (entry.child) this.kill(entry.child);
  }

  private changed(entry: Entry): void {
    this.events.emit({ type: 'command.changed', command: { ...entry.info } });
  }

  private end(id: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.entries.delete(id);
    this.events.emit({ type: 'command.ended', conversationId: entry.info.conversationId, commandId: id });
  }
}
