import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** A path the agent asked for that it may not use; the message is shown to the agent. */
export class PathError extends Error {}

/** Folders that are listed but never walked into or searched (dependencies, build output, VCS). */
export const SKIPPED_DIRS = new Set([
  '.git',
  'node_modules',
  'out',
  'dist',
  'build',
  'coverage',
  '.next',
  '.venv',
  'venv',
  '__pycache__',
  'target',
  '.idea',
  '.vs'
]);

export const MAX_FILE_BYTES = 1024 * 1024;

export function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/** True if `child` is `parent` or inside it. */
function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** The nearest existing ancestor of `abs` (itself if it exists), resolved through symlinks. */
function realExisting(abs: string): string {
  let current = abs;
  const rest: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(current), ...rest.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return abs;
      rest.push(path.basename(current));
      current = parent;
    }
  }
}

/**
 * Confines agent-supplied paths to a workspace root. Paths are relative, use '/' and may not
 * leave the root: not with '..', not as absolute paths and not through a symlink.
 */
export class Sandbox {
  readonly root: string;
  private readonly realRoot: string;

  constructor(root: string) {
    this.root = path.resolve(root);
    this.realRoot = realExisting(this.root);
  }

  /** Normalizes an agent path to 'dir/file.ts' form; '' is the root. */
  normalize(input: string): string {
    const raw = input.trim().replace(/\\/g, '/');
    if (raw.includes('\0')) throw new PathError('Invalid path.');
    if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw) || raw.startsWith('~')) {
      throw new PathError(`Use a path relative to the project root, not "${input}".`);
    }
    const parts: string[] = [];
    for (const part of raw.split('/')) {
      if (part === '' || part === '.') continue;
      if (part === '..') {
        if (parts.length === 0) throw new PathError(`"${input}" is outside the project.`);
        parts.pop();
      } else parts.push(part);
    }
    return parts.join('/');
  }

  /** Absolute path for a normalized relative path, after checking symlinks stay inside. */
  resolve(rel: string): string {
    const abs = path.join(this.root, ...rel.split('/').filter(Boolean));
    if (!isInside(this.root, abs) || !isInside(this.realRoot, realExisting(abs))) {
      throw new PathError(`"${rel}" is outside the project.`);
    }
    return abs;
  }

  /** Throws if agents may not write there (the version-control folder). */
  assertWritable(rel: string): void {
    if (!rel) throw new PathError('That is the project folder itself, not a file.');
    // Any case, on every system: Git treats ".GIT" as ".git" too, and a project can move
    // between case-sensitive and case-insensitive file systems.
    if (rel.split('/').some((part) => part.toLowerCase() === '.git')) throw new PathError('Files inside .git cannot be changed.');
  }

  /** The file's bytes, or null if there is no file there. Directories and huge files throw. */
  readBytes(rel: string): Buffer | null {
    const abs = this.resolve(rel);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(abs);
    } catch {
      return null;
    }
    if (stat.isDirectory()) throw new PathError(`"${rel}" is a folder.`);
    if (stat.size > MAX_FILE_BYTES) throw new PathError(`"${rel}" is too large (${Math.round(stat.size / 1024)} KB; limit 1024 KB).`);
    return fs.readFileSync(abs);
  }

  isDirectory(rel: string): boolean {
    try {
      return fs.statSync(this.resolve(rel)).isDirectory();
    } catch {
      return false;
    }
  }

  /** Directory entries (names), or null if it is not a directory. */
  readDir(rel: string): fs.Dirent[] | null {
    try {
      return fs.readdirSync(this.resolve(rel), { withFileTypes: true });
    } catch {
      return null;
    }
  }

  /** Hash of the file's current bytes, or null if it does not exist. */
  hashOnDisk(rel: string): string | null {
    const abs = this.resolve(rel);
    try {
      return sha256(fs.readFileSync(abs));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  /** Writes atomically (temp file + rename), creating folders as needed. */
  write(rel: string, content: string): void {
    this.assertWritable(rel);
    const abs = this.resolve(rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    // Re-check now that the folders exist (a folder could be a symlink).
    this.resolve(rel);
    const tmp = `${abs}.agentdesk-${process.pid}-${Date.now()}.tmp`;
    fs.writeFileSync(tmp, content);
    try {
      fs.renameSync(tmp, abs);
    } catch (error) {
      fs.rmSync(tmp, { force: true });
      throw error;
    }
  }

  remove(rel: string): void {
    this.assertWritable(rel);
    fs.rmSync(this.resolve(rel), { force: true });
  }
}

/** Heuristic used by editors: a NUL byte in the first 8 KB means binary. */
export function isBinary(bytes: Buffer): boolean {
  return bytes.subarray(0, 8192).includes(0);
}
