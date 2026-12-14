import { app, dialog, ipcMain, shell, BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import { IpcChannel, type AppInfo } from '../shared/api';
import type { AppServices } from './services/appServices';
import { UserError } from './services/appServices';
import type { SecretStore } from './secrets/secretStore';

export interface IpcDeps {
  dataDir: string;
  services: AppServices;
  secrets: SecretStore;
  /** Whether a frame URL belongs to our own renderer (not a remote or injected page). */
  isTrustedUrl(url: string): boolean;
}

const id = z.string().min(1).max(100);
const approvalMode = z.enum(['approval', 'auto']);

/**
 * Registers a handler whose arguments are validated by `schema` (a tuple) before `fn` runs.
 * Calls from frames other than our renderer are rejected outright.
 */
function makeHandle(deps: IpcDeps) {
  return <S extends z.ZodTuple>(
    channel: IpcChannel,
    schema: S,
    fn: (args: z.infer<S>, event: IpcMainInvokeEvent) => unknown
  ): void => {
    ipcMain.handle(channel, async (event, ...raw) => {
      if (!deps.isTrustedUrl(event.senderFrame?.url ?? '')) {
        throw new Error(`Rejected IPC "${channel}" from an untrusted frame`);
      }
      const parsed = schema.safeParse(raw);
      if (!parsed.success) throw new Error(`Invalid arguments for "${channel}"`);
      try {
        return await fn(parsed.data, event);
      } catch (error) {
        // UserErrors carry a message meant for the UI; anything else is logged and generalized.
        if (error instanceof UserError) throw error;
        console.error(`[ipc] ${channel} failed:`, error);
        throw new Error(error instanceof Error ? error.message : 'Unexpected error');
      }
    });
  };
}

export function registerIpc(deps: IpcDeps): void {
  const handle = makeHandle(deps);
  const { services, secrets } = deps;

  handle(IpcChannel.appInfo, z.tuple([]), (): AppInfo => ({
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

  // ---- workspaces ----
  handle(IpcChannel.workspacesList, z.tuple([]), () => services.workspaces.list());

  // The folder path comes from the OS dialog in the main process, never from the renderer.
  handle(IpcChannel.workspacesAddFromFolder, z.tuple([]), async (_args, event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const options: Electron.OpenDialogOptions = {
      title: 'Choose a project folder',
      properties: ['openDirectory', 'createDirectory']
    };
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    const folder = result.filePaths[0];
    if (result.canceled || !folder) return null;
    return services.addWorkspace(folder);
  });

  handle(
    IpcChannel.workspacesUpdate,
    z.tuple([id, z.object({ name: z.string().max(500).optional(), approvalMode: approvalMode.optional() }).strict()]),
    ([workspaceId, changes]) => services.updateWorkspace(workspaceId, changes)
  );
  handle(IpcChannel.workspacesRemove, z.tuple([id]), ([workspaceId]) => services.removeWorkspace(workspaceId));
  handle(IpcChannel.workspacesReveal, z.tuple([id]), async ([workspaceId]) => {
    const workspace = services.workspaces.get(workspaceId);
    if (!workspace) throw new UserError('Workspace not found.');
    const error = await shell.openPath(workspace.rootPath);
    if (error) throw new UserError(error);
  });

  // ---- conversations ----
  handle(IpcChannel.conversationsList, z.tuple([id]), ([workspaceId]) =>
    services.conversations.listByWorkspace(workspaceId)
  );
  handle(IpcChannel.conversationsCreate, z.tuple([id, z.string().max(500)]), ([workspaceId, title]) =>
    services.createConversation(workspaceId, title)
  );
  handle(IpcChannel.conversationsRename, z.tuple([id, z.string().max(500)]), ([conversationId, title]) =>
    services.renameConversation(conversationId, title)
  );
  handle(IpcChannel.conversationsDelete, z.tuple([id]), ([conversationId]) =>
    services.deleteConversation(conversationId)
  );

  // ---- messages ----
  handle(
    IpcChannel.messagesList,
    z.tuple([id, z.object({ limit: z.number().int().min(1).max(500).optional(), beforeId: id.optional() }).strict().optional()]),
    ([conversationId, options]) => services.listMessages(conversationId, options)
  );
  handle(IpcChannel.messagesSend, z.tuple([id, z.string().max(200_000)]), ([conversationId, content]) =>
    services.sendUserMessage(conversationId, content)
  );

  // ---- secrets (format of id and value is validated inside SecretStore) ----
  handle(IpcChannel.secretsHas, z.tuple([z.string()]), ([secretId]) => secrets.has(secretId));
  handle(IpcChannel.secretsSet, z.tuple([z.string(), z.string()]), ([secretId, value]) => secrets.set(secretId, value));
  handle(IpcChannel.secretsDelete, z.tuple([z.string()]), ([secretId]) => secrets.delete(secretId));
}
