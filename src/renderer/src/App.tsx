import { useCallback, useEffect, useState } from 'react';
import type { AppEvent } from '../../shared/domain';
import { ChatView } from './ChatView';
import { ConsultantView } from './ConsultantView';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { cacheWorkspace, errorText, useAppEvents, useConversations, useWorkspaces } from './data';
import { RightPanel, type PanelTab } from './RightPanel';
import { SettingsView } from './SettingsView';
import { Sidebar } from './Sidebar';
import { rich, t, useLanguage } from './i18n';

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
  useLanguage(); // draws everything again when the language changes
  const [selection, setSelection] = useState<Selection>(loadSelection);
  const [page, setPage] = useState<'chat' | 'consultant' | 'settings'>('chat');
  /** The company the consultant is asked about; null for a new one. */
  const [consulted, setConsulted] = useState<string | null>(null);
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
      setConsulted((id) => (id === event.workspaceId ? null : id));
    }
  }, []);
  useAppEvents(onEvent);

  const reviewChanges = useCallback((changeSetId: string) => {
    setPanelTab('changes');
    setOpenChangeSetId(changeSetId);
  }, []);

  const select = (next: Selection) => {
    setSelection(next);
    setPage('chat');
  };

  const consult = (workspaceId: string | null) => {
    setConsulted(workspaceId);
    setPage('consultant');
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
  if (page === 'settings') main = <SettingsView />;
  else if (page === 'consultant')
    main = (
      <ConsultantView
        workspaces={workspaces.data ?? []}
        company={consulted}
        onCompany={setConsulted}
        onOpenWorkspace={(workspaceId) => select({ workspaceId, conversationId: null })}
      />
    );
  else if (workspace && conversation) main = <ChatView key={conversation.id} workspace={workspace} conversation={conversation} onReviewChanges={reviewChanges} onOpenConversation={(conversationId) => select({ workspaceId: workspace.id, conversationId })} />;
  else main = <EmptyState hasWorkspaces={(workspaces.data?.length ?? 0) > 0} onAddWorkspace={addWorkspace} onConsult={() => consult(null)} />;

  return (
    <div className={workspace && page === 'chat' ? `shell with-panel${panelTab === 'changes' ? ' wide-panel' : ''}` : 'shell'}>
      <Sidebar
        workspaces={workspaces.data ?? []}
        selection={selection}
        onSelect={select}
        onAddWorkspace={() => void addWorkspace()}
        addError={addError}
        page={page}
        onOpenSettings={() => setPage('settings')}
        onOpenConsultant={() => setPage('consultant')}
      />
      <main className="main">{main}</main>
      {workspace && page === 'chat' && (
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

function EmptyState({ hasWorkspaces, onAddWorkspace, onConsult }: { hasWorkspaces: boolean; onAddWorkspace(): void; onConsult(): void }) {
  return (
    <div className="empty">
      <h1>{t('Welcome to AgentDesk')}</h1>
      <p className="muted">
        {hasWorkspaces
          ? t('Choose a department on the left, or add another project folder.')
          : t('Add a project folder as a workspace to get started. Your files stay where they are.')}
      </p>
      <button onClick={() => void onAddWorkspace()}>{t('Add workspace…')}</button>
      <p className="muted small empty-consult">
        {rich('Or {link}, who proposes departments and agents for it.', {
          link: (
            <button className="link-btn small" onClick={onConsult}>
              {t('describe your project to the consultant')}
            </button>
          )
        })}
      </p>
      {!hasWorkspaces && <ImportInstalled />}
    </div>
  );
}

/** Offered in a Microsoft Store copy when AgentDesk was also installed from GitHub. */
function ImportInstalled() {
  const available = useQuery({ queryKey: ['can-import'], queryFn: () => window.agentDesk.app.canImport() });
  const bring = useMutation({ mutationFn: () => window.agentDesk.app.importInstalled() });
  if (!available.data) return null;
  return (
    <div className="import-card">
      <strong>{t('AgentDesk is already on this computer')}</strong>
      <p className="muted small">
        {t('Bring over its workspaces, chats, agents, rules, settings and API keys. They replace what is set up in this copy. The installed copy keeps its own data, and from then on the two are separate.')}
      </p>
      <button disabled={bring.isPending || bring.isSuccess} onClick={() => bring.mutate()}>
        {bring.isPending || bring.isSuccess ? t('Restarting…') : t('Bring over and restart')}
      </button>
      {bring.error && <p className="error small">{errorText(bring.error)}</p>}
    </div>
  );
}
