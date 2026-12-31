import { useState } from 'react';
import type { GitChange, GitCommitResult, GitFile, GitStatus, GitSyncResult } from '../../shared/domain';
import { errorText, useGitStatus } from './data';
import { known, rich, t, type Label } from './i18n';

const CHANGE_LABEL: Record<GitChange, Label> = {
  added: 'added',
  modified: 'changed',
  deleted: 'deleted',
  renamed: 'renamed',
  untracked: 'new',
  conflicted: 'conflict'
};

const files = (n: number) => t(n === 1 ? '{n} file' : '{n} files', { n });

function branchLabel(status: Extract<GitStatus, { state: 'repo' }>): string {
  if (!status.branch) return status.head ? t('detached at {commit}', { commit: status.head }) : t('no branch');
  return status.head ? status.branch : t('{branch} (no commits yet)', { branch: status.branch });
}

/** The workspace's branch and uncommitted files, with a form to commit them. */
export function GitBar({ workspaceId }: { workspaceId: string }) {
  const status = useGitStatus(workspaceId);
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState<GitCommitResult | null>(null);

  if (status.isError) return <p className="error small">{errorText(status.error)}</p>;
  const data = status.data;
  if (!data) return null;
  if (data.state === 'unavailable') return <p className="git-bar muted small">Git: {known(data.reason)}</p>;
  if (data.state === 'not-repo') return <p className="git-bar muted small">{t('This folder is not in a Git repository.')}</p>;

  const count = data.files.length;
  return (
    <section className="git-bar" aria-label="Git">
      <div className="git-head">
        <span className="git-branch mono" title={t('Current branch')}>
          {branchLabel(data)}
        </span>
        {data.upstream && (data.ahead > 0 || data.behind > 0) && (
          <span className="small muted" title={t('Compared with {branch}', { branch: data.upstream })}>
            {data.ahead > 0 && `↑${data.ahead}`} {data.behind > 0 && `↓${data.behind}`}
          </span>
        )}
        <span className="small muted git-count">
          {count === 0 ? t('Nothing to commit') : t('{files} not committed', { files: `${files(count)}${data.truncated ? '+' : ''}` })}
        </span>
        {count > 0 && !open && (
          <button
            className="secondary small-btn"
            onClick={() => {
              setDone(null);
              setOpen(true);
            }}
          >
            {t('Commit…')}
          </button>
        )}
      </div>
      {done && !open && (
        <p className="small git-done">
          {rich('Committed {files} as {commit}.', { files: files(done.files), commit: <span className="mono">{done.hash}</span> })}
        </p>
      )}
      <GitSync workspaceId={workspaceId} status={data} />
      {open && (
        <CommitForm
          workspaceId={workspaceId}
          files={data.files}
          initialMessage=""
          onDone={(result) => {
            setOpen(false);
            setDone(result);
          }}
          onCancel={() => setOpen(false)}
        />
      )}
    </section>
  );
}

type SyncAction = 'fetch' | 'pull' | 'push';

const SYNC_BUSY: Record<SyncAction, Label> = { fetch: 'Fetching…', pull: 'Pulling…', push: 'Pushing…' };

const commits = (n: number) => t(n === 1 ? '{n} commit' : '{n} commits', { n });

/** Fetch, Pull and Push, with what the last one did. Credentials come from the user's git setup. */
function GitSync({ workspaceId, status }: { workspaceId: string; status: Extract<GitStatus, { state: 'repo' }> }) {
  const [busy, setBusy] = useState<SyncAction | null>(null);
  const [result, setResult] = useState<GitSyncResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (status.remotes.length === 0) return null;
  const canPush = status.branch !== null && status.head !== null && (status.upstream ? status.ahead > 0 : true);
  const canPull = status.branch !== null && status.upstream !== null && status.behind > 0;

  const run = async (action: SyncAction) => {
    setBusy(action);
    setResult(null);
    setError(null);
    try {
      setResult(await window.agentDesk.git[action](workspaceId));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="git-sync">
      <div className="git-sync-actions">
        <button className="secondary small-btn" disabled={busy !== null} onClick={() => void run('fetch')} title={t('Get new commits from the remote without changing any file')}>
          {t(busy === 'fetch' ? SYNC_BUSY.fetch : 'Fetch')}
        </button>
        {canPull && (
          <button className="secondary small-btn" disabled={busy !== null} onClick={() => void run('pull')}>
            {busy === 'pull' ? t(SYNC_BUSY.pull) : t('Pull {commits}', { commits: commits(status.behind) })}
          </button>
        )}
        {canPush && (
          <button className="secondary small-btn" disabled={busy !== null} onClick={() => void run('push')}>
            {busy === 'push' ? t(SYNC_BUSY.push) : status.upstream ? t('Push {commits}', { commits: commits(status.ahead) }) : t('Publish branch')}
          </button>
        )}
      </div>
      {result && <p className="small git-done">{result.message}</p>}
      {error && <p className="error small git-error">{error}</p>}
    </div>
  );
}

/** Commits an applied change set's files, from its card. */
export function CommitChangeSet({ workspaceId, changeSetId, paths, agentName }: { workspaceId: string; changeSetId: string; paths: string[]; agentName: string | null }) {
  const status = useGitStatus(workspaceId);
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState<GitCommitResult | null>(null);

  if (status.data?.state !== 'repo') return null;
  const wanted = new Set(paths);
  const changed = status.data.files.filter((f) => wanted.has(f.path));
  if (done && !open) {
    return (
      <p className="small git-done">
        {rich('Committed {files} as {commit}.', { files: files(done.files), commit: <span className="mono">{done.hash}</span> })}
      </p>
    );
  }
  if (changed.length === 0) return null;
  if (!open) {
    return (
      <button className="secondary small-btn" onClick={() => setOpen(true)}>
        {t('Commit…')}
      </button>
    );
  }
  return (
    <CommitForm
      workspaceId={workspaceId}
      changeSetId={changeSetId}
      files={changed}
      initialMessage={agentName ? `Changes by @${agentName}` : ''}
      onDone={(result) => {
        setOpen(false);
        setDone(result);
      }}
      onCancel={() => setOpen(false)}
    />
  );
}

function CommitForm({
  workspaceId,
  changeSetId,
  files: list,
  initialMessage,
  onDone,
  onCancel
}: {
  workspaceId: string;
  changeSetId?: string;
  files: GitFile[];
  initialMessage: string;
  onDone(result: GitCommitResult): void;
  onCancel(): void;
}) {
  const committable = list.filter((f) => f.change !== 'conflicted');
  const [chosen, setChosen] = useState(() => new Set(committable.map((f) => f.path)));
  const [message, setMessage] = useState(initialMessage);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const toggle = (path: string) =>
    setChosen((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  const allChosen = chosen.size === committable.length;

  const commit = async () => {
    setBusy(true);
    setError(null);
    try {
      onDone(await window.agentDesk.git.commit(workspaceId, { message, paths: [...chosen], changeSetId }));
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  return (
    <form
      className="commit-form"
      onSubmit={(e) => {
        e.preventDefault();
        void commit();
      }}
    >
      {committable.length > 1 && (
        <button type="button" className="link-btn small" onClick={() => setChosen(new Set(allChosen ? [] : committable.map((f) => f.path)))}>
          {allChosen ? t('Select none') : t('Select all')}
        </button>
      )}
      <ul className="git-files">
        {list.map((file) => (
          <li key={file.path}>
            <label className="check small">
              <input
                type="checkbox"
                checked={chosen.has(file.path)}
                disabled={busy || file.change === 'conflicted'}
                onChange={() => toggle(file.path)}
              />
              <span className={`git-change git-${file.change}`}>{t(CHANGE_LABEL[file.change])}</span>
              <span className="mono git-path" title={file.from ? `${file.from} → ${file.path}` : file.path}>
                {file.path}
              </span>
            </label>
          </li>
        ))}
      </ul>
      <textarea
        aria-label={t('Commit message')}
        placeholder={t('Commit message')}
        rows={3}
        value={message}
        disabled={busy}
        onChange={(e) => setMessage(e.target.value)}
      />
      <p className="muted small">{t("Only the files ticked are committed; anything else you staged stays staged. The repository's hooks run as usual.")}</p>
      <div className="commit-actions">
        <button type="submit" className="small-btn" disabled={busy || chosen.size === 0 || !message.trim()}>
          {busy ? t('Committing…') : t('Commit {files}', { files: files(chosen.size) })}
        </button>
        <button type="button" className="secondary small-btn" disabled={busy} onClick={onCancel}>
          {t('Cancel')}
        </button>
      </div>
      {error && <p className="error small git-error">{error}</p>}
    </form>
  );
}
