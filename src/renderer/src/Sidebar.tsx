import { useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { Workspace } from '../../shared/domain';
import type { Selection } from './App';
import { cacheConversation, errorText, useConversations, useUpdates } from './data';

interface SidebarProps {
  workspaces: Workspace[];
  selection: Selection;
  onSelect(selection: Selection): void;
  onAddWorkspace(): void;
  addError: string | null;
  settingsOpen: boolean;
  onOpenSettings(): void;
}

export function Sidebar(props: SidebarProps) {
  const { workspaces, selection, onSelect, onAddWorkspace, addError: error, settingsOpen, onOpenSettings } = props;
  const addWorkspace = onAddWorkspace;

  return (
    <nav className="sidebar" aria-label="Workspaces">
      <div className="brand">AgentDesk</div>
      <div className="sidebar-scroll">
        <div className="section-head">
          <span>Workspaces</span>
          <button className="icon-btn" title="Add workspace" aria-label="Add workspace" onClick={addWorkspace}>
            +
          </button>
        </div>
        {error && <p className="error small">{error}</p>}
        {workspaces.length === 0 && <p className="muted small pad">No workspaces yet.</p>}
        {workspaces.map((ws) => (
          <WorkspaceItem
            key={ws.id}
            workspace={ws}
            expanded={ws.id === selection.workspaceId}
            selectedConversationId={settingsOpen ? null : selection.conversationId}
            onSelect={onSelect}
          />
        ))}
      </div>
      <UpdateReady />
      <button className={settingsOpen ? 'nav-item active' : 'nav-item'} onClick={onOpenSettings}>
        Settings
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
              + New conversation
            </button>
          )}
        </div>
      )}
    </div>
  );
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
        placeholder="Conversation name"
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        onKeyDown={(e) => e.key === 'Escape' && onDone(null)}
        onBlur={() => !title.trim() && onDone(null)}
        aria-label="New conversation name"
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
      <span className="small">AgentDesk {state.version} is ready.</span>
      <button
        className="small-btn"
        onClick={() => window.agentDesk.updates.install().catch((err: unknown) => setError(errorText(err)))}
        title="Replies in progress are stopped; the update is installed and AgentDesk starts again"
      >
        Restart to update
      </button>
      {error && <p className="error small">{error}</p>}
    </div>
  );
}
