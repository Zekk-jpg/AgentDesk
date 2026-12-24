import type { ProviderKind, TokenUsage, WorkspaceUsage } from '../../shared/domain';
import { runNamed, type Db } from '../db/sqlite';
import { newId, nowIso } from '../db/util';

export type RunStatus = 'running' | 'complete' | 'error' | 'cancelled';

export class RunRepository {
  constructor(private readonly db: Db) {}

  create(input: {
    conversationId: string;
    agentId: string;
    triggerMessageId: string;
    providerKind: ProviderKind | null;
    model: string;
    depth: number;
    rootMessageId: string;
  }): string {
    const id = newId();
    runNamed(
      this.db,
      `INSERT INTO agent_runs (id, conversation_id, agent_id, trigger_message_id, provider_kind, model, status, started_at, depth, root_message_id)
       VALUES (@id, @conversationId, @agentId, @triggerMessageId, @providerKind, @model, 'running', @startedAt, @depth, @rootMessageId)`,
      { ...input, id, startedAt: nowIso() }
    );
    return id;
  }

  finish(id: string, outcome: { status: Exclude<RunStatus, 'running'>; error?: string | null; usage?: TokenUsage | null }): void {
    runNamed(
      this.db,
      `UPDATE agent_runs SET status = @status, error = @error, input_tokens = @inputTokens,
         output_tokens = @outputTokens, finished_at = @finishedAt WHERE id = @id`,
      {
        id,
        status: outcome.status,
        error: outcome.error ?? null,
        inputTokens: outcome.usage?.inputTokens ?? null,
        outputTokens: outcome.usage?.outputTokens ?? null,
        finishedAt: nowIso()
      }
    );
  }

  /**
   * Tokens used by everything the request before this one led to, in any department; null if
   * the conversation had none. A request is a person's message.
   */
  previousRequestTokens(conversationId: string, rootMessageId: string): number | null {
    const row = this.db
      .prepare(
        `SELECT SUM(COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0)) AS n FROM agent_runs WHERE root_message_id = (
           SELECT root_message_id FROM agent_runs WHERE conversation_id = ? AND root_message_id <> ? ORDER BY rowid DESC LIMIT 1
         )`
      )
      .get(conversationId, rootMessageId);
    return row?.n == null ? null : Number(row.n);
  }

  /** What a workspace's departments used since the given times. */
  usage(workspaceId: string, since: { today: string; week: string }): WorkspaceUsage {
    const rows = this.db
      .prepare(
        `SELECT c.id, c.title,
                SUM(COALESCE(r.input_tokens, 0)) AS week_in, SUM(COALESCE(r.output_tokens, 0)) AS week_out,
                SUM(CASE WHEN r.started_at >= ? THEN COALESCE(r.input_tokens, 0) ELSE 0 END) AS today_in,
                SUM(CASE WHEN r.started_at >= ? THEN COALESCE(r.output_tokens, 0) ELSE 0 END) AS today_out
         FROM agent_runs r JOIN conversations c ON c.id = r.conversation_id
         WHERE c.workspace_id = ? AND r.started_at >= ? GROUP BY c.id`
      )
      .all(since.today, since.today, workspaceId, since.week)
      .map((r) => ({
        conversationId: String(r.id),
        title: String(r.title),
        usage: { inputTokens: Number(r.week_in), outputTokens: Number(r.week_out) },
        today: { inputTokens: Number(r.today_in), outputTokens: Number(r.today_out) }
      }));
    const total = (list: TokenUsage[]): TokenUsage => ({
      inputTokens: list.reduce((n, u) => n + u.inputTokens, 0),
      outputTokens: list.reduce((n, u) => n + u.outputTokens, 0)
    });
    const size = (u: TokenUsage) => u.inputTokens + u.outputTokens;
    return {
      today: total(rows.map((r) => r.today)),
      week: total(rows.map((r) => r.usage)),
      departments: rows
        .filter((r) => size(r.usage) > 0)
        .sort((a, b) => size(b.usage) - size(a.usage))
        .map(({ conversationId, title, usage }) => ({ conversationId, title, usage }))
    };
  }

  setChangeSet(runId: string, changeSetId: string | null): void {
    this.db.prepare('UPDATE agent_runs SET change_set_id = ? WHERE id = ?').run(changeSetId, runId);
  }

  /**
   * Marks runs left 'running' by a previous session (the app quit or crashed mid-reply) and
   * their messages as failed, so no conversation stays stuck on a reply that will never come.
   */
  failInterrupted(reason: string): number {
    const now = nowIso();
    this.db
      .prepare(`UPDATE messages SET status = 'error', error = ? WHERE status = 'streaming'`)
      .run(reason);
    this.db.prepare(`UPDATE tool_calls SET status = 'error', detail = ? WHERE status = 'running'`).run(reason);
    const result = this.db
      .prepare(`UPDATE agent_runs SET status = 'error', error = ?, finished_at = ? WHERE status = 'running'`)
      .run(reason, now);
    return Number(result.changes);
  }
}
