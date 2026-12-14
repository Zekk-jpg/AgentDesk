import { z } from 'zod';
import type { ToolAccess } from '../../shared/domain';
import type { ToolSpec } from '../providers';
import type { FileView } from '../workspace/fileView';
import { PathError } from '../workspace/sandbox';

/** A tool's answer to the model. `summary` is a one-liner for the UI. */
export interface ToolOutcome {
  ok: boolean;
  content: string;
  summary: string;
}

interface ToolDef<S extends z.ZodType> {
  name: string;
  description: string;
  schema: S;
  writes: boolean;
  /** What the call is about, for the UI ("src/app.ts", "\"TODO\" in src"). */
  target(input: z.infer<S>): string;
  run(view: FileView, input: z.infer<S>): ToolOutcome;
}

const define = <S extends z.ZodType>(def: ToolDef<S>) => def;

const MAX_LIST = 500;
const MAX_READ_LINES = 2000;
const MAX_READ_CHARS = 200_000;
const MAX_MATCHES = 200;
const MAX_LINE = 300;

const path = z.string().describe('Path relative to the project root, using "/".');

const ok = (content: string, summary: string): ToolOutcome => ({ ok: true, content, summary });

const listFiles = define({
  name: 'list_files',
  description:
    'List files and folders (folders end with "/"). Dependency and build folders such as node_modules are listed but not expanded.',
  schema: z.object({
    path: path.default('.').describe('Folder to list; "." for the project root.'),
    recursive: z.boolean().default(false).describe('Also list everything below, up to 500 entries.')
  }),
  writes: false,
  target: (i) => `${i.path}${i.recursive ? ' (recursive)' : ''}`,
  run(view, input) {
    const { entries, truncated } = view.list(input.path, input.recursive, MAX_LIST);
    if (entries.length === 0) return ok('(empty folder)', 'empty');
    const note = truncated ? `\n(only the first ${MAX_LIST} entries are shown; list a subfolder for more)` : '';
    return ok(entries.join('\n') + note, `${entries.length} entries`);
  }
});

const readFile = define({
  name: 'read_file',
  description: 'Read a text file. Long files can be read in parts with start_line and line_count.',
  schema: z.object({
    path,
    start_line: z.number().int().min(1).default(1).describe('First line to return (1-based).'),
    line_count: z.number().int().min(1).max(MAX_READ_LINES).default(MAX_READ_LINES)
  }),
  writes: false,
  target: (i) => (i.start_line > 1 ? `${i.path}:${i.start_line}` : i.path),
  run(view, input) {
    const content = view.read(input.path);
    if (content === null) throw new PathError(`"${input.path}" does not exist.`);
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
    return ok(part + note, `${lines.length} lines`);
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
  writes: false,
  target: (i) => `"${i.query}"${i.path && i.path !== '.' ? ` in ${i.path}` : ''}`,
  run(view, input) {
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
    outer: for (const file of view.files(input.path)) {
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
  writes: true,
  target: (i) => i.path,
  run(view, input) {
    const { created } = view.write(input.path, input.content);
    const lines = input.content.split('\n').length;
    return ok(`${created ? 'Created' : 'Replaced'} ${input.path} (${lines} lines).`, `${created ? 'created' : 'replaced'}, ${lines} lines`);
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
  writes: true,
  target: (i) => i.path,
  run(view, input) {
    const content = view.read(input.path);
    if (content === null) throw new PathError(`"${input.path}" does not exist; use write_file to create it.`);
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
    return ok(`Edited ${input.path} (${count} replacement${count === 1 ? '' : 's'}).`, `${count} replacement${count === 1 ? '' : 's'}`);
  }
});

const deleteFile = define({
  name: 'delete_file',
  description: 'Delete a file (not a folder).',
  schema: z.object({ path }),
  writes: true,
  target: (i) => i.path,
  run(view, input) {
    view.delete(input.path);
    return ok(`Deleted ${input.path}.`, 'deleted');
  }
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const ALL: ToolDef<any>[] = [listFiles, readFile, searchFiles, writeFile, editFile, deleteFile];

export function toolsFor(access: ToolAccess): ToolDef<z.ZodType>[] {
  if (access === 'none') return [];
  return ALL.filter((t) => access === 'write' || !t.writes);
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
  /** Runs the call; never throws. */
  run(): ToolOutcome;
}

/** Validates a call's input. Problems become error results the model can correct. */
export function prepareCall(tools: ToolDef<z.ZodType>[], view: FileView, name: string, input: unknown): PreparedCall {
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
        return tool.run(view, parsed.data);
      } catch (error) {
        if (error instanceof PathError) return { ok: false, content: error.message, summary: error.message };
        const message = error instanceof Error ? error.message : String(error);
        return { ok: false, content: `The tool failed: ${message}`, summary: message };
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
