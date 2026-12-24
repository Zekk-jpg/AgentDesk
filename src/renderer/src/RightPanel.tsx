import { useEffect, useState, type FormEvent } from 'react';
import type { ApprovalMode, CommandRule, Workspace } from '../../shared/domain';
import { ActivityLog } from './ActivityLog';
import { ChangesPanel } from './ChangesPanel';
import { errorText, useChangeSets, useCommandRules, useTasks } from './data';
import { WorkspaceProviders } from './ProvidersSettings';
import { CompanyRules, TokenUse } from './CompanyRules';
import { TasksPanel } from './TasksPanel';

export type PanelTab = 'workspace' | 'changes' | 'tasks' | 'activity';

export function RightPanel({
  workspace,
  conversationId,
  tab,
  onTab,
  openChangeSetId,
  onOpenChangeSet,
  onOpenConversation
}: {
  workspace: Workspace;
  conversationId: string | null;
  tab: PanelTab;
  onTab(tab: PanelTab): void;
  openChangeSetId: string | null;
  onOpenChangeSet(id: string | null): void;
  onOpenConversation(id: string): void;
}) {
  const sets = useChangeSets(workspace.id);
  const pending = sets.data?.filter((s) => s.status === 'pending').length ?? 0;
  const open = useTasks(workspace.id).data?.filter((t) => t.status !== 'done').length ?? 0;

  return (
    <aside className="panel" aria-label="Details">
      <div className="tabs" role="tablist">
        {(['workspace', 'changes', 'tasks', 'activity'] as const).map((t) => (
          <button key={t} role="tab" aria-selected={tab === t} className={tab === t ? 'tab active' : 'tab'} onClick={() => onTab(t)}>
            {t[0]!.toUpperCase() + t.slice(1)}
            {t === 'changes' && pending > 0 && (
              <span className="count" aria-label={`${pending} waiting for review`}>
                {pending}
              </span>
            )}
            {t === 'tasks' && open > 0 && (
              <span className="count count-quiet" aria-label={`${open} open`}>
                {open}
              </span>
            )}
          </button>
        ))}
      </div>
      <div className="panel-body">
        {tab === 'workspace' && <WorkspaceDetails key={workspace.id} workspace={workspace} />}
        {tab === 'changes' && <ChangesPanel workspace={workspace} openId={openChangeSetId} onOpen={onOpenChangeSet} />}
        {tab === 'tasks' && <TasksPanel workspace={workspace} conversationId={conversationId} onOpenConversation={onOpenConversation} />}
        {tab === 'activity' && <ActivityLog key={workspace.id} workspaceId={workspace.id} categories={['commands', 'changes', 'git', 'workspaces', 'agents', 'providers']} />}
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
      `Remove "${workspace.name}" from AgentDesk?\n\nIts departments will be deleted with their agents and messages, and so will its own providers with their API keys. The folder and its files are not touched.`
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

      <WorkspaceProviders workspace={workspace} />

      <CompanyRules workspace={workspace} />

      <TokenUse workspace={workspace} />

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

      <AllowedCommands workspaceId={workspace.id} />

      {error && <p className="error small">{error}</p>}

      <button className="danger small-btn" onClick={remove}>
        Remove workspace
      </button>
    </div>
  );
}

const CHANGES_TEXT = (applyChanges: boolean | null) =>
  applyChanges === null ? 'Asks when there are unapplied changes' : applyChanges ? 'Applies unapplied changes first' : 'Runs without unapplied changes';

/** Commands allowed to run without asking (added from the approval card). */
function AllowedCommands({ workspaceId }: { workspaceId: string }) {
  const rules = useCommandRules(workspaceId);
  const [error, setError] = useState<string | null>(null);

  const remove = (rule: CommandRule) => {
    setError(null);
    window.agentDesk.commandRules.remove(rule.id).catch((err: unknown) => setError(errorText(err)));
  };

  return (
    <section aria-labelledby="allowed-commands">
      <h3 className="field-label" id="allowed-commands">
        Allowed commands
      </h3>
      {rules.isError && <p className="error small">{errorText(rules.error)}</p>}
      {rules.data?.length === 0 && (
        <p className="muted small">None. Every command an agent wants to run waits for your approval; you can allow one from there.</p>
      )}
      {rules.data && rules.data.length > 0 && (
        <ul className="rule-list">
          {rules.data.map((rule) => (
            <li key={rule.id} className="rule">
              <pre className="command-line">{rule.command}</pre>
              <div className="rule-meta small muted">
                <span>
                  {rule.cwd ? (
                    <>
                      In <span className="mono">{rule.cwd}</span> ·{' '}
                    </>
                  ) : null}
                  {CHANGES_TEXT(rule.applyChanges)}
                </span>
                <button className="secondary small-btn" onClick={() => remove(rule)} aria-label={`Remove the allowed command ${rule.command}`}>
                  Remove
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {error && <p className="error small">{error}</p>}
    </section>
  );
}
