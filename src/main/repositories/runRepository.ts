import type { ProviderKind, TokenUsage } from '../../shared/domain';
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
  }): string {
    const id = newId();
    runNamed(
      this.db,
      `INSERT INTO agent_runs (id, conversation_id, agent_id, trigger_message_id, provider_kind, model, status, started_at)
       VALUES (@id, @conversationId, @agentId, @triggerMessageId, @providerKind, @model, 'running', @startedAt)`,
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
