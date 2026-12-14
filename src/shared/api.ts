/**
 * The contract between the renderer (UI) and the main process.
 *
 * The renderer never touches Node, the filesystem or secrets directly: everything goes
 * through `window.agentDesk`, which the preload script builds from these channels.
 */

export interface AppInfo {
  name: string;
  version: string;
  /** Node's process.platform: 'win32', 'darwin', 'linux', ... */
  platform: string;
  arch: string;
  versions: { electron: string; chrome: string; node: string };
  dataDir: string;
}

export interface AgentDeskApi {
  app: {
    info(): Promise<AppInfo>;
  };
  /**
   * Secrets (e.g. provider API keys) can be stored, checked and removed from the UI,
   * but never read back: only the main process decrypts and uses them.
   */
  secrets: {
    has(id: string): Promise<boolean>;
    set(id: string, value: string): Promise<void>;
    delete(id: string): Promise<void>;
  };
}

export const IpcChannel = {
  appInfo: 'app:info',
  secretsHas: 'secrets:has',
  secretsSet: 'secrets:set',
  secretsDelete: 'secrets:delete'
} as const;

export type IpcChannel = (typeof IpcChannel)[keyof typeof IpcChannel];
