import { useEffect, useState } from 'react';
import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type QueryClient
} from '@tanstack/react-query';
import type { AuditPage, MessagePage } from '../../shared/api';
import type { AppEvent, AuditCategory, ConsultantMessage, Conversation, LiveCommand, LocalServerStatus, Message, ToolStep, Workspace } from '../../shared/domain';

const api = () => window.agentDesk;

export const keys = {
  workspaces: ['workspaces'] as const,
  conversations: (workspaceId: string) => ['conversations', workspaceId] as const,
  messages: (conversationId: string) => ['messages', conversationId] as const,
  providers: ['providers'] as const,
  agents: (workspaceId: string | null) => ['agents', workspaceId ?? '-'] as const,
  members: (conversationId: string) => ['members', conversationId] as const,
  changeSets: (workspaceId: string) => ['change-sets', workspaceId] as const,
  git: (workspaceId: string) => ['git', workspaceId] as const,
  changeSet: (id: string) => ['change-set', id] as const,
  steps: (runId: string) => ['steps', runId] as const,
  commands: (conversationId: string) => ['commands', conversationId] as const,
  tasks: (workspaceId: string) => ['tasks', workspaceId] as const,
  summary: (conversationId: string) => ['summary', conversationId] as const,
  servers: ['local-servers'] as const,
  updates: ['updates'] as const,
  commandRules: (workspaceId: string) => ['command-rules', workspaceId] as const,
  workspaceRules: (workspaceId: string) => ['workspace-rules', workspaceId] as const,
  consultantSettings: ['consultant', 'settings'] as const,
  consultantMessages: (workspaceId: string | null) => ['consultant', 'messages', workspaceId ?? '-'] as const,
  active: (workspaceId: string) => ['active', workspaceId] as const,
  usage: (workspaceId: string) => ['usage', workspaceId] as const,
  audit: (workspaceId: string | null, category: AuditCategory | null) => ['audit', workspaceId ?? '*', category ?? '*'] as const
};

const PAGE_SIZE = 100;

export const useWorkspaces = () => useQuery({ queryKey: keys.workspaces, queryFn: () => api().workspaces.list() });

export const useConversations = (workspaceId: string | null) =>
  useQuery({
    queryKey: keys.conversations(workspaceId ?? ''),
    queryFn: () => api().conversations.list(workspaceId!),
    enabled: workspaceId !== null
  });

export const useProviders = () => useQuery({ queryKey: keys.providers, queryFn: () => api().providers.list() });

/** The agents of a workspace's departments; with null, those in no department. */
export const useAgents = (workspaceId: string | null) =>
  useQuery({ queryKey: keys.agents(workspaceId), queryFn: () => api().agents.list(workspaceId) });

/** A department's agents. */
export const useMembers = (conversationId: string) =>
  useQuery({ queryKey: keys.members(conversationId), queryFn: () => api().agents.members(conversationId) });

/** A workspace's change sets, newest first (summaries without file contents). */
export const useChangeSets = (workspaceId: string) =>
  useQuery({ queryKey: keys.changeSets(workspaceId), queryFn: () => api().changeSets.list(workspaceId) });

/**
 * The workspace's Git status. Files also change outside AgentDesk, so it is read again every
 * 10 seconds while shown and when the window gets focus.
 */
export const useGitStatus = (workspaceId: string) =>
  useQuery({
    queryKey: keys.git(workspaceId),
    queryFn: () => api().git.status(workspaceId),
    refetchInterval: 10_000,
    refetchOnWindowFocus: true
  });

/** One change set with the full text of each file, for the diff. */
export const useChangeSet = (id: string | null) =>
  useQuery({ queryKey: keys.changeSet(id ?? ''), queryFn: () => api().changeSets.get(id!), enabled: id !== null });

/** The tool calls of one reply; kept current by run.step events. */
export const useRunSteps = (runId: string | null) =>
  useQuery({ queryKey: keys.steps(runId ?? ''), queryFn: () => api().runs.steps(runId!), enabled: runId !== null });

/** Commands in a conversation waiting for approval or running; kept current by command events. */
export const useLiveCommands = (conversationId: string) =>
  useQuery({ queryKey: keys.commands(conversationId), queryFn: () => api().commands.live(conversationId) });

export const useTasks = (workspaceId: string) =>
  useQuery({ queryKey: keys.tasks(workspaceId), queryFn: () => api().tasks.list(workspaceId) });

/** What agents get instead of a long conversation's older messages. */
export const useSummary = (conversationId: string) =>
  useQuery({ queryKey: keys.summary(conversationId), queryFn: () => api().conversations.summary(conversationId) });

/** Where updating stands; kept current by update.changed events. */
export const useUpdates = () => useQuery({ queryKey: keys.updates, queryFn: () => api().updates.status() });

/** Local model servers; kept current by local_server.changed events. */
export const useLocalServers = () => useQuery({ queryKey: keys.servers, queryFn: () => api().providers.servers() });

/** An attached image as an object URL (the CSP allows blob: images), freed when unused. */
export function useImageUrl(attachmentId: string): string | null {
  const image = useQuery({
    queryKey: ['image', attachmentId],
    queryFn: () => api().messages.image(attachmentId),
    staleTime: Infinity,
    gcTime: 60_000
  });
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!image.data) return;
    const objectUrl = URL.createObjectURL(new Blob([image.data.data as Uint8Array<ArrayBuffer>], { type: image.data.mime }));
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [image.data]);
  return url;
}

/** Pages are newest-first: pages[0] holds the latest messages, later pages go back in time. */
export const useMessages = (conversationId: string) =>
  useInfiniteQuery({
    queryKey: keys.messages(conversationId),
    queryFn: ({ pageParam }) =>
      api().messages.list(conversationId, { limit: PAGE_SIZE, ...(pageParam && { beforeId: pageParam }) }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => (page.hasMore ? page.messages[0]?.id : undefined)
  });

/** Commands allowed to run without asking in a workspace. */
export const useCommandRules = (workspaceId: string) =>
  useQuery({ queryKey: keys.commandRules(workspaceId), queryFn: () => api().commandRules.list(workspaceId) });

/** The rules every agent of a workspace gets. */
export const useWorkspaceRules = (workspaceId: string) =>
  useQuery({ queryKey: keys.workspaceRules(workspaceId), queryFn: () => api().workspaceRules.list(workspaceId) });

export const useConsultantSettings = () =>
  useQuery({ queryKey: keys.consultantSettings, queryFn: () => api().consultant.settings() });

/** The chat with the consultant about a workspace, or (null) about a new company. */
export const useConsultantMessages = (workspaceId: string | null) =>
  useQuery({ queryKey: keys.consultantMessages(workspaceId), queryFn: () => api().consultant.messages(workspaceId) });

/** Replies in progress in any of a workspace's departments. */
export const useActiveReplies = (workspaceId: string) =>
  useQuery({ queryKey: keys.active(workspaceId), queryFn: () => api().runs.active(workspaceId) });

/** Tokens a workspace's agents used. */
export const useUsage = (workspaceId: string) =>
  useQuery({ queryKey: keys.usage(workspaceId), queryFn: () => api().runs.usage(workspaceId) });

/** Activity log entries (one workspace's, or all), newest first, a page at a time. */
export const useAudit = (workspaceId: string | null, category: AuditCategory | null) =>
  useInfiniteQuery({
    queryKey: keys.audit(workspaceId, category),
    queryFn: ({ pageParam }): Promise<AuditPage> =>
      api().audit.list({
        limit: PAGE_SIZE,
        ...(workspaceId && { workspaceId }),
        ...(category && { category }),
        ...(pageParam !== undefined && { beforeId: pageParam })
      }),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: (page) => (page.hasMore ? page.events.at(-1)?.id : undefined)
  });

/**
 * Puts a just-created item into the cached list before it is selected, so the selection never
 * points at an item the list doesn't contain yet (the event-driven refetch may still be running).
 */
export function cacheWorkspace(client: QueryClient, workspace: Workspace): void {
  client.setQueryData<Workspace[]>(keys.workspaces, (list) =>
    list && !list.some((w) => w.id === workspace.id) ? [...list, workspace] : list
  );
}

export function cacheConversation(client: QueryClient, conversation: Conversation): void {
  client.setQueryData<Conversation[]>(keys.conversations(conversation.workspaceId), (list) =>
    list && !list.some((c) => c.id === conversation.id) ? [...list, conversation] : list
  );
}

/** Replaces a cached message (e.g. a streaming reply) or appends it to the newest page. */
function upsertMessage(client: QueryClient, message: Message): void {
  client.setQueryData<InfiniteData<MessagePage, string | undefined>>(keys.messages(message.conversationId), (data) => {
    if (!data?.pages[0]) return data;
    const pages = data.pages.map((page) =>
      page.messages.some((m) => m.id === message.id)
        ? { ...page, messages: page.messages.map((m) => (m.id === message.id ? message : m)) }
        : page
    );
    if (pages.some((page, i) => page !== data.pages[i])) return { ...data, pages };
    const [latest, ...older] = data.pages;
    return { ...data, pages: [{ ...latest, messages: [...latest.messages, message] }, ...older] };
  });
}

function applyEvent(client: QueryClient, event: AppEvent): void {
  switch (event.type) {
    case 'workspace.changed':
    case 'workspace.removed':
      void client.invalidateQueries({ queryKey: keys.workspaces });
      if (event.type === 'workspace.removed') client.removeQueries({ queryKey: keys.conversations(event.workspaceId) });
      break;
    case 'conversation.changed':
    case 'conversation.removed':
      void client.invalidateQueries({ queryKey: keys.conversations(event.workspaceId) });
      if (event.type === 'conversation.removed') {
        client.removeQueries({ queryKey: keys.messages(event.conversationId) });
        // Its agents went with it.
        void client.invalidateQueries({ queryKey: keys.agents(event.workspaceId) });
        void client.invalidateQueries({ queryKey: keys.tasks(event.workspaceId) });
      }
      break;
    case 'message.created':
    case 'message.updated':
      upsertMessage(client, event.message);
      break;
    case 'run.step':
      client.setQueryData<ToolStep[]>(keys.steps(event.step.runId), (list = []) =>
        list.some((s) => s.id === event.step.id)
          ? list.map((s) => (s.id === event.step.id ? event.step : s))
          : [...list, event.step]
      );
      break;
    case 'command.changed':
      client.setQueryData<LiveCommand[]>(keys.commands(event.command.conversationId), (list = []) =>
        list.some((c) => c.id === event.command.id)
          ? list.map((c) => (c.id === event.command.id ? event.command : c))
          : [...list, event.command]
      );
      // It started waiting for approval, or was just allowed (later events only add output).
      if (!event.command.output) void client.invalidateQueries({ queryKey: ['active'] });
      break;
    case 'command.ended':
      client.setQueryData<LiveCommand[]>(keys.commands(event.conversationId), (list) => list?.filter((c) => c.id !== event.commandId));
      void client.invalidateQueries({ queryKey: ['active'] });
      // A command may have changed files or made commits.
      void client.invalidateQueries({ queryKey: ['git'] });
      break;
    case 'command_rules.changed':
      void client.invalidateQueries({ queryKey: keys.commandRules(event.workspaceId) });
      break;
    case 'workspace_rules.changed':
      void client.invalidateQueries({ queryKey: keys.workspaceRules(event.workspaceId) });
      break;
    case 'consultant.message':
      client.setQueryData<ConsultantMessage[]>(keys.consultantMessages(event.message.workspaceId), (list) =>
        list?.some((m) => m.id === event.message.id)
          ? list.map((m) => (m.id === event.message.id ? event.message : m))
          : list && [...list, event.message]
      );
      break;
    case 'consultant.changed':
      void client.invalidateQueries({ queryKey: ['consultant'] });
      break;
    case 'activity.changed':
      void client.invalidateQueries({ queryKey: keys.active(event.workspaceId) });
      void client.invalidateQueries({ queryKey: keys.usage(event.workspaceId) });
      break;
    case 'audit.added':
      void client.invalidateQueries({ queryKey: ['audit'] });
      break;
    case 'git.changed':
      void client.invalidateQueries({ queryKey: keys.git(event.workspaceId) });
      break;
    case 'change_set.changed':
      void client.invalidateQueries({ queryKey: keys.git(event.workspaceId) });
      void client.invalidateQueries({ queryKey: keys.changeSets(event.workspaceId) });
      void client.invalidateQueries({ queryKey: keys.changeSet(event.changeSetId) });
      break;
    case 'summary.changed':
      void client.invalidateQueries({ queryKey: keys.summary(event.conversationId) });
      break;
    case 'update.changed':
      client.setQueryData(keys.updates, event.status);
      break;
    case 'local_server.changed':
      client.setQueryData<LocalServerStatus[]>(keys.servers, (list) =>
        list?.some((s) => s.providerId === event.status.providerId)
          ? list.map((s) => (s.providerId === event.status.providerId ? event.status : s))
          : [...(list ?? []), event.status]
      );
      break;
    case 'tasks.changed':
      void client.invalidateQueries({ queryKey: keys.tasks(event.workspaceId) });
      break;
    case 'providers.changed':
      void client.invalidateQueries({ queryKey: keys.servers });
      void client.invalidateQueries({ queryKey: keys.consultantSettings });
      void client.invalidateQueries({ queryKey: keys.providers });
      break;
    case 'agents.changed':
      void client.invalidateQueries({ queryKey: ['agents'] });
      // Removing an agent unassigns its tasks.
      void client.invalidateQueries({ queryKey: ['tasks'] });
      void client.invalidateQueries({ queryKey: ['members'] });
      break;
  }
}

/** Keeps cached data in sync with events pushed by the main process. */
export function useAppEvents(onEvent?: (event: AppEvent) => void): void {
  const client = useQueryClient();
  useEffect(
    () =>
      api().onEvent((event) => {
        applyEvent(client, event);
        onEvent?.(event);
      }),
    [client, onEvent]
  );
}

/** Turns an IPC rejection into the message meant for the user. */
export function errorText(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.replace(/^Error invoking remote method '[^']+': (?:\w*Error: )?/, '');
}
