import { useState } from 'react';
import type { AuditCategory, AuditEvent } from '../../shared/domain';
import { errorText, useAudit } from './data';
import { locale, t, type Label } from './i18n';

const CATEGORY_LABEL: Record<AuditCategory, Label> = {
  commands: 'Commands',
  changes: 'File changes',
  git: 'Git',
  workspaces: 'Workspaces',
  agents: 'Agents',
  providers: 'Providers'
};

/**
 * The activity log: commands run, changes applied and settings changed, newest first.
 * With a workspace, only what happened in it; without, everything (with workspace names).
 */
export function ActivityLog({ workspaceId, categories }: { workspaceId: string | null; categories: AuditCategory[] }) {
  const [category, setCategory] = useState<AuditCategory | null>(null);
  const query = useAudit(workspaceId, category);
  const events = query.data?.pages.flatMap((p) => p.events) ?? [];

  return (
    <div className="activity-log">
      <div className="activity-filter">
        <label className="small muted" htmlFor={`activity-filter-${workspaceId ?? 'all'}`}>
          {t('Show')}
        </label>
        <select
          id={`activity-filter-${workspaceId ?? 'all'}`}
          value={category ?? ''}
          onChange={(e) => setCategory((e.target.value || null) as AuditCategory | null)}
        >
          <option value="">{t('Everything')}</option>
          {categories.map((c) => (
            <option key={c} value={c}>
              {t(CATEGORY_LABEL[c])}
            </option>
          ))}
        </select>
      </div>
      {query.isError && <p className="error small">{errorText(query.error)}</p>}
      {query.isSuccess && events.length === 0 && <p className="muted small">{t('Nothing here yet.')}</p>}
      <ol className="activity-list">
        {events.map((event) => (
          <ActivityItem key={event.id} event={event} showWorkspace={workspaceId === null} />
        ))}
      </ol>
      {query.hasNextPage && (
        <button className="secondary small-btn" disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
          {query.isFetchingNextPage ? t('Loading…') : t('Show older')}
        </button>
      )}
    </div>
  );
}

function ActivityItem({ event, showWorkspace }: { event: AuditEvent; showWorkspace: boolean }) {
  const time = new Date(event.createdAt);
  return (
    <li className={`activity-item activity-${event.category}`}>
      <div className="activity-meta small muted">
        <time dateTime={event.createdAt} title={time.toLocaleString(locale(), { dateStyle: 'full', timeStyle: 'long' })}>
          {time.toLocaleString(locale(), { dateStyle: 'medium', timeStyle: 'short' })}
        </time>
        {showWorkspace && event.workspaceName && <span> · {event.workspaceName}</span>}
        {event.actor === 'app' && <span className="activity-tag">{t('automatic')}</span>}
      </div>
      <p className="activity-summary">{event.summary}</p>
      {event.detail && <pre className="activity-detail">{event.detail}</pre>}
    </li>
  );
}
