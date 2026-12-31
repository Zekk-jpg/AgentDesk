import { useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { Workspace } from '../../shared/domain';
import type { Selection } from './App';
import { cacheConversation, errorText, useActiveReplies, useConversations, useUpdates } from './data';
import { t } from './i18n';

interface SidebarProps {
  workspaces: Workspace[];
  selection: Selection;
  onSelect(selection: Selection): void;
  onAddWorkspace(): void;
  addError: string | null;
  page: 'chat' | 'consultant' | 'settings';
  onOpenSettings(): void;
  onOpenConsultant(): void;
}

export function Sidebar(props: SidebarProps) {
  const { workspaces, selection, onSelect, onAddWorkspace, addError: error, page, onOpenSettings, onOpenConsultant } = props;
  const addWorkspace = onAddWorkspace;

  return (
    <nav className="sidebar" aria-label={t('Workspaces')}>
      <div className="brand">AgentDesk</div>
      <div className="sidebar-scroll">
        <div className="section-head">
          <span>{t('Workspaces')}</span>
          <button className="icon-btn" title={t('Add workspace')} aria-label={t('Add workspace')} onClick={addWorkspace}>
            +
          </button>
        </div>
        {error && <p className="error small">{error}</p>}
        {workspaces.length === 0 && <p className="muted small pad">{t('No workspaces yet.')}</p>}
        {workspaces.map((ws) => (
          <WorkspaceItem
            key={ws.id}
            workspace={ws}
            expanded={ws.id === selection.workspaceId}
            selectedConversationId={page === 'chat' ? selection.conversationId : null}
            onSelect={onSelect}
          />
        ))}
      </div>
      <UpdateReady />
      <button className={page === 'consultant' ? 'nav-item active' : 'nav-item'} onClick={onOpenConsultant}>
        {t('Consultant')}
      </button>
      <button className={page === 'settings' ? 'nav-item active' : 'nav-item'} onClick={onOpenSettings}>
        {t('Settings')}
      </button>
    </nav>
  );
}

function WorkspaceItem(props: {
  workspace: Workspace;
  expanded: boolean;
  selectedConversationId: string | null;
  onSelect(selection: Selection): void;
}) {
  const { workspace, expanded, selectedConversationId, onSelect } = props;
  const conversations = useConversations(expanded ? workspace.id : null);
  const [adding, setAdding] = useState(false);

  return (
    <div className="ws">
      <button
        className={expanded ? 'ws-name expanded' : 'ws-name'}
        title={workspace.rootPath}
        onClick={() => onSelect({ workspaceId: workspace.id, conversationId: null })}
      >
        <span className="chevron">{expanded ? '▾' : '▸'}</span>
        {workspace.name}
      </button>
      {expanded && (
        <div className="conv-list">
          {conversations.data?.map((c) => (
            <button
              key={c.id}
              className={c.id === selectedConversationId ? 'conv active' : 'conv'}
              onClick={() => onSelect({ workspaceId: workspace.id, conversationId: c.id })}
            >
              # {c.title}
              <Working workspaceId={workspace.id} conversationId={c.id} />
            </button>
          ))}
          {adding ? (
            <NewConversationForm
              workspaceId={workspace.id}
              onDone={(conversationId) => {
                setAdding(false);
                if (conversationId) onSelect({ workspaceId: workspace.id, conversationId });
              }}
            />
          ) : (
            <button className="conv add" onClick={() => setAdding(true)}>
              {t('+ New department')}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** Shows that agents are working in a department, or wait there for the user. */
function Working({ workspaceId, conversationId }: { workspaceId: string; conversationId: string }) {
  const here = useActiveReplies(workspaceId).data?.filter((r) => r.conversationId === conversationId) ?? [];
  if (here.length === 0) return null;
  const waiting = here.some((r) => r.needsApproval);
  const names = here.map((r) => `@${r.agentName}`).join(', ');
  const label = waiting ? t('Waiting for your approval to run a command') : t('Working: {names}', { names });
  return <span className={waiting ? 'working needs-you' : 'working'} role="img" aria-label={label} title={label} />;
}

function NewConversationForm({ workspaceId, onDone }: { workspaceId: string; onDone(id: string | null): void }) {
  const [title, setTitle] = useState('');
  const [error, setError] = useState<string | null>(null);
  const client = useQueryClient();

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    try {
      const conversation = await window.agentDesk.conversations.create(workspaceId, title);
      cacheConversation(client, conversation);
      onDone(conversation.id);
    } catch (err) {
      setError(errorText(err));
    }
  };

  return (
    <form className="inline-form" onSubmit={submit}>
      <input
        autoFocus
        placeholder={t('Department name')}
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        onKeyDown={(e) => e.key === 'Escape' && onDone(null)}
        onBlur={() => !title.trim() && onDone(null)}
        aria-label={t('New department name')}
      />
      {error && <p className="error small">{error}</p>}
    </form>
  );
}

/** Offers to restart once a new version has downloaded. */
function UpdateReady() {
  const state = useUpdates().data?.state;
  const [error, setError] = useState<string | null>(null);
  if (state?.kind !== 'ready') return null;
  return (
    <div className="update-ready" role="status">
      <span className="small">{t('AgentDesk {version} is ready.', { version: state.version })}</span>
      <button
        className="small-btn"
        onClick={() => window.agentDesk.updates.install().catch((err: unknown) => setError(errorText(err)))}
        title={t('Replies in progress are stopped; the update is installed and AgentDesk starts again')}
      >
        {t('Restart to update')}
      </button>
      {error && <p className="error small">{error}</p>}
    </div>
  );
}
