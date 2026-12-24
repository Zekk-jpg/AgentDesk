import { useCallback, useEffect, useState } from 'react';
import type { AppEvent } from '../../shared/domain';
import { ChatView } from './ChatView';
import { useQueryClient } from '@tanstack/react-query';
import { cacheWorkspace, errorText, useAppEvents, useConversations, useWorkspaces } from './data';
import { RightPanel, type PanelTab } from './RightPanel';
import { SettingsView } from './SettingsView';
import { Sidebar } from './Sidebar';

export interface Selection {
  workspaceId: string | null;
  conversationId: string | null;
}

const STORAGE_KEY = 'agentdesk.selection';

function loadSelection(): Selection {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as Partial<Selection>;
    return { workspaceId: saved.workspaceId ?? null, conversationId: saved.conversationId ?? null };
  } catch {
    return { workspaceId: null, conversationId: null };
  }
}

export function App() {
  const [selection, setSelection] = useState<Selection>(loadSelection);
  const [showSettings, setShowSettings] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  const [panelTab, setPanelTab] = useState<PanelTab>('workspace');
  const [openChangeSetId, setOpenChangeSetId] = useState<string | null>(null);
  const client = useQueryClient();

  const workspaces = useWorkspaces();
  const conversations = useConversations(selection.workspaceId);

  useEffect(() => localStorage.setItem(STORAGE_KEY, JSON.stringify(selection)), [selection]);

  // Drop a selection that no longer exists (deleted, or stale from a previous run).
  useEffect(() => {
    if (!workspaces.data || selection.workspaceId === null) return;
    if (!workspaces.data.some((w) => w.id === selection.workspaceId)) {
      setSelection({ workspaceId: null, conversationId: null });
    }
  }, [workspaces.data, selection.workspaceId]);

  // Inside a workspace, fall back to its first conversation.
  useEffect(() => {
    const list = conversations.data;
    if (!list || selection.workspaceId === null) return;
    if (!list.some((c) => c.id === selection.conversationId)) {
      setSelection((s) => ({ ...s, conversationId: list[0]?.id ?? null }));
    }
  }, [conversations.data, selection.workspaceId, selection.conversationId]);

  const onEvent = useCallback((event: AppEvent) => {
    if (event.type === 'workspace.removed') {
      setSelection((s) => (s.workspaceId === event.workspaceId ? { workspaceId: null, conversationId: null } : s));
    }
  }, []);
  useAppEvents(onEvent);

  const reviewChanges = useCallback((changeSetId: string) => {
    setPanelTab('changes');
    setOpenChangeSetId(changeSetId);
  }, []);

  const select = (next: Selection) => {
    setSelection(next);
    setShowSettings(false);
  };

  const addWorkspace = async () => {
    setAddError(null);
    try {
      const ws = await window.agentDesk.workspaces.addFromFolder();
      if (!ws) return;
      cacheWorkspace(client, ws);
      select({ workspaceId: ws.id, conversationId: null });
    } catch (err) {
      setAddError(errorText(err));
    }
  };

  const workspace = workspaces.data?.find((w) => w.id === selection.workspaceId) ?? null;
  const conversation = conversations.data?.find((c) => c.id === selection.conversationId) ?? null;

  let main;
  if (showSettings) main = <SettingsView />;
  else if (workspace && conversation) main = <ChatView key={conversation.id} workspace={workspace} conversation={conversation} onReviewChanges={reviewChanges} onOpenConversation={(conversationId) => select({ workspaceId: workspace.id, conversationId })} />;
  else main = <EmptyState hasWorkspaces={(workspaces.data?.length ?? 0) > 0} onAddWorkspace={addWorkspace} />;

  return (
    <div className={workspace && !showSettings ? `shell with-panel${panelTab === 'changes' ? ' wide-panel' : ''}` : 'shell'}>
      <Sidebar
        workspaces={workspaces.data ?? []}
        selection={selection}
        onSelect={select}
        onAddWorkspace={() => void addWorkspace()}
        addError={addError}
        settingsOpen={showSettings}
        onOpenSettings={() => setShowSettings(true)}
      />
      <main className="main">{main}</main>
      {workspace && !showSettings && (
        <RightPanel
          workspace={workspace}
          conversationId={conversation?.id ?? null}
          tab={panelTab}
          onTab={setPanelTab}
          openChangeSetId={openChangeSetId}
          onOpenChangeSet={setOpenChangeSetId}
          onOpenConversation={(conversationId) => select({ workspaceId: workspace.id, conversationId })}
        />
      )}
    </div>
  );
}

function EmptyState({ hasWorkspaces, onAddWorkspace }: { hasWorkspaces: boolean; onAddWorkspace(): void }) {
  return (
    <div className="empty">
      <h1>Welcome to AgentDesk</h1>
      <p className="muted">
        {hasWorkspaces
          ? 'Choose a department on the left, or add another project folder.'
          : 'Add a project folder as a workspace to get started. Your files stay where they are.'}
      </p>
      <button onClick={() => void onAddWorkspace()}>Add workspace…</button>
    </div>
  );
}
