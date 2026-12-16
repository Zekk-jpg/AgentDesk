import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanOutput, clipMiddle, CommandService, type CommandRequest } from '../src/main/services/commandService';
import { RecordingEventSink } from '../src/main/services/events';

/** A command line running a short Node script; works in cmd.exe and /bin/sh. Avoid " $ % ` in `js`. */
const node = (js: string) => `"${process.execPath}" -e "${js}"`;

let tmp: string;
let events: RecordingEventSink;
let commands: CommandService;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdesk-cmd-'));
  events = new RecordingEventSink();
  commands = new CommandService(events, { flushIntervalMs: 5 });
});

afterEach(() => {
  commands.shutdown();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const request = (command: string, extra: Partial<CommandRequest> = {}): CommandRequest => ({
  runId: 'run-1',
  conversationId: 'conv-1',
  agentName: 'coder',
  command,
  cwd: '',
  unappliedFiles: [],
  timeoutSeconds: 30,
  ...extra
});

/** Asks, approves with `decision` once the request shows up, and returns the answer. */
async function approve(command: string, decision: 'run' | 'apply-and-run' | 'deny' = 'run', extra: Partial<CommandRequest> = {}) {
  const asked = commands.ask(request(command, extra), new AbortController().signal);
  const [live] = commands.live('conv-1');
  commands.decide(live!.id, decision);
  return asked;
}

describe('command service', () => {
  it('runs a command only after it is approved, and reports its output and exit code', async () => {
    const asked = commands.ask(request(node("console.log('hello'); console.error('oops'); process.exit(3)")), new AbortController().signal);
    const [live] = commands.live('conv-1');
    expect(live).toMatchObject({ state: 'awaiting-approval', agentName: 'coder', output: '' });
    expect(commands.live('another-conversation')).toEqual([]);

    commands.decide(live!.id, 'run');
    const { id, decision } = await asked;
    expect(decision).toBe('run');
    const result = await commands.execute(id, tmp, new AbortController().signal);
    expect(result).toMatchObject({ exitCode: 3, timedOut: false, stopped: false, startError: null });
    expect(result.output).toContain('hello');
    expect(result.output).toContain('oops');

    expect(commands.live('conv-1')).toEqual([]);
    const types = events.events.map((e) => (e.type === 'command.changed' ? e.command.state : e.type));
    expect(types[0]).toBe('awaiting-approval');
    expect(types).toContain('running');
    expect(types.at(-1)).toBe('command.ended');
  });

  it('runs in the folder it is given', async () => {
    fs.mkdirSync(path.join(tmp, 'sub'));
    const { id } = await approve(node('console.log(process.cwd())'));
    const result = await commands.execute(id, path.join(tmp, 'sub'), new AbortController().signal);
    expect(fs.realpathSync(result.output.trim())).toBe(fs.realpathSync(path.join(tmp, 'sub')));
  });

  it('accepts one decision only, and only for a waiting command', async () => {
    const asked = commands.ask(request('echo hi'), new AbortController().signal);
    const [live] = commands.live('conv-1');
    commands.decide(live!.id, 'deny', { remember: true });
    expect(await asked).toEqual({ id: live!.id, decision: 'deny', remember: false }); // a denial is never remembered
    expect(() => commands.decide(live!.id, 'run')).toThrow(/no longer waiting/);
    expect(() => commands.decide('unknown', 'run')).toThrow(/no longer waiting/);
    expect(commands.live('conv-1')).toEqual([]); // a denied command is gone
  });

  it('treats "apply and run" as "run" when there is nothing to apply', async () => {
    const first = await approve('echo hi', 'apply-and-run');
    expect(first.decision).toBe('run');
    // An approved command that won't run after all is forgotten.
    commands.discard(first.id);
    expect(commands.live('conv-1')).toEqual([]);
    expect((await approve('echo hi', 'apply-and-run', { unappliedFiles: ['a.txt'] })).decision).toBe('apply-and-run');
  });

  it('passes on "always allow", and runs commands allowed beforehand without asking', async () => {
    const asked = commands.ask(request('echo hi'), new AbortController().signal);
    commands.decide(commands.live('conv-1')[0]!.id, 'run', { remember: true });
    const answer = await asked;
    expect(answer).toMatchObject({ decision: 'run', remember: true });
    commands.discard(answer.id);

    const id = commands.admit(request(node("console.log('allowed')")));
    expect(() => commands.decide(id, 'run')).toThrow(/no longer waiting/);
    const result = await commands.execute(id, tmp, new AbortController().signal);
    expect(result.output).toBe('allowed');
    const states = events.events.flatMap((e) => (e.type === 'command.changed' && e.command.id === id ? [[e.command.state, e.command.allowedByRule]] : []));
    expect(states[0]).toEqual(['running', true]); // never shown as waiting
  });

  it('stops waiting for a decision when the reply is stopped', async () => {
    const controller = new AbortController();
    const asked = commands.ask(request('echo hi'), controller.signal);
    controller.abort(new Error('stopped'));
    await expect(asked).rejects.toThrow('stopped');
    expect(commands.live('conv-1')).toEqual([]);
    expect(events.events.at(-1)).toMatchObject({ type: 'command.ended' });
  });

  it('stops a command at its time limit', async () => {
    const { id } = await approve(node('setTimeout(() => {}, 60000)'), 'run', { timeoutSeconds: 1 });
    const started = Date.now();
    const result = await commands.execute(id, tmp, new AbortController().signal);
    expect(result.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(15_000);
  });

  it('stops a running command when the reply is stopped', async () => {
    const { id } = await approve(node("console.log('started'); setTimeout(() => {}, 60000)"));
    const controller = new AbortController();
    const running = commands.execute(id, tmp, controller.signal);
    await vi.waitFor(() => expect(commands.live('conv-1')[0]?.output).toContain('started'), { timeout: 10_000 });
    controller.abort();
    const result = await running;
    expect(result).toMatchObject({ stopped: true, timedOut: false });
    expect(result.output).toContain('started');
  });

  it('reports a command that cannot be started', async () => {
    const failing = new CommandService(events, {
      spawn: () => {
        throw new Error('spawn EACCES');
      }
    });
    const asked = failing.ask(request('anything'), new AbortController().signal);
    failing.decide(failing.live('conv-1')[0]!.id, 'run');
    const result = await failing.execute((await asked).id, tmp, new AbortController().signal);
    expect(result).toMatchObject({ exitCode: null, startError: 'spawn EACCES' });
    expect(failing.live('conv-1')).toEqual([]);
  });

  it('keeps the start and end of very long output', async () => {
    const { id } = await approve(node("console.log('FIRST'); for (let i = 0; i < 30000; i++) console.log('line ' + i); console.log('LAST')"));
    const result = await commands.execute(id, tmp, new AbortController().signal);
    expect(result.exitCode).toBe(0);
    expect(result.output.startsWith('FIRST')).toBe(true);
    expect(result.output.endsWith('LAST')).toBe(true);
    expect(result.output).toContain('characters left out');
    expect(result.output.length).toBeLessThan(210_000);
  });
});

describe('command output', () => {
  it('drops color codes and keeps the last state of progress lines', () => {
    expect(cleanOutput('\x1b[32m✓ passed\x1b[0m\r\n10%\r50%\r100%\nend')).toBe('✓ passed\n100%\nend');
    expect(cleanOutput('\x1b]0;title\x07text')).toBe('text');
  });

  it('cuts long text in the middle, keeping more of the end', () => {
    expect(clipMiddle('short', 100)).toBe('short');
    const clipped = clipMiddle('a'.repeat(50) + 'b'.repeat(50), 20);
    expect(clipped.startsWith('aaaa')).toBe(true);
    expect(clipped.endsWith('b'.repeat(16))).toBe(true);
    expect(clipped).toContain('80 characters left out');
  });
});
