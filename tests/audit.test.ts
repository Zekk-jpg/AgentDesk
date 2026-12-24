import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AuditEvent } from '../src/shared/domain';
import { migrate } from '../src/main/db/migrations';
import { openSqlite, type Db } from '../src/main/db/sqlite';
import { AgentService, describeAccess } from '../src/main/services/agentService';
import { AppServices } from '../src/main/services/appServices';
import { AuditLog } from '../src/main/services/auditLog';
import { ChangeSetService } from '../src/main/services/changeSetService';
import { RecordingEventSink } from '../src/main/services/events';
import { ProviderService, type SecretAccess } from '../src/main/services/providerService';
import { FileView } from '../src/main/workspace/fileView';
import { Sandbox } from '../src/main/workspace/sandbox';

class MemorySecrets implements SecretAccess {
  readonly values = new Map<string, string>();
  async get(id: string) {
    return this.values.get(id) ?? null;
  }
  async set(id: string, value: string) {
    this.values.set(id, value);
  }
  async has(id: string) {
    return this.values.has(id);
  }
  async delete(id: string) {
    this.values.delete(id);
  }
}

let db: Db;
let root: string;
let events: RecordingEventSink;
let audit: AuditLog;
let app: AppServices;
let changeSets: ChangeSetService;
let agents: AgentService;
let providers: ProviderService;

beforeEach(() => {
  db = openSqlite(':memory:');
  migrate(db);
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdesk-audit-'));
  fs.writeFileSync(path.join(root, 'a.txt'), 'one\n');
  events = new RecordingEventSink();
  audit = new AuditLog(db, events);
  app = new AppServices(db, events);
  changeSets = new ChangeSetService(db, events);
  agents = new AgentService(db, events);
  providers = new ProviderService(db, new MemorySecrets(), events, () => {
    throw new Error('not used');
  });
});

afterEach(() => {
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

/** Entries, oldest first, as [action, actor, summary]. */
const entries = (query: Parameters<AuditLog['list']>[0] = {}) =>
  audit
    .list(query)
    .events.reverse()
    .map((e) => [e.action, e.actor, e.summary]);

const last = (): AuditEvent => audit.list({ limit: 1 }).events[0]!;

function pendingSet(workspaceId: string, edit: (view: FileView) => void): string {
  const conversationId = app.conversations.listByWorkspace(workspaceId)[0]!.id;
  const view = new FileView(new Sandbox(root), changeSets.pendingFiles(conversationId));
  edit(view);
  return changeSets.saveRunChanges({ workspaceId, conversationId, agentId: 'a', agentName: 'coder', files: view.changes() })!;
}

describe('activity log', () => {
  it('cannot be changed or emptied, even directly in the database', () => {
    audit.record({ category: 'agents', action: 'test', actor: 'user', summary: 'Something happened' });
    expect(() => db.exec("UPDATE audit_events SET summary = 'nothing'")).toThrow(/cannot be changed/);
    expect(() => db.exec('DELETE FROM audit_events')).toThrow(/cannot be changed/);
    expect(entries()).toEqual([['test', 'user', 'Something happened']]);
  });

  it('records what happens to a workspace and keeps it after the workspace is removed', () => {
    const workspace = app.addWorkspace(root, 'Demo');
    app.addWorkspace(root); // already added: no new entry
    app.updateWorkspace(workspace.id, { approvalMode: 'auto' });
    app.updateWorkspace(workspace.id, { approvalMode: 'auto' }); // unchanged: no entry
    app.updateWorkspace(workspace.id, { name: 'Renamed' });
    app.removeWorkspace(workspace.id);

    expect(entries({ workspaceId: workspace.id })).toEqual([
      ['workspace.added', 'user', 'Added the workspace Demo'],
      ['workspace.approval_mode', 'user', 'Set agent changes to be applied automatically'],
      ['workspace.renamed', 'user', 'Renamed the workspace Demo to Renamed'],
      ['workspace.removed', 'user', 'Removed the workspace Renamed (its files were not touched)']
    ]);
    expect(audit.list({ workspaceId: workspace.id }).events.every((e) => e.workspaceName !== null)).toBe(true);
    expect(last()).toMatchObject({ workspaceName: 'Renamed', detail: path.resolve(root) });
    expect(events.events).toContainEqual({ type: 'audit.added', event: last() });
  });

  it('records applied, rejected and reverted changes with their files', () => {
    const workspace = app.addWorkspace(root);
    const first = pendingSet(workspace.id, (v) => {
      v.write('a.txt', 'two\n');
      v.write('b.txt', 'new\n');
    });
    expect(changeSets.apply(first)).toEqual({ ok: true });
    expect(last()).toMatchObject({
      workspaceId: workspace.id,
      category: 'changes',
      summary: "Applied @coder's changes to 2 files",
      detail: 'modify a.txt\ncreate b.txt'
    });

    // Changed on disk after applying: reverting needs force, and the entry says so.
    fs.writeFileSync(path.join(root, 'a.txt'), 'edited by hand\n');
    expect(changeSets.revert(first).ok).toBe(false);
    expect(changeSets.revert(first, { force: true })).toEqual({ ok: true });

    const second = pendingSet(workspace.id, (v) => v.write('c.txt', 'x'));
    changeSets.reject(second);

    const third = pendingSet(workspace.id, (v) => v.write('d.txt', 'x'));
    changeSets.autoApply(third);

    expect(entries({ category: 'changes' })).toEqual([
      ['changes.applied', 'user', "Applied @coder's changes to 2 files"],
      ['changes.reverted', 'user', "Reverted @coder's changes to 2 files, overwriting files changed on disk"],
      ['changes.rejected', 'user', "Rejected @coder's changes to 1 file"],
      ['changes.applied', 'app', "Applied @coder's changes to 1 file automatically"]
    ]);
  });

  it('does not record an apply that did not happen', () => {
    const workspace = app.addWorkspace(root);
    const set = pendingSet(workspace.id, (v) => v.write('a.txt', 'two\n'));
    fs.writeFileSync(path.join(root, 'a.txt'), 'edited meanwhile\n');
    expect(changeSets.apply(set).ok).toBe(false);
    expect(entries({ category: 'changes' })).toEqual([]);
  });

  it('records what agents may do, and other agent changes by name', async () => {
    const provider = await providers.create({ kind: 'anthropic', name: 'Claude', apiKey: 'sk-secret-value' });
    const workspace = app.addWorkspace(root);
    const department = app.conversations.listByWorkspace(workspace.id)[0]!.id;
    const agent = agents.create(department, { name: 'coder', description: '', systemPrompt: '', providerId: provider.id, model: 'm1' });
    agents.update(agent.id, { canRunCommands: true });
    agents.update(agent.id, { canRunCommands: true }); // unchanged: no entry
    agents.update(agent.id, { model: 'm2', systemPrompt: 'Be brief.' });
    agents.update(agent.id, { name: 'builder', toolAccess: 'read' });
    agents.remove(agent.id);

    expect(entries({ category: 'agents' })).toEqual([
      ['agent.created', 'user', 'Added @coder: can read and change files (#General)'],
      ['agent.access', 'user', 'Changed what @coder may do: can read and change files, can ask to run commands (#General)'],
      ['agent.changed', 'user', "Changed @coder's instructions, model (#General)"],
      ['agent.access', 'user', 'Changed what @builder may do: can read files (#General)'],
      ['agent.renamed', 'user', 'Renamed @coder to @builder (#General)'],
      ['agent.removed', 'user', 'Removed @builder (#General)']
    ]);
    expect(entries({ category: 'agents', workspaceId: workspace.id })).toHaveLength(6);
    expect(describeAccess({ toolAccess: 'read', canRunCommands: true })).toBe('can read files');
  });

  it('records provider changes but never an API key', async () => {
    const provider = await providers.create({ kind: 'openai-compatible', name: 'Local', baseUrl: 'http://localhost:11434/v1' });
    await providers.setApiKey(provider.id, 'sk-very-secret');
    await providers.update(provider.id, { startCommand: 'ollama serve' });
    await providers.setApiKey(provider.id, null);
    await providers.remove(provider.id);

    expect(entries({ category: 'providers' })).toEqual([
      ['provider.added', 'user', 'Added the provider Local'],
      ['provider.api_key', 'user', 'Saved a new API key for Local'],
      ['provider.start_command', 'user', 'Set the start command of Local'],
      ['provider.api_key', 'user', 'Removed the API key of Local'],
      ['provider.removed', 'user', 'Removed the provider Local']
    ]);
    const everything = JSON.stringify(audit.list({ limit: 500 }));
    expect(everything).not.toContain('sk-very-secret');
    expect(everything).toContain('$ ollama serve');
  });

  it('lists newest first, a page at a time, per workspace and per kind', () => {
    for (let i = 1; i <= 5; i++) audit.record({ category: 'agents', action: 'test', actor: 'user', summary: `entry ${i}` });
    const first = audit.list({ limit: 2 });
    expect(first.events.map((e) => e.summary)).toEqual(['entry 5', 'entry 4']);
    expect(first.hasMore).toBe(true);
    const rest = audit.list({ limit: 10, beforeId: first.events[1]!.id });
    expect(rest.events.map((e) => e.summary)).toEqual(['entry 3', 'entry 2', 'entry 1']);
    expect(rest.hasMore).toBe(false);

    const workspace = app.addWorkspace(root);
    expect(audit.list({ workspaceId: workspace.id }).events.map((e) => e.action)).toEqual(['workspace.added']);
    expect(audit.list({ category: 'workspaces' }).events).toHaveLength(1);
    expect(audit.list({ limit: 10_000 }).events).toHaveLength(6); // the page size is capped, not refused
  });

  it('cuts very long details', () => {
    audit.record({ category: 'changes', action: 'test', actor: 'user', summary: 'Big', detail: 'x'.repeat(20_000) });
    expect(last().detail!.length).toBeLessThan(8_100);
    expect(last().detail!.endsWith('…')).toBe(true);
  });
});
