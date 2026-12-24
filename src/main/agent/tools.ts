import { z } from 'zod';
import type { FileChangeKind, Task, ToolAccess } from '../../shared/domain';
import type { ToolSpec } from '../providers';
import { sameTitle } from '../services/addresses';
import { formatLocal } from '../services/clock';
import { UserError } from '../services/errors';
import { shellName } from '../services/processes';
import type { AgentTaskAccess } from '../services/taskService';
import type { FileView } from '../workspace/fileView';
import { PathError } from '../workspace/sandbox';

/** Runs shell commands for an agent, after the user approves each one. */
export interface CommandAccess {
  run(input: { command: string; cwd: string; timeoutSeconds: number }): Promise<ToolOutcome>;
}

/** The other departments and the company rules, for an agent. */
export interface TeamAccess {
  /** The latest messages of another department's room. */
  read(department: string, messages: number): { title: string; text: string; count: number };
}

/** A file another department changed, which waits for the user's approval. */
export interface WaitingFile {
  department: string;
  path: string;
  /** Null: the department deletes the file. */
  content: string | null;
  kind: FileChangeKind;
}

/** What a tool works on. */
export interface ToolContext {
  view: FileView;
  /** Other departments' unapproved files. They can be read, but are never mixed into the view. */
  waiting?(): WaitingFile[];
  /** The workspace task board; absent where tasks aren't available. */
  tasks?: AgentTaskAccess;
  team?: TeamAccess;
  /** Absent for agents that may not run commands. */
  commands?: CommandAccess;
}

/** A tool's answer to the model. `summary` is a one-liner for the UI. */
export interface ToolOutcome {
  ok: boolean;
  content: string;
  summary: string;
  /** Longer text kept for the user (a command's output). */
  output?: string;
}

export interface ToolDef<S extends z.ZodType> {
  name: string;
  description: string;
  schema: S;
  /**
   * files-read, tasks and team come with read access; files-write needs write access; commands need
   * write access and the agent's permission to run commands.
   */
  group: 'files-read' | 'files-write' | 'tasks' | 'team' | 'commands';
  /** What the call is about, for the UI ("src/app.ts", "\"TODO\" in src"). */
  target(input: z.infer<S>): string;
  run(ctx: ToolContext, input: z.infer<S>): ToolOutcome | Promise<ToolOutcome>;
}

export const define = <S extends z.ZodType>(def: ToolDef<S>) => def;

const MAX_LIST = 500;
const MAX_READ_LINES = 2000;
const MAX_READ_CHARS = 200_000;
const MAX_MATCHES = 200;
const MAX_LINE = 300;

const path = z.string().describe('Path relative to the project root, using "/".');

const ok = (content: string, summary: string): ToolOutcome => ({ ok: true, content, summary });

const MAX_WAITING = 50;
const WAITS = { create: 'new', modify: 'changed', delete: 'deleted' } as const;
const key = (p: string) => (process.platform === 'linux' ? p : p.toLowerCase());

/** Other departments' unapproved files at a path: the file itself, or everything in a folder. */
function waitingAt(ctx: ToolContext, input: string): WaitingFile[] {
  const all = ctx.waiting?.() ?? [];
  if (all.length === 0) return all;
  const at = key(ctx.view.sandbox.normalize(input));
  return all.filter((w) => at === '' || key(w.path) === at || key(w.path).startsWith(`${at}/`));
}

const versionsOf = (ctx: ToolContext, input: string): WaitingFile[] => {
  const at = key(ctx.view.sandbox.normalize(input));
  return waitingAt(ctx, input).filter((w) => key(w.path) === at);
};

/** Warns an agent that changes a file another department has an unapproved change to. */
function clash(ctx: ToolContext, input: string): string {
  const others = [...new Set(versionsOf(ctx, input).map((w) => `#${w.department}`))];
  if (others.length === 0) return '';
  return `\nNote: ${others.join(', ')} also changed this file and waits for approval. Only one of the versions can be applied as it is, so agree with them or tell the user.`;
}

const listFiles = define({
  name: 'list_files',
  description:
    'List files and folders (folders end with "/"). Dependency and build folders such as node_modules are listed but not expanded.',
  schema: z.object({
    path: path.default('.').describe('Folder to list; "." for the project root.'),
    recursive: z.boolean().default(false).describe('Also list everything below, up to 500 entries.')
  }),
  group: 'files-read',
  target: (i) => `${i.path}${i.recursive ? ' (recursive)' : ''}`,
  run(ctx, input) {
    const waiting = waitingAt(ctx, input.path);
    const more = waiting.length > MAX_WAITING ? `\n(and ${waiting.length - MAX_WAITING} more)` : '';
    const theirs = waiting.length
      ? `Waiting for approval in other departments, not in the project yet:\n${waiting
          .slice(0, MAX_WAITING)
          .map((w) => `${w.path} (#${w.department}, ${WAITS[w.kind]})`)
          .join('\n')}${more}`
      : '';
    let listed: ReturnType<FileView['list']>;
    try {
      listed = ctx.view.list(input.path, input.recursive, MAX_LIST);
    } catch (error) {
      // The folder may exist only in what another department wants to add.
      if (theirs && error instanceof PathError) return ok(theirs, `${waiting.length} waiting for approval`);
      throw error;
    }
    const { entries, truncated } = listed;
    const note = truncated ? `\n(only the first ${MAX_LIST} entries are shown; list a subfolder for more)` : '';
    const own = entries.length ? entries.join('\n') + note : '(empty folder)';
    return ok(theirs ? `${own}\n\n${theirs}` : own, entries.length ? `${entries.length} entries` : 'empty');
  }
});

const readFile = define({
  name: 'read_file',
  description: 'Read a text file. Long files can be read in parts with start_line and line_count.',
  schema: z.object({
    path,
    department: z.string().optional().describe("Read this department's version that still waits for the user's approval."),
    start_line: z.number().int().min(1).default(1).describe('First line to return (1-based).'),
    line_count: z.number().int().min(1).max(MAX_READ_LINES).default(MAX_READ_LINES)
  }),
  group: 'files-read',
  target: (i) => `${i.path}${i.start_line > 1 ? `:${i.start_line}` : ''}${i.department ? ` (#${i.department.replace(/^#/, '')})` : ''}`,
  run(ctx, input) {
    const others = versionsOf(ctx, input.path);
    const wanted = input.department?.replace(/^#/, '').trim();
    let content = wanted ? null : ctx.view.read(input.path);
    let head = '';
    if (content === null) {
      const theirs = wanted ? others.find((w) => sameTitle(w.department, wanted)) : others.find((w) => w.content !== null);
      if (theirs?.content === null) throw new PathError(`#${theirs.department} wants to delete "${input.path}"; that waits for approval.`);
      if (!theirs) throw new PathError(wanted ? `#${wanted} has no version of "${input.path}" waiting for approval.` : `"${input.path}" does not exist.`);
      content = theirs.content;
      head = `(The version of #${theirs.department}, which waits for the user's approval and is not in the project yet.)\n`;
    } else {
      const different = others.filter((w) => w.content !== content);
      if (different.length) {
        head = `(Also waiting for approval: ${different.map((w) => `#${w.department} ${w.content === null ? 'deletes this file' : 'has another version, read it with department'}`).join('; ')}. Below is the project's version with your own changes.)\n`;
      }
    }
    const lines = content.split('\n');
    const from = input.start_line - 1;
    if (from >= lines.length && lines.length > 0 && content !== '') {
      throw new PathError(`The file has only ${lines.length} lines.`);
    }
    let part = lines.slice(from, from + input.line_count).join('\n');
    let cut = from + input.line_count < lines.length;
    if (part.length > MAX_READ_CHARS) {
      part = part.slice(0, MAX_READ_CHARS);
      cut = true;
    }
    const shownTo = from + part.split('\n').length;
    const note = cut ? `\n\n(showing lines ${from + 1}-${shownTo} of ${lines.length}; read more with start_line=${shownTo + 1})` : '';
    return ok(head + part + note, `${lines.length} lines`);
  }
});

const searchFiles = define({
  name: 'search_files',
  description: 'Search the text of files for a string (case-insensitive) or a regular expression. Returns "path:line: text" for each match.',
  schema: z.object({
    query: z.string().min(1),
    path: path.default('.').describe('Folder or file to search in.'),
    regex: z.boolean().default(false).describe('Treat query as a JavaScript regular expression.')
  }),
  group: 'files-read',
  target: (i) => `"${i.query}"${i.path && i.path !== '.' ? ` in ${i.path}` : ''}`,
  run(ctx, input) {
    let test: (line: string) => boolean;
    if (input.regex) {
      let re: RegExp;
      try {
        re = new RegExp(input.query, 'i');
      } catch (error) {
        throw new PathError(`Invalid regular expression: ${(error as Error).message}`);
      }
      test = (line) => re.test(line);
    } else {
      const needle = input.query.toLowerCase();
      test = (line) => line.toLowerCase().includes(needle);
    }
    const matches: string[] = [];
    let files = 0;
    const waiting = waitingAt(ctx, input.path);
    const sources = function* () {
      try {
        yield* ctx.view.files(input.path);
      } catch (error) {
        if (!(error instanceof PathError && waiting.length)) throw error;
      }
      for (const w of waiting) if (w.content !== null) yield { path: `${w.path} (#${w.department}, waiting for approval)`, content: w.content };
    };
    outer: for (const file of sources()) {
      let hit = false;
      const lines = file.content.split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (!test(lines[i]!)) continue;
        hit = true;
        const text = lines[i]!.trim();
        matches.push(`${file.path}:${i + 1}: ${text.length > MAX_LINE ? `${text.slice(0, MAX_LINE)}…` : text}`);
        if (matches.length >= MAX_MATCHES) break outer;
      }
      if (hit) files++;
    }
    if (matches.length === 0) return ok('No matches.', 'no matches');
    const note = matches.length >= MAX_MATCHES ? `\n(stopped at ${MAX_MATCHES} matches; narrow the search)` : '';
    return ok(matches.join('\n') + note, `${matches.length} matches in ${files} files`);
  }
});

const writeFile = define({
  name: 'write_file',
  description:
    'Create a file or replace its whole content. Folders are created as needed. For small changes to an existing file, prefer edit_file.',
  schema: z.object({ path, content: z.string() }),
  group: 'files-write',
  target: (i) => i.path,
  run(ctx, input) {
    const { created } = ctx.view.write(input.path, input.content);
    const lines = input.content.split('\n').length;
    return ok(`${created ? 'Created' : 'Replaced'} ${input.path} (${lines} lines).${clash(ctx, input.path)}`, `${created ? 'created' : 'replaced'}, ${lines} lines`);
  }
});

const editFile = define({
  name: 'edit_file',
  description:
    'Replace text in an existing file. old_text must match the file exactly (including whitespace) and, unless replace_all is true, occur exactly once; include enough surrounding lines to make it unique.',
  schema: z.object({
    path,
    old_text: z.string().min(1),
    new_text: z.string(),
    replace_all: z.boolean().default(false)
  }),
  group: 'files-write',
  target: (i) => i.path,
  run(ctx, input) {
    const { view } = ctx;
    const content = view.read(input.path);
    if (content === null) {
      const theirs = versionsOf(ctx, input.path).find((w) => w.content !== null);
      if (theirs) throw new PathError(`"${input.path}" is not in the project yet: it waits for approval in #${theirs.department}. Ask that department to change it.`);
      throw new PathError(`"${input.path}" does not exist; use write_file to create it.`);
    }
    let oldText = input.old_text;
    let newText = input.new_text;
    // Models usually send '\n'; keep the file's Windows line endings working.
    if (!content.includes(oldText) && content.includes('\r\n') && !oldText.includes('\r\n')) {
      oldText = oldText.replace(/\n/g, '\r\n');
      newText = newText.replace(/\r?\n/g, '\r\n');
    }
    const count = content.split(oldText).length - 1;
    if (count === 0) throw new PathError('old_text was not found in the file. Read the file again and copy the text exactly.');
    if (count > 1 && !input.replace_all) {
      throw new PathError(`old_text occurs ${count} times; add surrounding lines to make it unique, or set replace_all.`);
    }
    view.write(input.path, input.replace_all ? content.split(oldText).join(newText) : content.replace(oldText, () => newText));
    return ok(`Edited ${input.path} (${count} replacement${count === 1 ? '' : 's'}).${clash(ctx, input.path)}`, `${count} replacement${count === 1 ? '' : 's'}`);
  }
});

const deleteFile = define({
  name: 'delete_file',
  description: 'Delete a file (not a folder).',
  schema: z.object({ path }),
  group: 'files-write',
  target: (i) => i.path,
  run(ctx, input) {
    ctx.view.delete(input.path);
    return ok(`Deleted ${input.path}.${clash(ctx, input.path)}`, 'deleted');
  }
});

const STATUS_LABEL: Record<Task['status'], string> = { todo: 'to do', doing: 'in progress', done: 'done' };

/** `conversationId`: where it is read; agents of other departments are named with theirs. */
export function describeTask(task: Task, conversationId: string): string {
  const { assignee } = task;
  let who = 'unassigned';
  if (assignee?.kind === 'user') who = 'the user';
  else if (assignee) {
    const elsewhere = assignee.department !== null && assignee.conversationId !== conversationId;
    who = `@${assignee.name}${elsewhere ? ` in #${assignee.department}` : ''}`;
  }
  const notes = task.notes ? `\n    ${task.notes.replace(/\n/g, '\n    ')}` : '';
  let due = '';
  if (task.dueAt) {
    const overdue = task.status !== 'done' && Date.parse(task.dueAt) < Date.now();
    due = `, due ${formatLocal(new Date(task.dueAt))}${overdue ? ', OVERDUE' : ''}`;
  }
  return `#${task.number} [${STATUS_LABEL[task.status]}] ${task.title} (${who}${due})${notes}`;
}

function needTasks(ctx: ToolContext): AgentTaskAccess {
  if (!ctx.tasks) throw new UserError('The task board is not available here.');
  return ctx.tasks;
}

const status = z.enum(['todo', 'doing', 'done']);
const assignee = z.string().max(100).describe('"@agent-name", "#Department @agent-name" for one elsewhere, "user" for the person you work with, or "" for nobody.');
const due = z.string().max(40).describe('When it must be finished, in local time: "YYYY-MM-DD HH:MM"; "" for no due time.');

const listTasks = define({
  name: 'list_tasks',
  description: "List the workspace's tasks: open ones (to do and in progress) by default.",
  schema: z.object({ status: z.enum(['open', 'all', 'todo', 'doing', 'done']).default('open') }),
  group: 'tasks',
  target: (i) => i.status,
  run(ctx, input) {
    const access = needTasks(ctx);
    const tasks = access.list(input.status);
    if (tasks.length === 0) return ok('No tasks.', 'no tasks');
    return ok(tasks.map((t) => describeTask(t, access.conversationId)).join('\n'), `${tasks.length} tasks`);
  }
});

const createTask = define({
  name: 'create_task',
  description:
    'Add a task to the shared task board, to plan work or hand it to someone. An agent you assign it to starts when you finish your reply and its answer comes back to you, so there is no need to mention it too. Keep titles short; put what they need to know in notes.',
  schema: z.object({ title: z.string().min(1).max(200), notes: z.string().max(5000).optional(), assignee: assignee.optional(), due: due.optional() }),
  group: 'tasks',
  target: (i) => i.title,
  run(ctx, input) {
    const task = needTasks(ctx).create(input);
    return ok(`Created task #${task.number}.`, `#${task.number}`);
  }
});

const updateTask = define({
  name: 'update_task',
  description: 'Change a task: its status (todo, doing, done), title, notes, assignee or due time. Mark tasks you work on as doing, and done when finished.',
  schema: z.object({
    task: z.number().int().min(1).describe('The task number, e.g. 3 for #3.'),
    status: status.optional(),
    title: z.string().min(1).max(200).optional(),
    notes: z.string().max(5000).optional(),
    assignee: assignee.optional(),
    due: due.optional()
  }),
  group: 'tasks',
  target: (i) => `#${i.task}${i.status ? ` → ${i.status}` : ''}`,
  run(ctx, { task, ...changes }) {
    const access = needTasks(ctx);
    const updated = access.update(task, changes);
    return ok(`Updated: ${describeTask(updated, access.conversationId)}`, STATUS_LABEL[updated.status]);
  }
});

function needTeam(ctx: ToolContext): TeamAccess {
  if (!ctx.team) throw new UserError('Other departments are not available here.');
  return ctx.team;
}

const readDepartment = define({
  name: 'read_department',
  description: "Read the latest messages in another department's room, when its message to you leaves something open. Ask for few messages first.",
  schema: z.object({
    department: z.string().min(1).max(200).describe('The department\'s name, e.g. "Backend".'),
    messages: z.number().int().min(1).max(50).default(10).describe('How many of the latest messages.')
  }),
  group: 'team',
  target: (i) => `#${i.department.replace(/^#/, '')}`,
  run(ctx, input) {
    const { title, text, count } = needTeam(ctx).read(input.department, input.messages);
    return ok(count ? `Latest messages in #${title}, oldest first:\n\n${text}` : `#${title} has no messages yet.`, `${count} messages`);
  }
});

export const MAX_COMMAND_SECONDS = 1800;
const DEFAULT_COMMAND_SECONDS = 300;

const runCommand = define({
  name: 'run_command',
  description: [
    `Run a shell command (${shellName()}) in the project, e.g. to build, test or inspect it. The user must approve each command before it runs.`,
    'It runs on the files on disk: your unapplied file changes are included only if the user applies them first.',
    'It has no input (stdin is closed), so use non-interactive options; it is stopped after timeout_seconds.',
    'Returns the exit code and what it printed.'
  ].join(' '),
  schema: z.object({
    command: z.string().min(1).max(4000).describe('The command line, e.g. "npm test".'),
    cwd: path.default('.').describe('Folder to run it in; "." for the project root.'),
    timeout_seconds: z.number().int().min(1).max(MAX_COMMAND_SECONDS).default(DEFAULT_COMMAND_SECONDS)
  }),
  group: 'commands',
  target: (i) => {
    const line = i.command.replace(/\s+/g, ' ').trim();
    const shown = line.length > 200 ? `${line.slice(0, 200)}…` : line;
    return i.cwd && i.cwd !== '.' ? `${shown} (in ${i.cwd})` : shown;
  },
  run(ctx, input) {
    if (!ctx.commands) throw new UserError('You are not allowed to run commands.');
    return ctx.commands.run({ command: input.command, cwd: input.cwd, timeoutSeconds: input.timeout_seconds });
  }
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const ALL: ToolDef<any>[] = [listFiles, readFile, searchFiles, writeFile, editFile, deleteFile, runCommand, listTasks, createTask, updateTask, readDepartment];

/**
 * Tools by access level: none gets no tools (plain chat), read can't change files. Commands
 * come only with write access (they can change files) and the agent's permission.
 */
export function toolsFor(access: ToolAccess, options: { commands?: boolean } = {}): ToolDef<z.ZodType>[] {
  if (access === 'none') return [];
  return ALL.filter((t) => {
    if (t.group === 'commands') return access === 'write' && options.commands === true;
    return access === 'write' || t.group !== 'files-write';
  });
}

export function toolSpecs(tools: ToolDef<z.ZodType>[]): ToolSpec[] {
  return tools.map((t) => {
    const { $schema: _ignored, ...schema } = z.toJSONSchema(t.schema, { io: 'input' }) as Record<string, unknown>;
    return { name: t.name, description: t.description, inputSchema: schema };
  });
}

export interface PreparedCall {
  name: string;
  target: string;
  /** Runs the call; never throws (an async tool's promise never rejects). */
  run(): ToolOutcome | Promise<ToolOutcome>;
}

function failure(error: unknown): ToolOutcome {
  if (error instanceof PathError || error instanceof UserError) return { ok: false, content: error.message, summary: error.message };
  const message = error instanceof Error ? error.message : String(error);
  return { ok: false, content: `The tool failed: ${message}`, summary: message };
}

/** Validates a call's input. Problems become error results the model can correct. */
export function prepareCall(tools: ToolDef<z.ZodType>[], ctx: ToolContext, name: string, input: unknown): PreparedCall {
  const tool = tools.find((t) => t.name === name);
  if (!tool) {
    return {
      name,
      target: '',
      run: () => ({ ok: false, content: `Unknown tool "${name}". Available: ${tools.map((t) => t.name).join(', ')}.`, summary: 'unknown tool' })
    };
  }
  const parsed = tool.schema.safeParse(input ?? {});
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ');
    return { name, target: '', run: () => ({ ok: false, content: `Invalid input for ${name}: ${problems}`, summary: 'invalid input' }) };
  }
  let target = '';
  try {
    target = tool.target(parsed.data);
  } catch {
    // only cosmetic
  }
  return {
    name,
    target,
    run() {
      try {
        const outcome = tool.run(ctx, parsed.data);
        return outcome instanceof Promise ? outcome.catch(failure) : outcome;
      } catch (error) {
        return failure(error);
      }
    }
  };
}

/**
 * Some (mostly small, local) models write a tool call as JSON text instead of using the API's
 * tool calling. Accepts a reply that is only such a call, e.g. {"name": "read_file",
 * "arguments": {...}}, optionally in a ```json fence or <tool_call> tags.
 */
export function parseTextualToolCall(text: string, toolNames: string[]): { name: string; input: unknown } | null {
  let body = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(body);
  if (fenced) body = fenced[1]!;
  const tagged = /^<tool_call>\s*([\s\S]*?)\s*<\/tool_call>$/.exec(body);
  if (tagged) body = tagged[1]!;
  if (!body.startsWith('{') || !body.endsWith('}')) return null;
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const fn = (record.function && typeof record.function === 'object' ? record.function : record) as Record<string, unknown>;
  const name = fn.name ?? fn.tool;
  if (typeof name !== 'string' || !toolNames.includes(name)) return null;
  let input = fn.arguments ?? fn.parameters ?? fn.input ?? fn.args ?? {};
  if (typeof input === 'string') {
    try {
      input = JSON.parse(input);
    } catch {
      return null;
    }
  }
  return { name, input };
}
