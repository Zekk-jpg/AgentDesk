import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import { EVENT_CHANNEL, IpcChannel, type AgentDeskApi } from '../shared/api';
import type { AppEvent } from '../shared/domain';

// Runs sandboxed: only a narrow, typed API is exposed to the page, never ipcRenderer itself.
const invoke = (channel: IpcChannel, ...args: unknown[]) => ipcRenderer.invoke(channel, ...args);

const api: AgentDeskApi = {
  app: {
    info: () => invoke(IpcChannel.appInfo),
    canImport: () => invoke(IpcChannel.appCanImport),
    importInstalled: () => invoke(IpcChannel.appImport)
  },
  updates: {
    status: () => invoke(IpcChannel.updatesStatus),
    check: () => invoke(IpcChannel.updatesCheck),
    setAutoCheck: (on) => invoke(IpcChannel.updatesSetAutoCheck, on),
    install: () => invoke(IpcChannel.updatesInstall)
  },
  workspaces: {
    list: () => invoke(IpcChannel.workspacesList),
    addFromFolder: () => invoke(IpcChannel.workspacesAddFromFolder),
    update: (id, changes) => invoke(IpcChannel.workspacesUpdate, id, changes),
    remove: (id) => invoke(IpcChannel.workspacesRemove, id),
    reveal: (id) => invoke(IpcChannel.workspacesReveal, id)
  },
  conversations: {
    list: (workspaceId) => invoke(IpcChannel.conversationsList, workspaceId),
    create: (workspaceId, title) => invoke(IpcChannel.conversationsCreate, workspaceId, title),
    rename: (id, title) => invoke(IpcChannel.conversationsRename, id, title),
    setContact: (id, agentId) => invoke(IpcChannel.conversationsSetContact, id, agentId),
    delete: (id) => invoke(IpcChannel.conversationsDelete, id),
    summary: (id) => invoke(IpcChannel.conversationsSummary, id)
  },
  messages: {
    list: (conversationId, options) => invoke(IpcChannel.messagesList, conversationId, options),
    send: (conversationId, content, images) => invoke(IpcChannel.messagesSend, conversationId, content, images ?? []),
    image: (attachmentId) => invoke(IpcChannel.messagesImage, attachmentId)
  },
  providers: {
    list: () => invoke(IpcChannel.providersList),
    create: (input) => invoke(IpcChannel.providersCreate, input),
    update: (id, changes) => invoke(IpcChannel.providersUpdate, id, changes),
    setApiKey: (id, apiKey) => invoke(IpcChannel.providersSetApiKey, id, apiKey),
    remove: (id) => invoke(IpcChannel.providersRemove, id),
    listModels: (id) => invoke(IpcChannel.providersListModels, id),
    servers: () => invoke(IpcChannel.providersServers),
    startServer: (id) => invoke(IpcChannel.providersStartServer, id),
    stopServer: (id) => invoke(IpcChannel.providersStopServer, id),
    serverLog: (id) => invoke(IpcChannel.providersServerLog, id)
  },
  agents: {
    list: (workspaceId) => invoke(IpcChannel.agentsList, workspaceId),
    create: (conversationId, input) => invoke(IpcChannel.agentsCreate, conversationId, input),
    update: (id, changes) => invoke(IpcChannel.agentsUpdate, id, changes),
    remove: (id) => invoke(IpcChannel.agentsRemove, id),
    members: (conversationId) => invoke(IpcChannel.agentsMembers, conversationId)
  },
  runs: {
    cancel: (runId) => invoke(IpcChannel.runsCancel, runId),
    steps: (runId) => invoke(IpcChannel.runsSteps, runId),
    cancelConversation: (conversationId) => invoke(IpcChannel.runsCancelConversation, conversationId),
    cancelWorkspace: (workspaceId) => invoke(IpcChannel.runsCancelWorkspace, workspaceId),
    active: (workspaceId) => invoke(IpcChannel.runsActive, workspaceId),
    usage: (workspaceId) => invoke(IpcChannel.runsUsage, workspaceId)
  },
  consultant: {
    settings: () => invoke(IpcChannel.consultantSettings),
    setSettings: (settings) => invoke(IpcChannel.consultantSetSettings, settings),
    messages: (workspaceId) => invoke(IpcChannel.consultantMessages, workspaceId),
    send: (workspaceId, content) => invoke(IpcChannel.consultantSend, workspaceId, content),
    stop: (workspaceId) => invoke(IpcChannel.consultantStop, workspaceId),
    clear: (workspaceId) => invoke(IpcChannel.consultantClear, workspaceId),
    review: (messageId, review) => invoke(IpcChannel.consultantReview, messageId, review),
    revise: (messageId) => invoke(IpcChannel.consultantRevise, messageId),
    apply: (messageId) => invoke(IpcChannel.consultantApply, messageId)
  },
  workspaceRules: {
    list: (workspaceId) => invoke(IpcChannel.workspaceRulesList, workspaceId),
    add: (workspaceId, rule) => invoke(IpcChannel.workspaceRulesAdd, workspaceId, rule),
    remove: (id) => invoke(IpcChannel.workspaceRulesRemove, id)
  },
  commands: {
    live: (conversationId) => invoke(IpcChannel.commandsLive, conversationId),
    decide: (commandId, decision, options) => invoke(IpcChannel.commandsDecide, commandId, decision, options ?? {})
  },
  git: {
    status: (workspaceId) => invoke(IpcChannel.gitStatus, workspaceId),
    commit: (workspaceId, input) => invoke(IpcChannel.gitCommit, workspaceId, input),
    fetch: (workspaceId) => invoke(IpcChannel.gitFetch, workspaceId),
    pull: (workspaceId) => invoke(IpcChannel.gitPull, workspaceId),
    push: (workspaceId) => invoke(IpcChannel.gitPush, workspaceId)
  },
  commandRules: {
    list: (workspaceId) => invoke(IpcChannel.commandRulesList, workspaceId),
    remove: (id) => invoke(IpcChannel.commandRulesRemove, id)
  },
  audit: {
    list: (query) => invoke(IpcChannel.auditList, query)
  },
  tasks: {
    list: (workspaceId) => invoke(IpcChannel.tasksList, workspaceId),
    create: (workspaceId, input) => invoke(IpcChannel.tasksCreate, workspaceId, input),
    update: (id, changes) => invoke(IpcChannel.tasksUpdate, id, changes),
    remove: (id) => invoke(IpcChannel.tasksRemove, id)
  },
  changeSets: {
    list: (workspaceId) => invoke(IpcChannel.changeSetsList, workspaceId),
    get: (id) => invoke(IpcChannel.changeSetsGet, id),
    apply: (id, options) => invoke(IpcChannel.changeSetsApply, id, options),
    reject: (id) => invoke(IpcChannel.changeSetsReject, id),
    revert: (id, options) => invoke(IpcChannel.changeSetsRevert, id, options)
  },
  onEvent: (listener) => {
    // Hand the page only the payload, never the IpcRendererEvent (which exposes `sender`).
    const wrapped = (_event: IpcRendererEvent, payload: AppEvent) => listener(payload);
    ipcRenderer.on(EVENT_CHANNEL, wrapped);
    return () => ipcRenderer.removeListener(EVENT_CHANNEL, wrapped);
  }
};

contextBridge.exposeInMainWorld('agentDesk', api);
