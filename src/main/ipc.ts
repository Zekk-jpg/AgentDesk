import { app, ipcMain, type IpcMainInvokeEvent } from 'electron';
import { IpcChannel, type AppInfo } from '../shared/api';
import type { SecretStore } from './secrets/secretStore';

export interface IpcDeps {
  dataDir: string;
  secrets: SecretStore;
  /** Whether a frame URL belongs to our own renderer (not a remote or injected page). */
  isTrustedUrl(url: string): boolean;
}

type Handler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;

export function registerIpc(deps: IpcDeps): void {
  const handle = (channel: IpcChannel, handler: Handler): void => {
    ipcMain.handle(channel, (event, ...args) => {
      const url = event.senderFrame?.url ?? '';
      if (!deps.isTrustedUrl(url)) throw new Error(`Rejected IPC "${channel}" from untrusted frame`);
      return handler(event, ...args);
    });
  };

  handle(IpcChannel.appInfo, (): AppInfo => ({
    name: app.getName(),
    version: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    versions: {
      electron: process.versions.electron ?? '',
      chrome: process.versions.chrome ?? '',
      node: process.versions.node
    },
    dataDir: deps.dataDir
  }));

  // Input is validated inside SecretStore (id format, value length).
  handle(IpcChannel.secretsHas, (_event, id) => deps.secrets.has(id as string));
  handle(IpcChannel.secretsSet, (_event, id, value) => deps.secrets.set(id as string, value as string));
  handle(IpcChannel.secretsDelete, (_event, id) => deps.secrets.delete(id as string));
}
