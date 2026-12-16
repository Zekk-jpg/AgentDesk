import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { beforeEach, describe, expect, it } from 'vitest';
import { RecordingEventSink } from '../src/main/services/events';
import { LocalServerManager, type ServerTarget } from '../src/main/services/localServers';

/** A stand-in for the spawned shell. */
class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid = 4242;
  exitCode: number | null = null;
  signalCode: string | null = null;
  exit(code: number) {
    this.exitCode = code;
    this.emit('exit', code, null);
  }
}

const target: ServerTarget = { id: 'p1', name: 'Local', baseUrl: 'http://localhost:11434/v1', startCommand: 'ollama serve' };

let events: RecordingEventSink;
let up: boolean;
let spawned: { command: string; child: FakeChild }[];
let killed: FakeChild[];
let manager: LocalServerManager;

let started: string[];

function make(options: { startTimeoutMs?: number } = {}) {
  manager = new LocalServerManager(events, {
    onStart: (t) => started.push(t.startCommand!),
    pollIntervalMs: 5,
    startTimeoutMs: options.startTimeoutMs ?? 2_000,
    probe: async () => up,
    spawn: (command) => {
      const child = new FakeChild();
      spawned.push({ command, child });
      return child as unknown as ChildProcess;
    },
    kill: (child) => {
      killed.push(child as unknown as FakeChild);
      (child as unknown as FakeChild).exit(1);
    }
  });
}

const states = () =>
  events.events.flatMap((e) => (e.type === 'local_server.changed' ? [e.status.state] : []));

beforeEach(() => {
  events = new RecordingEventSink();
  up = false;
  spawned = [];
  killed = [];
  started = [];
  make();
});

describe('LocalServerManager', () => {
  it('uses a server that already answers without starting anything', async () => {
    up = true;
    await manager.ensureRunning(target);
    expect(spawned).toEqual([]);
    expect(started).toEqual([]);
    expect(await manager.status(target)).toEqual({ providerId: 'p1', state: 'running', ownedByApp: false, error: null });
  });

  it('runs the start command and waits until the server answers', async () => {
    const waiting = manager.ensureRunning(target);
    const second = manager.ensureRunning(target); // a second agent waits for the same start
    await new Promise((r) => setTimeout(r, 20));
    expect(spawned.map((s) => s.command)).toEqual(['ollama serve']);
    expect(started).toEqual(['ollama serve']); // reported once, for the activity log
    spawned[0]!.child.stdout.write('listening on 11434\n');
    up = true;
    await Promise.all([waiting, second]);
    expect(states()).toEqual(['starting', 'running']);
    expect(await manager.status(target)).toMatchObject({ state: 'running', ownedByApp: true });
    expect(manager.log('p1')).toBe('$ ollama serve\nlistening on 11434');

    manager.stopAll();
    expect(killed).toHaveLength(1);
    expect(await manager.status({ ...target, baseUrl: null })).toMatchObject({ state: 'stopped', ownedByApp: false });
  });

  it('reports a start command that exits, with its last output', async () => {
    const waiting = manager.ensureRunning(target);
    await new Promise((r) => setTimeout(r, 10));
    spawned[0]!.child.stderr.write('Error: model not found\n');
    spawned[0]!.child.exit(1);
    await expect(waiting).rejects.toThrow('Local: The start command exited with code 1 before the server answered.\nLast output:\n$ ollama serve\nError: model not found');
    expect(await manager.status({ ...target, baseUrl: null })).toMatchObject({ state: 'failed', error: expect.stringContaining('exited with code 1') });
  });

  it('gives up and stops the command when the server never answers', async () => {
    make({ startTimeoutMs: 30 });
    await expect(manager.ensureRunning(target)).rejects.toThrow('did not answer at http://localhost:11434/v1 within 0 seconds');
    expect(killed).toHaveLength(1);
  });

  it('stops waiting when the run is stopped, but keeps starting the server', async () => {
    const controller = new AbortController();
    const waiting = manager.ensureRunning(target, controller.signal);
    await new Promise((r) => setTimeout(r, 10));
    controller.abort();
    await expect(waiting).rejects.toBeTruthy();
    up = true;
    await manager.ensureRunning(target);
    expect(spawned).toHaveLength(1);
  });

  it('can be stopped while it is starting', async () => {
    const waiting = manager.ensureRunning(target);
    await new Promise((r) => setTimeout(r, 10));
    manager.stop('p1');
    await expect(waiting).rejects.toThrow('Local: the server was stopped while it was starting.');
    expect(killed).toHaveLength(1);
    expect(states().at(-1)).toBe('stopped');
  });

  it('does nothing for providers without a start command', async () => {
    await manager.ensureRunning({ ...target, startCommand: null });
    expect(spawned).toEqual([]);
  });
});
