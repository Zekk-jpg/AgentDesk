import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseTextualToolCall, prepareCall, toolSpecs, toolsFor, type ToolOutcome } from '../src/main/agent/tools';
import { migrate } from '../src/main/db/migrations';
import { openSqlite, type Db } from '../src/main/db/sqlite';
import { AppServices } from '../src/main/services/appServices';
import { ChangeSetService } from '../src/main/services/changeSetService';
import { RecordingEventSink } from '../src/main/services/events';
import { FileView } from '../src/main/workspace/fileView';
import { PathError, Sandbox } from '../src/main/workspace/sandbox';

let root: string;
let outside: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdesk-ws-'));
  outside = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdesk-outside-'));
  write('README.md', '# Demo\n');
  write('src/app.ts', 'export const answer = 41;\nexport const name = "demo";\n');
  write('src/util.ts', 'export function add(a, b) {\n  return a + b;\n}\n');
  write('node_modules/lib/index.js', 'module.exports = "TODO hidden";\n');
  write('.git/HEAD', 'ref: refs/heads/main\n');
  fs.writeFileSync(path.join(root, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 1]));
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'top secret');
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

function write(rel: string, content: string) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}
const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');
const exists = (rel: string) => fs.existsSync(path.join(root, rel));

/** Runs a (synchronous) file tool against a view, as the agent loop does. */
function call(view: FileView, name: string, input: unknown): ToolOutcome {
  const outcome = prepareCall(toolsFor('write'), { view }, name, input).run();
  if (outcome instanceof Promise) throw new Error(`${name} is not synchronous`);
  return outcome;
}

describe('sandbox', () => {
  it('keeps paths inside the project', () => {
    const sandbox = new Sandbox(root);
    expect(sandbox.normalize('./src\\app.ts')).toBe('src/app.ts');
    expect(sandbox.normalize('src/../README.md')).toBe('README.md');
    expect(sandbox.normalize('.')).toBe('');
    expect(() => sandbox.normalize('../x')).toThrow(PathError);
    expect(() => sandbox.normalize('src/../../x')).toThrow(/outside the project/);
    expect(() => sandbox.normalize('/etc/passwd')).toThrow(/relative/);
    expect(() => sandbox.normalize('C:/Windows/win.ini')).toThrow(/relative/);
    expect(() => sandbox.normalize('C:\\Windows')).toThrow(/relative/);
    expect(() => sandbox.assertWritable('.git/config')).toThrow(/\.git/);
    expect(() => sandbox.assertWritable('sub/.GIT/x')).toThrow(/\.git/);
  });

  it('does not follow links that lead out of the project', () => {
    try {
      fs.symlinkSync(outside, path.join(root, 'escape'), 'junction');
    } catch {
      return; // no permission to create links on this machine
    }
    const view = new FileView(new Sandbox(root));
    expect(() => view.read('escape/secret.txt')).toThrow(/outside the project/);
    expect(() => view.write('escape/new.txt', 'x')).toThrow(/outside the project/);
  });
});

describe('tools', () => {
  it('offers tools by access level, with JSON schemas', () => {
    expect(toolsFor('none')).toEqual([]);
    expect(toolsFor('read').map((t) => t.name)).toEqual(['list_files', 'read_file', 'search_files', 'list_tasks', 'create_task', 'update_task', 'read_department', 'save_rule']);
    const specs = toolSpecs(toolsFor('write'));
    expect(specs.map((s) => s.name)).toEqual([
      'list_files', 'read_file', 'search_files', 'write_file', 'edit_file', 'delete_file', 'list_tasks', 'create_task', 'update_task', 'read_department', 'save_rule'
    ]);
    const edit = specs.find((s) => s.name === 'edit_file')!;
    expect(edit.inputSchema).toMatchObject({ type: 'object', required: ['path', 'old_text', 'new_text'] });
    expect(edit.inputSchema).not.toHaveProperty('$schema');
  });

  it('lists, reads and searches without walking into dependencies', () => {
    const view = new FileView(new Sandbox(root));
    const list = call(view, 'list_files', { path: '.', recursive: true });
    expect(list.content.split('\n')).toEqual(['.git/', 'README.md', 'logo.png', 'node_modules/', 'src/', 'src/app.ts', 'src/util.ts']);
    expect(call(view, 'list_files', {}).content.split('\n')).toEqual(['.git/', 'README.md', 'logo.png', 'node_modules/', 'src/']);

    expect(call(view, 'read_file', { path: 'src/util.ts', start_line: 2, line_count: 1 }).content).toBe(
      '  return a + b;\n\n(showing lines 2-2 of 4; read more with start_line=3)'
    );
    expect(call(view, 'read_file', { path: 'logo.png' })).toMatchObject({ ok: false, content: expect.stringContaining('binary') });
    expect(call(view, 'read_file', { path: 'src' })).toMatchObject({ ok: false, content: expect.stringContaining('folder') });
    expect(call(view, 'read_file', { path: 'nope.ts' })).toMatchObject({ ok: false, content: '"nope.ts" does not exist.' });

    expect(call(view, 'search_files', { query: 'EXPORT const' }).content).toBe(
      'src/app.ts:1: export const answer = 41;\nsrc/app.ts:2: export const name = "demo";'
    );
    expect(call(view, 'search_files', { query: 'todo' }).content).toBe('No matches.');
    expect(call(view, 'search_files', { query: 'a \\+ b', regex: true }).content).toBe('src/util.ts:2: return a + b;');
    expect(call(view, 'search_files', { query: '(', regex: true }).ok).toBe(false);
  });

  it('changes files only in the view until they are applied', () => {
    const view = new FileView(new Sandbox(root));
    expect(call(view, 'edit_file', { path: 'src/app.ts', old_text: '41', new_text: '42' })).toMatchObject({ ok: true });
    expect(call(view, 'write_file', { path: 'docs/notes.md', content: 'hello' })).toMatchObject({ ok: true, summary: 'created, 1 lines' });
    expect(call(view, 'delete_file', { path: 'README.md' })).toMatchObject({ ok: true });

    // The agent sees its changes...
    expect(call(view, 'read_file', { path: 'src/app.ts' }).content).toContain('answer = 42');
    expect(call(view, 'list_files', { path: '.', recursive: true }).content.split('\n')).toEqual([
      '.git/', 'docs/', 'docs/notes.md', 'logo.png', 'node_modules/', 'src/', 'src/app.ts', 'src/util.ts'
    ]);
    expect(call(view, 'search_files', { query: 'hello' }).content).toBe('docs/notes.md:1: hello');
    // ...the disk does not.
    expect(read('src/app.ts')).toContain('answer = 41');
    expect(exists('docs/notes.md')).toBe(false);
    expect(exists('README.md')).toBe(true);

    expect(view.changes().map((c) => [c.path, c.before === null, c.after === null])).toEqual([
      ['README.md', false, true],
      ['docs/notes.md', true, false],
      ['src/app.ts', false, false]
    ]);
  });

  it('explains edits that cannot be made', () => {
    const view = new FileView(new Sandbox(root));
    write('dup.txt', 'x\nx\n');
    expect(call(view, 'edit_file', { path: 'dup.txt', old_text: 'x', new_text: 'y' })).toMatchObject({ ok: false, content: expect.stringContaining('occurs 2 times') });
    expect(call(view, 'edit_file', { path: 'dup.txt', old_text: 'x', new_text: 'y', replace_all: true })).toMatchObject({ ok: true });
    expect(view.read('dup.txt')).toBe('y\ny\n');
    expect(call(view, 'edit_file', { path: 'dup.txt', old_text: 'zzz', new_text: 'y' }).content).toMatch(/not found/);
    expect(call(view, 'write_file', { path: '.git/config', content: 'x' })).toMatchObject({ ok: false, content: expect.stringContaining('.git') });
    expect(call(view, 'write_file', { path: 'README.md/inner.txt', content: 'x' }).content).toMatch(/is a file/);
    expect(call(view, 'delete_file', { path: 'src' }).content).toMatch(/folder/);
    // Invalid input and unknown tools become results the model can act on.
    expect(call(view, 'write_file', { path: 'a.txt' })).toMatchObject({ ok: false, content: expect.stringContaining('content') });
    expect(call(view, 'make_coffee', {}).content).toMatch(/Unknown tool "make_coffee"/);
  });

  it('keeps Windows line endings working for edits', () => {
    write('crlf.txt', 'one\r\ntwo\r\nthree\r\n');
    const view = new FileView(new Sandbox(root));
    expect(call(view, 'edit_file', { path: 'crlf.txt', old_text: 'one\ntwo', new_text: 'uno\ndos' }).ok).toBe(true);
    expect(view.read('crlf.txt')).toBe('uno\r\ndos\r\nthree\r\n');
  });

  it('leaves out files changed back to their original text', () => {
    const view = new FileView(new Sandbox(root));
    call(view, 'edit_file', { path: 'README.md', old_text: 'Demo', new_text: 'Other' });
    call(view, 'edit_file', { path: 'README.md', old_text: 'Other', new_text: 'Demo' });
    call(view, 'write_file', { path: 'tmp.txt', content: 'x' });
    call(view, 'delete_file', { path: 'tmp.txt' });
    expect(view.changes()).toEqual([]);
  });

  it('reads tool calls that small models write as text', () => {
    const names = ['read_file', 'list_files'];
    expect(parseTextualToolCall('{"name": "read_file", "arguments": {"path": "a.ts"}}', names)).toEqual({ name: 'read_file', input: { path: 'a.ts' } });
    expect(parseTextualToolCall('```json\n{"name":"list_files","parameters":{}}\n```', names)).toEqual({ name: 'list_files', input: {} });
    expect(parseTextualToolCall('<tool_call>{"function":{"name":"read_file","arguments":"{\\"path\\":\\"b\\"}"}}</tool_call>', names)).toEqual({
      name: 'read_file',
      input: { path: 'b' }
    });
    expect(parseTextualToolCall('Here is {"name": "read_file"}', names)).toBeNull();
    expect(parseTextualToolCall('{"name": "rm_rf", "arguments": {}}', names)).toBeNull();
  });
});

describe('change sets', () => {
  let db: Db;
  let events: RecordingEventSink;
  let service: ChangeSetService;
  let workspaceId: string;
  let conversationId: string;

  beforeEach(() => {
    db = openSqlite(':memory:');
    migrate(db);
    events = new RecordingEventSink();
    service = new ChangeSetService(db, events);
    const app = new AppServices(db, events);
    const workspace = app.addWorkspace(root);
    workspaceId = workspace.id;
    conversationId = app.conversations.listByWorkspace(workspace.id)[0]!.id;
  });

  afterEach(() => db.close());

  /** What one agent run would store: edits made through a view seeded with pending changes. */
  function run(edit: (view: FileView) => void): string | null {
    const view = new FileView(new Sandbox(root), service.pendingFiles(conversationId));
    edit(view);
    return service.saveRunChanges({ workspaceId, conversationId, agentId: 'a', agentName: 'coder', files: view.changes() });
  }

  it('collects a conversation\'s runs in one pending set, then applies and reverts it', () => {
    const first = run((v) => call(v, 'edit_file', { path: 'src/app.ts', old_text: '41', new_text: '42' }));
    const second = run((v) => {
      // The second run sees the first run's change.
      expect(v.read('src/app.ts')).toContain('42');
      call(v, 'write_file', { path: 'src/new.ts', content: 'export {};\n' });
      call(v, 'delete_file', { path: 'README.md' });
    });
    expect(second).toBe(first);
    const set = service.get(first!);
    expect(set).toMatchObject({ status: 'pending', agentName: 'coder', conversationId });
    expect(set.files.map((f) => [f.path, f.kind])).toEqual([
      ['README.md', 'delete'],
      ['src/app.ts', 'modify'],
      ['src/new.ts', 'create']
    ]);
    expect(set.files[1]).toMatchObject({ before: expect.stringContaining('41'), after: expect.stringContaining('42') });
    expect(service.list(workspaceId).map((s) => s.id)).toEqual([first]);
    expect(events.events).toContainEqual({ type: 'change_set.changed', workspaceId, changeSetId: first });

    expect(service.apply(first!)).toEqual({ ok: true });
    expect(read('src/app.ts')).toContain('answer = 42');
    expect(read('src/new.ts')).toBe('export {};\n');
    expect(exists('README.md')).toBe(false);
    expect(service.get(first!).status).toBe('applied');
    expect(() => service.apply(first!)).toThrow(/Only pending/);

    // A new run now starts a new set.
    const third = run((v) => call(v, 'write_file', { path: 'later.txt', content: 'x' }));
    expect(third).not.toBe(first);

    expect(service.revert(first!)).toEqual({ ok: true });
    expect(read('src/app.ts')).toContain('answer = 41');
    expect(exists('src/new.ts')).toBe(false);
    expect(read('README.md')).toBe('# Demo\n');
    expect(service.get(first!).status).toBe('reverted');
  });

  it('refuses to apply over files that changed on disk, unless forced', () => {
    const id = run((v) => {
      call(v, 'edit_file', { path: 'src/app.ts', old_text: '41', new_text: '42' });
      call(v, 'write_file', { path: 'fresh.txt', content: 'agent' });
      call(v, 'edit_file', { path: 'src/util.ts', old_text: 'a + b', new_text: 'b + a' });
    })!;
    write('src/app.ts', 'someone else edited this\n');
    write('fresh.txt', 'created by hand');
    fs.rmSync(path.join(root, 'src/util.ts'));

    const result = service.apply(id);
    expect(result).toEqual({
      ok: false,
      conflicts: [
        { path: 'fresh.txt', reason: 'a file now exists there' },
        { path: 'src/app.ts', reason: 'the file changed after the agent read it' },
        { path: 'src/util.ts', reason: 'the file was deleted' }
      ]
    });
    // Nothing was written.
    expect(read('fresh.txt')).toBe('created by hand');
    expect(service.get(id).status).toBe('pending');

    expect(service.apply(id, { force: true })).toEqual({ ok: true });
    expect(read('src/app.ts')).toContain('answer = 42');
    expect(read('fresh.txt')).toBe('agent');
  });

  it('refuses to revert over later edits, unless forced', () => {
    const id = run((v) => call(v, 'edit_file', { path: 'src/app.ts', old_text: '41', new_text: '42' }))!;
    service.apply(id);
    write('src/app.ts', 'edited after applying\n');
    expect(service.revert(id)).toEqual({ ok: false, conflicts: [{ path: 'src/app.ts', reason: 'the file changed after it was applied' }] });
    expect(service.revert(id, { force: true })).toEqual({ ok: true });
    expect(read('src/app.ts')).toContain('answer = 41');
  });

  it('rejects a set without touching the disk', () => {
    const id = run((v) => call(v, 'write_file', { path: 'x.txt', content: 'x' }))!;
    service.reject(id);
    expect(service.get(id).status).toBe('rejected');
    expect(exists('x.txt')).toBe(false);
    expect(service.pendingFiles(conversationId)).toEqual([]);
  });

  it('drops the pending set when a later run undoes every change', () => {
    const id = run((v) => call(v, 'write_file', { path: 'x.txt', content: 'x' }));
    expect(run((v) => call(v, 'delete_file', { path: 'x.txt' }))).toBeNull();
    expect(() => service.get(id!)).toThrow(/not found/);
  });

  it('puts back what it wrote when applying fails halfway', () => {
    const id = run((v) => {
      call(v, 'write_file', { path: 'a.txt', content: 'new a' });
      call(v, 'write_file', { path: 'b/c.txt', content: 'new c' });
    })!;
    // A file where the folder "b" should be makes the second write fail.
    write('b', 'blocker');
    expect(() => service.apply(id, { force: true })).toThrow(/Could not write the files/);
    expect(exists('a.txt')).toBe(false);
    expect(service.get(id).status).toBe('pending');
  });
});
