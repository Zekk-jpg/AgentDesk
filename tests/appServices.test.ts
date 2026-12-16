import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../src/main/db/migrations';
import { openSqlite, type Db } from '../src/main/db/sqlite';
import { AppServices, DEFAULT_CONVERSATION_TITLE, UserError } from '../src/main/services/appServices';
import { RecordingEventSink } from '../src/main/services/events';

let db: Db;
let events: RecordingEventSink;
let services: AppServices;
let tmp: string;

beforeEach(() => {
  db = openSqlite(':memory:');
  migrate(db);
  events = new RecordingEventSink();
  services = new AppServices(db, events);
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdesk-ws-'));
});

afterEach(() => {
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function folder(name: string): string {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir);
  return dir;
}

describe('workspaces', () => {
  it('adds a folder with a default conversation, named after the folder', () => {
    const ws = services.addWorkspace(folder('my-app'));
    expect(ws).toMatchObject({ name: 'my-app', rootPath: path.join(tmp, 'my-app'), approvalMode: 'approval' });
    expect(services.conversations.listByWorkspace(ws.id).map((c) => c.title)).toEqual([DEFAULT_CONVERSATION_TITLE]);
    expect(events.events.filter((e) => e.type !== 'audit.added')).toEqual([{ type: 'workspace.changed', workspaceId: ws.id }]);
  });

  it('returns the existing workspace when the same folder is added again', () => {
    const dir = folder('repo');
    const first = services.addWorkspace(dir);
    const again = services.addWorkspace(path.join(dir, '.'));
    expect(again.id).toBe(first.id);
    expect(services.workspaces.list()).toHaveLength(1);
  });

  it('rejects missing folders and files', () => {
    expect(() => services.addWorkspace(path.join(tmp, 'nope'))).toThrow(UserError);
    const file = path.join(tmp, 'file.txt');
    fs.writeFileSync(file, 'x');
    expect(() => services.addWorkspace(file)).toThrow(/Not a folder/);
  });

  it('renames and switches approval mode, rejecting blank names', () => {
    const ws = services.addWorkspace(folder('a'));
    expect(services.updateWorkspace(ws.id, { name: '  Shop   API ', approvalMode: 'auto' })).toMatchObject({
      name: 'Shop API',
      approvalMode: 'auto'
    });
    expect(() => services.updateWorkspace(ws.id, { name: '   ' })).toThrow(/cannot be empty/);
  });

  it('removing a workspace deletes its conversations and messages but not the folder', () => {
    const dir = folder('keep-me');
    fs.writeFileSync(path.join(dir, 'index.ts'), 'export {}');
    const ws = services.addWorkspace(dir);
    const [conv] = services.conversations.listByWorkspace(ws.id);
    services.sendUserMessage(conv!.id, 'hello');

    services.removeWorkspace(ws.id);

    expect(services.workspaces.list()).toEqual([]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM messages').get()).toEqual({ n: 0 });
    expect(fs.readFileSync(path.join(dir, 'index.ts'), 'utf8')).toBe('export {}');
    expect(events.events.filter((e) => e.type !== 'audit.added').at(-1)).toEqual({ type: 'workspace.removed', workspaceId: ws.id });
  });
});

describe('conversations', () => {
  it('creates, renames and deletes conversations', () => {
    const ws = services.addWorkspace(folder('w'));
    const conv = services.createConversation(ws.id, ' Backend ');
    expect(conv.title).toBe('Backend');
    expect(services.renameConversation(conv.id, 'API').title).toBe('API');
    services.deleteConversation(conv.id);
    expect(services.conversations.listByWorkspace(ws.id).map((c) => c.title)).toEqual([DEFAULT_CONVERSATION_TITLE]);
  });

  it('refuses a conversation in an unknown workspace', () => {
    expect(() => services.createConversation('missing', 'x')).toThrow(/Workspace not found/);
  });
});

describe('messages', () => {
  it('stores trimmed user messages, emits an event and rejects empty ones', () => {
    const ws = services.addWorkspace(folder('m'));
    const [conv] = services.conversations.listByWorkspace(ws.id);
    const msg = services.sendUserMessage(conv!.id, '  hi there \n');
    expect(msg).toMatchObject({ content: 'hi there', authorKind: 'user', authorId: null, status: 'complete' });
    expect(events.events.at(-1)).toEqual({ type: 'message.created', message: msg });
    expect(() => services.sendUserMessage(conv!.id, '   ')).toThrow(/empty/);
    expect(() => services.sendUserMessage('missing', 'x')).toThrow(/Conversation not found/);
  });

  it('pages back through history in chronological order', () => {
    const ws = services.addWorkspace(folder('p'));
    const [conv] = services.conversations.listByWorkspace(ws.id);
    for (let i = 1; i <= 5; i++) services.sendUserMessage(conv!.id, `m${i}`);

    const latest = services.listMessages(conv!.id, { limit: 2 });
    expect(latest.messages.map((m) => m.content)).toEqual(['m4', 'm5']);
    expect(latest.hasMore).toBe(true);

    const older = services.listMessages(conv!.id, { limit: 2, beforeId: latest.messages[0]!.id });
    expect(older.messages.map((m) => m.content)).toEqual(['m2', 'm3']);

    const oldest = services.listMessages(conv!.id, { limit: 2, beforeId: older.messages[0]!.id });
    expect(oldest).toMatchObject({ hasMore: false });
    expect(oldest.messages.map((m) => m.content)).toEqual(['m1']);
  });
});
