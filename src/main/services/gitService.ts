import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChangeSet, GitChange, GitCommitResult, GitFile, GitStatus } from '../../shared/domain';
import type { Db } from '../db/sqlite';
import { ChangeSetRepository } from '../repositories/changeSetRepository';
import { WorkspaceRepository } from '../repositories/workspaceRepository';
import { AuditLog, plural } from './auditLog';
import { UserError } from './errors';
import type { EventSink } from './events';

export interface GitOutput {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs `git` with these arguments in `cwd`. Rejects with `GitMissingError` when git isn't installed. */
export type GitRunner = (args: string[], cwd: string, env?: NodeJS.ProcessEnv) => Promise<GitOutput>;

export class GitMissingError extends Error {}

/** Files listed by `status`; more are counted as truncated. */
export const MAX_GIT_FILES = 2000;
const MAX_MESSAGE = 10_000;
const TIMEOUT_MS = 120_000;

/** The installed `git`, with English messages, no prompts and no colours. */
export const runGit: GitRunner = (args, cwd, env = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn('git', ['-c', 'core.quotepath=off', '-c', 'color.ui=false', ...args], {
      cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, LANGUAGE: 'en', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', ...env }
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
    const timer = setTimeout(() => child.kill(), TIMEOUT_MS);
    child.on('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(error.code === 'ENOENT' ? new GitMissingError('Git is not installed (or not on the PATH).') : error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') });
    });
  });

/** A changed file with its paths relative to the repository, as git needs them. */
interface Entry extends GitFile {
  repoPath: string;
  repoFrom: string | null;
}

interface Branch {
  branch: string | null;
  head: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
}

const LETTER: Record<string, GitChange> = { M: 'modified', T: 'modified', A: 'added', C: 'added', D: 'deleted', R: 'renamed' };

function changeOf(xy: string): GitChange {
  const [x = '.', y = '.'] = xy;
  return LETTER[y !== '.' ? y : x] ?? 'modified';
}

/** Parses `git status --porcelain=v2 --branch -z` output; paths come relative to the repository. */
export function parseStatus(output: string, prefix: string): { branch: Branch; entries: Entry[] } {
  const branch: Branch = { branch: null, head: null, upstream: null, ahead: 0, behind: 0 };
  const entries: Entry[] = [];
  const local = (repoPath: string) => (repoPath.startsWith(prefix) ? repoPath.slice(prefix.length) : repoPath);
  const tokens = output.split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (!token) continue;
    if (token.startsWith('# ')) {
      const [, key, ...rest] = token.split(' ');
      const value = rest.join(' ');
      if (key === 'branch.oid') branch.head = value === '(initial)' ? null : value.slice(0, 7);
      else if (key === 'branch.head') branch.branch = value === '(detached)' ? null : value;
      else if (key === 'branch.upstream') branch.upstream = value;
      else if (key === 'branch.ab') {
        const [ahead, behind] = rest;
        branch.ahead = Math.abs(Number.parseInt(ahead ?? '0', 10)) || 0;
        branch.behind = Math.abs(Number.parseInt(behind ?? '0', 10)) || 0;
      }
      continue;
    }
    const kind = token[0];
    if (kind === '?') {
      const repoPath = token.slice(2);
      entries.push({ path: local(repoPath), from: null, change: 'untracked', staged: false, unstaged: true, repoPath, repoFrom: null });
    } else if (kind === '1' || kind === '2' || kind === 'u') {
      // Fields before the path: 8 for ordinary changes, 9 for renames, 10 for conflicts.
      const fields = kind === '1' ? 8 : kind === '2' ? 9 : 10;
      const parts = token.split(' ');
      const xy = parts[1] ?? '..';
      const repoPath = parts.slice(fields).join(' ');
      const repoFrom = kind === '2' ? (tokens[++i] ?? null) : null;
      entries.push({
        path: local(repoPath),
        from: repoFrom === null ? null : local(repoFrom),
        change: kind === 'u' ? 'conflicted' : changeOf(xy),
        staged: kind !== 'u' && xy[0] !== '.',
        unstaged: kind === 'u' || xy[1] !== '.',
        repoPath,
        repoFrom
      });
    }
  }
  return { branch, entries };
}

/** As the app shows them. */
const CHANGE_WORD: Record<GitChange, string> = {
  added: 'added',
  modified: 'changed',
  deleted: 'deleted',
  renamed: 'renamed',
  untracked: 'new',
  conflicted: 'conflict'
};

const tail = (text: string, lines = 15) => text.trim().split(/\r?\n/).slice(-lines).join('\n');

/**
 * A workspace folder's Git repository, through the installed `git`: its status, and commits of
 * chosen files. Electron-free.
 */
export class GitService {
  private readonly workspaces: WorkspaceRepository;
  private readonly changeSets: ChangeSetRepository;
  private readonly audit: AuditLog;
  private readonly run: GitRunner;

  constructor(
    db: Db,
    private readonly events: EventSink,
    options: { run?: GitRunner } = {}
  ) {
    this.workspaces = new WorkspaceRepository(db);
    this.changeSets = new ChangeSetRepository(db);
    this.audit = new AuditLog(db, events);
    this.run = options.run ?? runGit;
  }

  async status(workspaceId: string): Promise<GitStatus> {
    const result = await this.read(workspaceId);
    if (result.state !== 'repo') return result;
    const { entries, branch } = result;
    return {
      state: 'repo',
      ...branch,
      files: entries.slice(0, MAX_GIT_FILES).map(({ repoPath: _p, repoFrom: _f, ...file }) => file),
      truncated: entries.length > MAX_GIT_FILES
    };
  }

  /**
   * Commits the files named (paths from `status`) and nothing else: other staged changes stay
   * staged. Runs the repository's hooks, as `git commit` does.
   */
  async commit(workspaceId: string, input: { message: string; paths: string[]; changeSetId?: string }): Promise<GitCommitResult> {
    const message = input.message.trim();
    if (!message) throw new UserError('Write a commit message.');
    if (message.length > MAX_MESSAGE) throw new UserError('The commit message is too long.');
    const paths = [...new Set(input.paths)];
    if (paths.length === 0) throw new UserError('Choose at least one file to commit.');

    const state = await this.read(workspaceId);
    if (state.state === 'unavailable') throw new UserError(state.reason);
    if (state.state === 'not-repo') throw new UserError('This workspace folder is not in a Git repository.');
    const byPath = new Map(state.entries.map((e) => [e.path, e]));
    const chosen = paths.map((p) => {
      const entry = byPath.get(p);
      if (!entry) throw new UserError(`${p} has no changes to commit.`);
      if (entry.change === 'conflicted') throw new UserError(`${p} has a merge conflict; resolve it first.`);
      return entry;
    });
    // Files with unstaged changes are staged first; a rename's old path (gone from the folder and
    // the index) is only needed by the commit.
    const toStage = chosen.filter((e) => e.unstaged).map((e) => e.repoPath);
    const toCommit = chosen.flatMap((e) => (e.repoFrom === null ? [e.repoPath] : [e.repoPath, e.repoFrom]));

    // Paths go through a file (a long list would not fit on a Windows command line) and are
    // literal, relative to the repository's top folder.
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdesk-git-'));
    try {
      const messageFile = path.join(temp, 'message');
      fs.writeFileSync(messageFile, `${message}\n`);
      const literal = { GIT_LITERAL_PATHSPECS: '1' };
      const spec = (name: string, paths: string[]) => {
        const file = path.join(temp, name);
        fs.writeFileSync(file, paths.join('\0'));
        return [`--pathspec-from-file=${file}`, '--pathspec-file-nul'];
      };
      if (toStage.length > 0) {
        const added = await this.run(['add', '--all', ...spec('stage', toStage)], state.top, literal);
        if (added.code !== 0) throw new UserError(`Git could not stage the files:\n${tail(added.stderr || added.stdout)}`);
      }
      const committed = await this.run(['commit', '--no-edit', `--file=${messageFile}`, ...spec('commit', toCommit)], state.top, literal);
      if (committed.code !== 0) throw new UserError(`Git could not commit:\n${tail(committed.stderr || committed.stdout)}`);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }

    const head = await this.run(['rev-parse', '--short', 'HEAD'], state.top);
    const hash = head.stdout.trim();
    this.events.emit({ type: 'git.changed', workspaceId });
    this.record(workspaceId, hash, message, chosen, input.changeSetId ? this.changeSets.get(input.changeSetId) : null);
    return { hash, files: chosen.length };
  }

  private async read(
    workspaceId: string
  ): Promise<
    | { state: 'unavailable'; reason: string }
    | { state: 'not-repo' }
    | { state: 'repo'; top: string; branch: Branch; entries: Entry[] }
  > {
    const workspace = this.workspaces.get(workspaceId);
    if (!workspace) throw new UserError('This workspace no longer exists.');
    if (!fs.existsSync(workspace.rootPath)) return { state: 'unavailable', reason: 'The workspace folder can no longer be found.' };
    try {
      const where = await this.run(['rev-parse', '--show-toplevel', '--show-prefix'], workspace.rootPath);
      if (where.code !== 0) {
        if (/not a git repository/i.test(where.stderr)) return { state: 'not-repo' };
        return { state: 'unavailable', reason: tail(where.stderr, 6) || 'Git could not read this folder.' };
      }
      const [top = '', prefix = ''] = where.stdout.split(/\r?\n/);
      const status = await this.run(['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all', '--', '.'], workspace.rootPath);
      if (status.code !== 0) return { state: 'unavailable', reason: tail(status.stderr, 6) || 'Git could not read the status.' };
      return { state: 'repo', top, ...parseStatus(status.stdout, prefix.trim()) };
    } catch (error) {
      if (error instanceof GitMissingError) return { state: 'unavailable', reason: error.message };
      throw error;
    }
  }

  private record(workspaceId: string, hash: string, message: string, files: Entry[], set: ChangeSet | null): void {
    const subject = message.split('\n')[0]!;
    const what = set ? `${set.agentName ? `@${set.agentName}'s changes` : 'changes'} (${plural(files.length, 'file')})` : plural(files.length, 'file');
    this.audit.record({
      workspaceId,
      category: 'git',
      action: 'git.committed',
      actor: 'user',
      summary: `Committed ${what} as ${hash}: ${subject}`,
      detail: `${message}\n\n${files.map((f) => `${CHANGE_WORD[f.change].padEnd(8)} ${f.path}`).join('\n')}`
    });
  }
}
