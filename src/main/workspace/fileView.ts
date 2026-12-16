import type { FileChangeRecord } from '../repositories/changeSetRepository';
import { isBinary, MAX_FILE_BYTES, PathError, sha256, SKIPPED_DIRS, type Sandbox } from './sandbox';

/** What a file looked like when the agent first saw it. */
interface Base {
  content: string | null;
  hash: string | null;
}

/**
 * One agent run's view of the project: the disk with the run's own changes laid on top.
 * Nothing here writes to disk; `changes()` returns what the run changed, with each file's
 * content and hash as the agent first saw it (to detect conflicts when applying).
 */
export class FileView {
  /** Pending content per path: string = new text, null = deleted. */
  private readonly overlay = new Map<string, string | null>();
  private readonly bases = new Map<string, Base>();

  /** `seed`: earlier, still unapproved changes from the same conversation. */
  constructor(
    readonly sandbox: Sandbox,
    seed: FileChangeRecord[] = []
  ) {
    for (const change of seed) {
      this.bases.set(change.path, { content: change.before, hash: change.baseHash });
      this.overlay.set(change.path, change.after);
    }
  }

  private base(rel: string): Base {
    let base = this.bases.get(rel);
    if (!base) {
      const bytes = this.sandbox.readBytes(rel);
      if (bytes && isBinary(bytes)) throw new PathError(`"${rel}" is a binary file.`);
      base = bytes ? { content: bytes.toString('utf8'), hash: sha256(bytes) } : { content: null, hash: null };
      this.bases.set(rel, base);
    }
    return base;
  }

  /** Current text of a file (with this run's changes), or null if it doesn't exist. */
  read(path: string): string | null {
    const rel = this.sandbox.normalize(path);
    if (this.overlay.has(rel)) return this.overlay.get(rel)!;
    if (this.sandbox.isDirectory(rel)) throw new PathError(`"${rel || '.'}" is a folder; use list_files.`);
    return this.base(rel).content;
  }

  exists(path: string): boolean {
    const rel = this.sandbox.normalize(path);
    if (this.overlay.has(rel)) return this.overlay.get(rel) !== null;
    return this.sandbox.isDirectory(rel) || this.base(rel).content !== null;
  }

  write(path: string, content: string): { created: boolean } {
    const rel = this.sandbox.normalize(path);
    this.sandbox.assertWritable(rel);
    this.sandbox.resolve(rel);
    if (Buffer.byteLength(content) > MAX_FILE_BYTES) throw new PathError('The content is too large (limit 1024 KB).');
    if (this.sandbox.isDirectory(rel) || this.isOverlayDir(rel)) throw new PathError(`"${rel}" is a folder.`);
    // A file can't be created where a parent path is a file.
    const parts = rel.split('/');
    for (let i = 1; i < parts.length; i++) {
      const parent = parts.slice(0, i).join('/');
      const parentContent = this.overlay.has(parent) ? this.overlay.get(parent) : undefined;
      if ((parentContent !== undefined && parentContent !== null) || (parentContent === undefined && !this.sandbox.isDirectory(parent) && this.base(parent).content !== null)) {
        throw new PathError(`"${parent}" is a file, so "${rel}" cannot be created.`);
      }
    }
    const existed = this.read(rel) !== null;
    this.overlay.set(rel, content);
    return { created: !existed };
  }

  delete(path: string): void {
    const rel = this.sandbox.normalize(path);
    this.sandbox.assertWritable(rel);
    if (this.sandbox.isDirectory(rel)) throw new PathError(`"${rel}" is a folder; only files can be deleted.`);
    if (this.read(rel) === null) throw new PathError(`"${rel}" does not exist.`);
    this.overlay.set(rel, null);
  }

  private isOverlayDir(rel: string): boolean {
    const prefix = `${rel}/`;
    for (const [p, content] of this.overlay) if (content !== null && p.startsWith(prefix)) return true;
    return false;
  }

  /**
   * Entries of a folder: names, with '/' after folders. Skipped folders (node_modules, .git,
   * ...) are listed but not walked into.
   */
  list(path: string, recursive: boolean, limit: number): { entries: string[]; truncated: boolean } {
    const start = this.sandbox.normalize(path);
    if (!this.sandbox.isDirectory(start) && !this.isOverlayDir(start)) {
      throw new PathError(this.exists(start) ? `"${start}" is a file; use read_file.` : `"${start || '.'}" does not exist.`);
    }
    const out = new Set<string>();
    const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);
    const walk = (dir: string) => {
      for (const entry of (this.sandbox.readDir(dir) ?? []).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
        if (out.size >= limit) return;
        const rel = join(dir, entry.name);
        if (entry.isDirectory()) {
          out.add(`${rel}/`);
          if (recursive && !SKIPPED_DIRS.has(entry.name)) walk(rel);
        } else if (this.overlay.get(rel) !== null) {
          out.add(rel);
        }
      }
    };
    walk(start);
    // Files this run created (and the folders that hold them).
    const prefix = start ? `${start}/` : '';
    for (const [p, content] of this.overlay) {
      if (content === null || !p.startsWith(prefix)) continue;
      const rest = p.slice(prefix.length).split('/');
      if (!recursive) out.add(rest.length > 1 ? `${prefix}${rest[0]}/` : p);
      else {
        for (let i = 1; i < rest.length; i++) out.add(`${prefix}${rest.slice(0, i).join('/')}/`);
        out.add(p);
      }
    }
    const entries = [...out].sort();
    return { entries: entries.slice(0, limit), truncated: entries.length > limit || out.size >= limit };
  }

  /** Every text file under `path` (skipping skipped folders), with this run's changes applied. */
  *files(path: string): Generator<{ path: string; content: string }> {
    const start = this.sandbox.normalize(path);
    const seen = new Set<string>();
    const fromOverlay = (rel: string) => this.overlay.get(rel);
    if (!this.sandbox.isDirectory(start) && !this.isOverlayDir(start)) {
      const content = this.read(start);
      if (content !== null) yield { path: start, content };
      return;
    }
    const stack = [start];
    while (stack.length) {
      const dir = stack.pop()!;
      for (const entry of this.sandbox.readDir(dir) ?? []) {
        const rel = dir ? `${dir}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (!SKIPPED_DIRS.has(entry.name)) stack.push(rel);
          continue;
        }
        seen.add(rel);
        const overlaid = fromOverlay(rel);
        if (overlaid === null) continue;
        if (overlaid !== undefined) {
          yield { path: rel, content: overlaid };
          continue;
        }
        let bytes: Buffer | null;
        try {
          bytes = this.sandbox.readBytes(rel);
        } catch {
          continue; // too large or unreadable: skip
        }
        if (bytes && !isBinary(bytes)) yield { path: rel, content: bytes.toString('utf8') };
      }
    }
    const prefix = start ? `${start}/` : '';
    for (const [p, content] of this.overlay) {
      if (content !== null && !seen.has(p) && p.startsWith(prefix)) yield { path: p, content };
    }
  }

  /**
   * Forgets what unchanged files looked like, so they are read from disk again (a command may
   * have changed them). Files this run changed keep their original state, to detect conflicts.
   */
  forgetUnchanged(): void {
    for (const path of [...this.bases.keys()]) if (!this.overlay.has(path)) this.bases.delete(path);
  }

  /** The run's net changes (files changed back to their original text are left out). */
  changes(): FileChangeRecord[] {
    const out: FileChangeRecord[] = [];
    for (const [path, after] of this.overlay) {
      const base = this.bases.get(path) ?? this.base(path);
      if (base.content === after) continue;
      out.push({ path, before: base.content, after, baseHash: base.hash, appliedHash: null });
    }
    return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }
}
