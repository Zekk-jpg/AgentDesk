import { useEffect, useState, type FormEvent } from 'react';
import type { ApprovalMode, Workspace } from '../../shared/domain';
import { errorText } from './data';

type Tab = 'workspace' | 'changes' | 'tasks';

export function RightPanel({ workspace }: { workspace: Workspace }) {
  const [tab, setTab] = useState<Tab>('workspace');

  return (
    <aside className="panel" aria-label="Details">
      <div className="tabs" role="tablist">
        {(['workspace', 'changes', 'tasks'] as const).map((t) => (
          <button key={t} role="tab" aria-selected={tab === t} className={tab === t ? 'tab active' : 'tab'} onClick={() => setTab(t)}>
            {t[0]!.toUpperCase() + t.slice(1)}
          </button>
        ))}
      </div>
      <div className="panel-body">
        {tab === 'workspace' && <WorkspaceDetails key={workspace.id} workspace={workspace} />}
        {tab === 'changes' && (
          <p className="muted">Agents' file changes will appear here for review once agents can edit files.</p>
        )}
        {tab === 'tasks' && <p className="muted">The task board arrives together with multi-agent work.</p>}
      </div>
    </aside>
  );
}

const MODES: { value: ApprovalMode; label: string; help: string }[] = [
  { value: 'approval', label: 'Ask me first', help: 'Agent changes wait for your approval before touching files.' },
  { value: 'auto', label: 'Apply automatically', help: 'Agent changes are written right away; you can still undo them.' }
];

function WorkspaceDetails({ workspace }: { workspace: Workspace }) {
  const [name, setName] = useState(workspace.name);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => setName(workspace.name), [workspace.name]);

  const run = async (action: () => Promise<unknown>) => {
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(errorText(err));
    }
  };

  const saveName = (event?: FormEvent) => {
    event?.preventDefault();
    if (name.trim() !== workspace.name) void run(() => window.agentDesk.workspaces.update(workspace.id, { name }));
  };

  const remove = () => {
    const ok = window.confirm(
      `Remove "${workspace.name}" from AgentDesk?\n\nIts conversations will be deleted. The folder and its files are not touched.`
    );
    if (ok) void run(() => window.agentDesk.workspaces.remove(workspace.id));
  };

  return (
    <div className="details">
      <form onSubmit={saveName}>
        <label className="field-label" htmlFor="ws-name">
          Name
        </label>
        <input id="ws-name" value={name} onChange={(e) => setName(e.target.value)} onBlur={() => saveName()} />
      </form>

      <div>
        <span className="field-label">Folder</span>
        <p className="mono path">{workspace.rootPath}</p>
        <button className="secondary small-btn" onClick={() => void run(() => window.agentDesk.workspaces.reveal(workspace.id))}>
          Open folder
        </button>
      </div>

      <fieldset>
        <legend className="field-label">Agent changes</legend>
        {MODES.map((mode) => (
          <label key={mode.value} className="radio">
            <input
              type="radio"
              name="approval-mode"
              checked={workspace.approvalMode === mode.value}
              onChange={() => void run(() => window.agentDesk.workspaces.update(workspace.id, { approvalMode: mode.value }))}
            />
            <span>
              {mode.label}
              <small className="muted">{mode.help}</small>
            </span>
          </label>
        ))}
      </fieldset>

      {error && <p className="error small">{error}</p>}

      <button className="danger small-btn" onClick={remove}>
        Remove workspace
      </button>
    </div>
  );
}
