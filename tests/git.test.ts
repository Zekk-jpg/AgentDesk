import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { GitStatus } from '../src/shared/domain';
import { migrate } from '../src/main/db/migrations';
import { openSqlite, type Db } from '../src/main/db/sqlite';
import { AppServices } from '../src/main/services/appServices';
import { AuditLog } from '../src/main/services/auditLog';
import { ChangeSetService } from '../src/main/services/changeSetService';
import { RecordingEventSink } from '../src/main/services/events';
import { GitMissingError, GitService, parseStatus } from '../src/main/services/gitService';
import { FileView } from '../src/main/workspace/fileView';
import { Sandbox } from '../src/main/workspace/sandbox';

let db: Db;
let repo: string;
let events: RecordingEventSink;
let app: AppServices;
let git: GitService;

const sh = (args: string[], cwd = repo) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

function write(rel: string, content: string) {
  const abs = path.join(repo, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

beforeEach(() => {
  db = openSqlite(':memory:');
  migrate(db);
  events = new RecordingEventSink();
  app = new AppServices(db, events);
  git = new GitService(db, events);
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdesk-git-'));
  sh(['init', '-q', '-b', 'main']);
  // This repository only: an identity, and none of the machine's signing or hook settings.
  sh(['config', 'user.name', 'Test']);
  sh(['config', 'user.email', 'test@example.com']);
  sh(['config', 'commit.gpgsign', 'false']);
  sh(['config', 'core.hooksPath', '.git/hooks']);
  sh(['config', 'core.autocrlf', 'false']);
  write('a.txt', 'one\n');
  write('b.txt', 'two\n');
  write('old name.txt', 'moved\n');
  write('app/main.ts', 'export {};\n');
  sh(['add', '-A']);
  sh(['commit', '-q', '-m', 'Initial']);
});

afterEach(() => {
  db.close();
  fs.rmSync(repo, { recursive: true, force: true });
});

const repoStatus = async (workspaceId: string) => {
  const status = await git.status(workspaceId);
  if (status.state !== 'repo') throw new Error(`not a repo: ${JSON.stringify(status)}`);
  return status;
};
const committed = (ref = 'HEAD') => sh(['show', '--name-status', '--format=%s', ref]).trim().split('\n').filter(Boolean);
const staged = () => sh(['diff', '--cached', '--name-only']).trim();

describe('git status', () => {
  it('parses branches, renames, conflicts and paths with spaces', () => {
    const output = [
      '# branch.oid 0123456789abcdef',
      '# branch.head feature/x',
      '# branch.upstream origin/feature/x',
      '# branch.ab +2 -1',
      '1 .M N... 100644 100644 100644 aaa bbb sub/a file.txt',
      '2 R. N... 100644 100644 100644 aaa bbb R100 sub/new.txt',
      'old.txt',
      'u UU N... 100644 100644 100644 100644 aaa bbb ccc sub/both.txt',
      '? sub/ğ ü.txt',
      ''
    ].join('\0');
    const { branch, entries } = parseStatus(output, 'sub/');
    expect(branch).toEqual({ branch: 'feature/x', head: '0123456', upstream: 'origin/feature/x', ahead: 2, behind: 1 });
    expect(entries.map(({ path, from, change, staged, unstaged }) => ({ path, from, change, staged, unstaged }))).toEqual([
      { path: 'a file.txt', from: null, change: 'modified', staged: false, unstaged: true },
      { path: 'new.txt', from: 'old.txt', change: 'renamed', staged: true, unstaged: false },
      { path: 'both.txt', from: null, change: 'conflicted', staged: false, unstaged: true },
      { path: 'ğ ü.txt', from: null, change: 'untracked', staged: false, unstaged: true }
    ]);
    expect(entries[1]!.repoFrom).toBe('old.txt');
    expect(parseStatus('# branch.oid (initial)\0# branch.head (detached)\0', '').branch).toMatchObject({ branch: null, head: null });
  });

  it('lists the uncommitted files of the workspace folder', async () => {
    const { id } = app.addWorkspace(repo, 'Repo');
    expect(await git.status(id)).toEqual({ state: 'repo', branch: 'main', head: expect.stringMatching(/^[0-9a-f]{7}$/), upstream: null, ahead: 0, behind: 0, files: [], truncated: false });

    write('a.txt', 'one!\n');
    fs.rmSync(path.join(repo, 'b.txt'));
    write('notes/ğ new.md', 'hi\n');
    sh(['mv', 'old name.txt', 'new name.txt']);
    const files = (await repoStatus(id)).files;
    expect(files).toEqual(
      expect.arrayContaining([
        { path: 'a.txt', from: null, change: 'modified', staged: false, unstaged: true },
        { path: 'b.txt', from: null, change: 'deleted', staged: false, unstaged: true },
        { path: 'notes/ğ new.md', from: null, change: 'untracked', staged: false, unstaged: true },
        { path: 'new name.txt', from: 'old name.txt', change: 'renamed', staged: true, unstaged: false }
      ])
    );
    expect(files).toHaveLength(4);
  });

  it('covers only the workspace folder when it is part of a larger repository', async () => {
    const { id } = app.addWorkspace(path.join(repo, 'app'), 'App');
    write('a.txt', 'outside\n');
    write('app/main.ts', 'export const x = 1;\n');
    write('app/extra.ts', '\n');
    const status = await repoStatus(id);
    expect(status.files.map((f) => f.path).sort()).toEqual(['extra.ts', 'main.ts']);

    await git.commit(id, { message: 'App only', paths: ['main.ts', 'extra.ts'] });
    expect(committed()).toEqual(['App only', 'A\tapp/extra.ts', 'M\tapp/main.ts']);
    expect(sh(['status', '--porcelain'])).toBe(' M a.txt\n');
  });

  it('says when the folder is not a repository or git is missing', async () => {
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdesk-plain-'));
    try {
      const { id } = app.addWorkspace(plain, 'Plain');
      // A repository above the temp folder would make this a repository too.
      const outer = (() => {
        try {
          return sh(['rev-parse', '--show-toplevel'], plain);
        } catch {
          return null;
        }
      })();
      if (outer === null) expect(await git.status(id)).toEqual({ state: 'not-repo' });
      await expect(git.commit(id, { message: 'x', paths: ['a'] })).rejects.toThrow(outer === null ? /not in a Git repository/ : /no changes to commit/);

      const missing = new GitService(db, events, {
        run: () => Promise.reject(new GitMissingError('Git is not installed (or not on the PATH).'))
      });
      expect(await missing.status(id)).toEqual<GitStatus>({ state: 'unavailable', reason: 'Git is not installed (or not on the PATH).' });
    } finally {
      fs.rmSync(plain, { recursive: true, force: true });
    }
  });
});

describe('git commit', () => {
  it('commits only the files chosen and leaves other staged changes staged', async () => {
    const { id } = app.addWorkspace(repo, 'Repo');
    write('a.txt', 'one!\n');
    write('b.txt', 'two!\n');
    sh(['add', 'b.txt']); // the user staged this one themselves
    write('c d.txt', 'new\n');
    fs.rmSync(path.join(repo, 'app/main.ts'));
    sh(['mv', 'old name.txt', 'new name.txt']);

    const result = await git.commit(id, { message: 'Agent work\n\nDetails here.', paths: ['a.txt', 'c d.txt', 'app/main.ts', 'new name.txt'] });
    expect(result).toEqual({ hash: sh(['rev-parse', '--short', 'HEAD']).trim(), files: 4 });
    expect(sh(['log', '-1', '--format=%B']).trim()).toBe('Agent work\n\nDetails here.');
    expect(committed()).toEqual(['Agent work', 'M\ta.txt', 'D\tapp/main.ts', 'A\tc d.txt', 'R100\told name.txt\tnew name.txt']);
    expect(staged()).toBe('b.txt');
    expect((await repoStatus(id)).files.map((f) => f.path)).toEqual(['b.txt']);

    expect(events.events).toContainEqual({ type: 'git.changed', workspaceId: id });
    const entry = new AuditLog(db, events).list({ category: 'git' }).events[0]!;
    expect(entry).toMatchObject({ action: 'git.committed', actor: 'user', summary: `Committed 4 files as ${result.hash}: Agent work` });
    expect(entry.detail).toContain('Details here.');
    expect(entry.detail).toContain('renamed  new name.txt');
    expect(entry.detail).toContain('new      c d.txt');
  });

  it("names the change set it commits", async () => {
    const workspace = app.addWorkspace(repo, 'Repo');
    const changeSets = new ChangeSetService(db, events);
    const conversationId = app.conversations.listByWorkspace(workspace.id)[0]!.id;
    const view = new FileView(new Sandbox(repo), changeSets.pendingFiles(conversationId));
    view.write('a.txt', 'changed by the agent\n');
    const setId = changeSets.saveRunChanges({ workspaceId: workspace.id, conversationId, agentId: 'a', agentName: 'coder', files: view.changes() })!;
    expect(changeSets.apply(setId)).toEqual({ ok: true });

    const { hash } = await git.commit(workspace.id, { message: 'Changes by @coder', paths: ['a.txt'], changeSetId: setId });
    expect(new AuditLog(db, events).list({ category: 'git' }).events[0]!.summary).toBe(`Committed @coder's changes (1 file) as ${hash}: Changes by @coder`);
  });

  it('refuses unknown or unchanged files, empty messages and conflicts, and reports git errors', async () => {
    const { id } = app.addWorkspace(repo, 'Repo');
    write('a.txt', 'one!\n');
    await expect(git.commit(id, { message: '  ', paths: ['a.txt'] })).rejects.toThrow(/Write a commit message/);
    await expect(git.commit(id, { message: 'x', paths: [] })).rejects.toThrow(/at least one file/);
    await expect(git.commit(id, { message: 'x', paths: ['b.txt'] })).rejects.toThrow(/b.txt has no changes/);
    await expect(git.commit(id, { message: 'x', paths: ['*.txt'] })).rejects.toThrow(/has no changes/);

    // A failing hook stops the commit, and its message is shown.
    const hook = path.join(repo, '.git', 'hooks', 'pre-commit');
    fs.writeFileSync(hook, '#!/bin/sh\necho "lint failed: fix a.txt" >&2\nexit 1\n', { mode: 0o755 });
    await expect(git.commit(id, { message: 'x', paths: ['a.txt'] })).rejects.toThrow(/Git could not commit:\nlint failed: fix a.txt/);
    expect(committed()[0]).toBe('Initial');
    fs.rmSync(hook);

    // A merge conflict can't be committed from here.
    sh(['checkout', '-q', '-b', 'other']);
    sh(['commit', '-q', '-am', 'Other']);
    sh(['checkout', '-q', 'main']);
    write('a.txt', 'main side\n');
    sh(['commit', '-q', '-am', 'Main']);
    try {
      sh(['merge', '-q', 'other']);
    } catch {
      // expected: conflict
    }
    const status = await repoStatus(id);
    expect(status.files).toEqual([{ path: 'a.txt', from: null, change: 'conflicted', staged: false, unstaged: true }]);
    await expect(git.commit(id, { message: 'x', paths: ['a.txt'] })).rejects.toThrow(/merge conflict/);
  });

  it('commits a long list of files', async () => {
    const { id } = app.addWorkspace(repo, 'Repo');
    const names = Array.from({ length: 1500 }, (_, i) => `many/a-rather-long-folder-name/file number ${i}.txt`);
    for (const name of names) write(name, `${name}\n`);
    const result = await git.commit(id, { message: 'Many files', paths: names });
    expect(result.files).toBe(1500);
    expect((await repoStatus(id)).files).toEqual([]);
  }, 120_000);

  it('commits a deletion and a rename that were already staged', async () => {
    const { id } = app.addWorkspace(repo, 'Repo');
    sh(['rm', '-q', 'b.txt']);
    sh(['mv', 'old name.txt', 'new name.txt']);
    await git.commit(id, { message: 'Staged ones', paths: ['b.txt', 'new name.txt'] });
    expect(committed()).toEqual(['Staged ones', 'D\tb.txt', 'R100\told name.txt\tnew name.txt']);
    expect(sh(['status', '--porcelain'])).toBe('');
  });
});
