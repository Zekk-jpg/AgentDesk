import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import { EVENT_CHANNEL, IpcChannel, type AgentDeskApi } from '../shared/api';
import type { AppEvent } from '../shared/domain';

// Runs sandboxed: only a narrow, typed API is exposed to the page, never ipcRenderer itself.
const invoke = (channel: IpcChannel, ...args: unknown[]) => ipcRenderer.invoke(channel, ...args);

const api: AgentDeskApi = {
  app: {
    info: () => invoke(IpcChannel.appInfo)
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
    delete: (id) => invoke(IpcChannel.conversationsDelete, id)
  },
  messages: {
    list: (conversationId, options) => invoke(IpcChannel.messagesList, conversationId, options),
    send: (conversationId, content) => invoke(IpcChannel.messagesSend, conversationId, content)
  },
  secrets: {
    has: (id) => invoke(IpcChannel.secretsHas, id),
    set: (id, value) => invoke(IpcChannel.secretsSet, id, value),
    delete: (id) => invoke(IpcChannel.secretsDelete, id)
  },
  onEvent: (listener) => {
    // Hand the page only the payload, never the IpcRendererEvent (which exposes `sender`).
    const wrapped = (_event: IpcRendererEvent, payload: AppEvent) => listener(payload);
    ipcRenderer.on(EVENT_CHANNEL, wrapped);
    return () => ipcRenderer.removeListener(EVENT_CHANNEL, wrapped);
  }
};

contextBridge.exposeInMainWorld('agentDesk', api);
