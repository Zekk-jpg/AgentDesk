import { useEffect, useMemo, useRef, useState } from 'react';
import type { ApplyResult, ChangeSet, ChangeSetDetail, ChangeSetStatus, Conflict, FileChangeKind, Workspace } from '../../shared/domain';
import { errorText, useChangeSet, useChangeSets, useConversations } from './data';
import { countChanges, diffLines, toHunks, type DiffLine } from '../../shared/diff';
import { CommitChangeSet, GitBar } from './GitPanel';
import { known, locale, t, type Label } from './i18n';

const STATUS_LABEL: Record<ChangeSetStatus, Label> = {
  pending: 'Waiting for review',
  applied: 'Applied',
  rejected: 'Rejected',
  reverted: 'Reverted'
};

const KIND_LABEL: Record<FileChangeKind, Label> = { create: 'new', modify: 'changed', delete: 'deleted' };

export function ChangesPanel({
  workspace,
  openId,
  onOpen
}: {
  workspace: Workspace;
  openId: string | null;
  onOpen(id: string | null): void;
}) {
  const sets = useChangeSets(workspace.id);
  const conversations = useConversations(workspace.id);
  const titleOf = (id: string | null) => conversations.data?.find((c) => c.id === id)?.title;

  if (sets.isError) return <p className="error">{errorText(sets.error)}</p>;
  if (!sets.data) return null;
  if (sets.data.length === 0) {
    return (
      <>
        <GitBar workspaceId={workspace.id} />
        <p className="muted">
          {workspace.approvalMode === 'approval'
            ? t('No changes yet. When an agent edits files, its changes appear here for you to review before anything is written.')
            : t('No changes yet. When an agent edits files, its changes appear here for you to review.')}
        </p>
      </>
    );
  }
  return (
    <div className="change-sets">
      <GitBar workspaceId={workspace.id} />
      {sets.data.map((set) => (
        <ChangeSetCard
          key={set.id}
          set={set}
          conversationTitle={titleOf(set.conversationId)}
          open={openId === set.id}
          onToggle={() => onOpen(openId === set.id ? null : set.id)}
        />
      ))}
    </div>
  );
}

function ChangeSetCard({
  set,
  conversationTitle,
  open,
  onToggle
}: {
  set: ChangeSet;
  conversationTitle: string | undefined;
  open: boolean;
  onToggle(): void;
}) {
  const card = useRef<HTMLElement>(null);
  useEffect(() => {
    if (open) card.current?.scrollIntoView({ block: 'nearest' });
  }, [open]);

  const when = new Date(set.updatedAt).toLocaleString(locale(), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  return (
    <section className={`cs cs-${set.status}`} ref={card}>
      <button className="cs-head" onClick={onToggle} aria-expanded={open}>
        <span className="chevron">{open ? '▾' : '▸'}</span>
        <span className="cs-title">
          <span className={`cs-status cs-status-${set.status}`}>{t(STATUS_LABEL[set.status])}</span>
          <span className="muted small">
            {set.agentName ? `@${set.agentName}` : t('agent')}
            {conversationTitle ? ` ${t('in #{department}', { department: conversationTitle })}` : ''} · {when}
          </span>
          <span className="small">
            {t(set.files.length === 1 ? '{n} file' : '{n} files', { n: set.files.length })}: {set.files.slice(0, 3).map((f) => f.path.split('/').pop()).join(', ')}
            {set.files.length > 3 ? ', …' : ''}
          </span>
        </span>
      </button>
      {set.note && <p className="small cs-note">{set.note}</p>}
      {open && <ChangeSetBody id={set.id} />}
    </section>
  );
}

function ChangeSetBody({ id }: { id: string }) {
  const detail = useChangeSet(id);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conflicts, setConflicts] = useState<{ action: 'apply' | 'revert'; list: Conflict[] } | null>(null);

  const act = async (action: 'apply' | 'revert' | 'reject', force = false) => {
    setBusy(true);
    setError(null);
    try {
      if (action === 'reject') {
        await window.agentDesk.changeSets.reject(id);
        setConflicts(null);
      } else {
        const result: ApplyResult =
          action === 'apply'
            ? await window.agentDesk.changeSets.apply(id, { force })
            : await window.agentDesk.changeSets.revert(id, { force });
        setConflicts(result.ok ? null : { action, list: result.conflicts });
      }
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const forceIt = (action: 'apply' | 'revert') => {
    const question =
      action === 'apply'
        ? t('Overwrite the files listed and apply these changes? Edits made to them since will be lost.')
        : t('Overwrite the files listed and put the files back as they were? Edits made to them since will be lost.');
    if (window.confirm(question)) void act(action, true);
  };

  if (detail.isError) return <p className="error small">{errorText(detail.error)}</p>;
  if (!detail.data) return <p className="muted small">{t('Loading…')}</p>;
  const set = detail.data;

  return (
    <div className="cs-body">
      <div className="cs-actions">
        {set.status === 'pending' && (
          <>
            <button className="small-btn" disabled={busy} onClick={() => void act('apply')}>
              {t('Apply')}
            </button>
            <button className="secondary small-btn" disabled={busy} onClick={() => void act('reject')}>
              {t('Reject')}
            </button>
          </>
        )}
        {set.status === 'applied' && (
          <>
            <button className="secondary small-btn" disabled={busy} onClick={() => void act('revert')}>
              {t('Revert')}
            </button>
            <CommitChangeSet workspaceId={set.workspaceId} changeSetId={set.id} paths={set.files.map((f) => f.path)} agentName={set.agentName} />
          </>
        )}
      </div>
      {error && <p className="error small">{error}</p>}
      {conflicts && (
        <div className="cs-conflicts" role="alert">
          <p className="small">
            {conflicts.action === 'apply'
              ? t('Nothing was written: these files changed on disk after the agent read them.')
              : t('Nothing was changed: these files were edited after the changes were applied.')}
          </p>
          <ul className="small">
            {conflicts.list.map((c) => (
              <li key={c.path}>
                <span className="mono">{c.path}</span> — {known(c.reason)}
              </li>
            ))}
          </ul>
          <button className="danger small-btn" disabled={busy} onClick={() => forceIt(conflicts.action)}>
            {conflicts.action === 'apply' ? t('Apply anyway') : t('Revert anyway')}
          </button>
        </div>
      )}
      {set.files.map((file) => (
        <FileDiff key={file.path} file={file} />
      ))}
    </div>
  );
}

const MAX_SHOWN_LINES = 400;

function FileDiff({ file }: { file: ChangeSetDetail['files'][number] }) {
  const [open, setOpen] = useState(true);
  const [showAll, setShowAll] = useState(false);
  const lines = useMemo(() => diffLines(file.before, file.after), [file.before, file.after]);
  const hunks = useMemo(() => toHunks(lines), [lines]);
  const { added, removed } = countChanges(lines);
  let budget = showAll ? Infinity : MAX_SHOWN_LINES;

  return (
    <div className="file-diff">
      <button className="file-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className="chevron">{open ? '▾' : '▸'}</span>
        <span className="mono file-path">{file.path}</span>
        <span className={`file-kind file-kind-${file.kind}`}>{t(KIND_LABEL[file.kind])}</span>
        <span className="small diff-add">+{added}</span>
        <span className="small diff-del">−{removed}</span>
      </button>
      {open && (
        <div className="diff" role="table" aria-label={t('Changes to {file}', { file: file.path })}>
          {hunks.length === 0 && <p className="muted small diff-empty">{file.kind === 'create' ? t('Empty file.') : t('No visible changes.')}</p>}
          {hunks.map((hunk, i) => {
            if (budget <= 0) return null;
            const shown = hunk.lines.slice(0, budget);
            budget -= shown.length;
            return (
              <div className="hunk" key={i}>
                {i > 0 && <div className="hunk-gap" aria-hidden="true">⋯</div>}
                {shown.map((line, j) => (
                  <DiffRow key={j} line={line} />
                ))}
              </div>
            );
          })}
          {budget <= 0 && !showAll && (
            <button className="secondary small-btn diff-more" onClick={() => setShowAll(true)}>
              {t('Show the whole diff ({n} changed lines)', { n: lines.filter((l) => l.kind !== ' ').length })}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function DiffRow({ line }: { line: DiffLine }) {
  const cls = line.kind === '+' ? 'add' : line.kind === '-' ? 'del' : 'ctx';
  return (
    <div className={`diff-row diff-${cls}`} role="row">
      <span className="ln" role="cell">
        {line.oldLine ?? ''}
      </span>
      <span className="ln" role="cell">
        {line.newLine ?? ''}
      </span>
      <span className="code" role="cell">
        <span className="sign" aria-label={cls === 'add' ? t('added') : cls === 'del' ? t('removed') : undefined}>
          {line.kind === ' ' ? ' ' : line.kind === '-' ? '−' : '+'}
        </span>
        {line.text}
      </span>
    </div>
  );
}
