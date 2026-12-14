import { contextBridge, ipcRenderer } from 'electron';
import { IpcChannel, type AgentDeskApi } from '../shared/api';

// Runs sandboxed: only a narrow, typed API is exposed to the page, never ipcRenderer itself.
const api: AgentDeskApi = {
  app: {
    info: () => ipcRenderer.invoke(IpcChannel.appInfo)
  },
  secrets: {
    has: (id) => ipcRenderer.invoke(IpcChannel.secretsHas, id),
    set: (id, value) => ipcRenderer.invoke(IpcChannel.secretsSet, id, value),
    delete: (id) => ipcRenderer.invoke(IpcChannel.secretsDelete, id)
  }
};

contextBridge.exposeInMainWorld('agentDesk', api);
