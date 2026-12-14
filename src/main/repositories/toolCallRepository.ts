import type { ToolStep } from '../../shared/domain';
import type { Db } from '../db/sqlite';
import { newId, nowIso } from '../db/util';

interface ToolCallRow {
  id: string;
  run_id: string;
  iteration: number;
  name: string;
  target: string;
  status: ToolStep['status'];
  detail: string | null;
  duration_ms: number | null;
}

const toStep = (row: ToolCallRow): ToolStep => ({
  id: row.id,
  runId: row.run_id,
  iteration: row.iteration,
  name: row.name,
  target: row.target,
  status: row.status,
  detail: row.detail,
  durationMs: row.duration_ms
});

export class ToolCallRepository {
  constructor(private readonly db: Db) {}

  listByRun(runId: string): ToolStep[] {
    return this.db
      .prepare('SELECT * FROM tool_calls WHERE run_id = ? ORDER BY rowid')
      .all(runId)
      .map((row) => toStep(row as unknown as ToolCallRow));
  }

  start(input: { runId: string; iteration: number; name: string; target: string; input: unknown }): ToolStep {
    const id = newId();
    this.db
      .prepare(
        `INSERT INTO tool_calls (id, run_id, iteration, name, target, input_json, status, started_at)
         VALUES (?, ?, ?, ?, ?, ?, 'running', ?)`
      )
      .run(id, input.runId, input.iteration, input.name, input.target, safeJson(input.input), nowIso());
    return { id, runId: input.runId, iteration: input.iteration, name: input.name, target: input.target, status: 'running', detail: null, durationMs: null };
  }

  finish(step: ToolStep, outcome: { ok: boolean; detail: string | null; durationMs: number }): ToolStep {
    const status = outcome.ok ? 'ok' : 'error';
    this.db
      .prepare('UPDATE tool_calls SET status = ?, detail = ?, duration_ms = ? WHERE id = ?')
      .run(status, outcome.detail, outcome.durationMs, step.id);
    return { ...step, status, detail: outcome.detail, durationMs: outcome.durationMs };
  }
}

/** Tool inputs can hold whole files; keep the log readable and bounded. */
function safeJson(value: unknown): string {
  try {
    const text = JSON.stringify(value);
    return text.length > 20_000 ? `${text.slice(0, 20_000)}…` : text;
  } catch {
    return '"(unserializable)"';
  }
}
