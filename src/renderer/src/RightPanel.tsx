import { useEffect, useState, type FormEvent } from 'react';
import type { ApprovalMode, CommandRule, Workspace } from '../../shared/domain';
import { ActivityLog } from './ActivityLog';
import { ChangesPanel } from './ChangesPanel';
import { errorText, useChangeSets, useCommandRules, useTasks } from './data';
import { WorkspaceProviders } from './ProvidersSettings';
import { CompanyRules, TokenUse } from './CompanyRules';
import { TasksPanel } from './TasksPanel';
import { rich, t, type Label } from './i18n';

export type PanelTab = 'workspace' | 'changes' | 'tasks' | 'activity';

const TAB_LABEL: Record<PanelTab, Label> = { workspace: 'Workspace', changes: 'Changes', tasks: 'Tasks', activity: 'Activity' };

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
    <aside className="panel" aria-label={t('Details')}>
      <div className="tabs" role="tablist">
        {(Object.keys(TAB_LABEL) as PanelTab[]).map((name) => (
          <button key={name} role="tab" aria-selected={tab === name} className={tab === name ? 'tab active' : 'tab'} onClick={() => onTab(name)}>
            {t(TAB_LABEL[name])}
            {name === 'changes' && pending > 0 && (
              <span className="count" aria-label={t('{n} waiting for review', { n: pending })}>
                {pending}
              </span>
            )}
            {name === 'tasks' && open > 0 && (
              <span className="count count-quiet" aria-label={t('{n} open', { n: open })}>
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

const MODES: { value: ApprovalMode; label: Label; help: Label }[] = [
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
      t(
        'Remove "{name}" from AgentDesk?\n\nIts departments will be deleted with their agents and messages, and so will its own providers with their API keys. The folder and its files are not touched.',
        { name: workspace.name }
      )
    );
    if (ok) void run(() => window.agentDesk.workspaces.remove(workspace.id));
  };

  return (
    <div className="details">
      <form onSubmit={saveName}>
        <label className="field-label" htmlFor="ws-name">
          {t('Name')}
        </label>
        <input id="ws-name" value={name} onChange={(e) => setName(e.target.value)} onBlur={() => saveName()} />
      </form>

      <div>
        <span className="field-label">{t('Folder')}</span>
        <p className="mono path">{workspace.rootPath}</p>
        <button className="secondary small-btn" onClick={() => void run(() => window.agentDesk.workspaces.reveal(workspace.id))}>
          {t('Open folder')}
        </button>
      </div>

      <WorkspaceProviders workspace={workspace} />

      <CompanyRules workspace={workspace} />

      <TokenUse workspace={workspace} />

      <fieldset>
        <legend className="field-label">{t('Agent changes')}</legend>
        {MODES.map((mode) => (
          <label key={mode.value} className="radio">
            <input
              type="radio"
              name="approval-mode"
              checked={workspace.approvalMode === mode.value}
              onChange={() => void run(() => window.agentDesk.workspaces.update(workspace.id, { approvalMode: mode.value }))}
            />
            <span>
              {t(mode.label)}
              <small className="muted">{t(mode.help)}</small>
            </span>
          </label>
        ))}
      </fieldset>

      <AllowedCommands workspaceId={workspace.id} />

      {error && <p className="error small">{error}</p>}

      <button className="danger small-btn" onClick={remove}>
        {t('Remove workspace')}
      </button>
    </div>
  );
}

const CHANGES_TEXT = (applyChanges: boolean | null) =>
  applyChanges === null ? t('Asks when there are unapplied changes') : applyChanges ? t('Applies unapplied changes first') : t('Runs without unapplied changes');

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
        {t('Allowed commands')}
      </h3>
      {rules.isError && <p className="error small">{errorText(rules.error)}</p>}
      {rules.data?.length === 0 && (
        <p className="muted small">{t('None. Every command an agent wants to run waits for your approval; you can allow one from there.')}</p>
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
                      {rich('In {folder}', { folder: <span className="mono">{rule.cwd}</span> })} ·{' '}
                    </>
                  ) : null}
                  {CHANGES_TEXT(rule.applyChanges)}
                </span>
                <button className="secondary small-btn" onClick={() => remove(rule)} aria-label={t('Remove the allowed command {command}', { command: rule.command })}>
                  {t('Remove')}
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
