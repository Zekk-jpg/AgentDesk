import { app, BrowserWindow, dialog, safeStorage, shell } from 'electron';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { EVENT_CHANNEL } from '../shared/api';
import { openDatabase } from './db/database';
import type { Db } from './db/sqlite';
import { registerIpc } from './ipc';
import { createProvider } from './providers';
import { SecretStore, type Encryptor } from './secrets/secretStore';
import { AgentRunner } from './services/agentRunner';
import { AgentService } from './services/agentService';
import { AppServices } from './services/appServices';
import { ChangeSetService } from './services/changeSetService';
import { AuditLog } from './services/auditLog';
import { CommandRules } from './services/commandRules';
import { GitService } from './services/gitService';
import { CommandService } from './services/commandService';
import { applyImport } from './services/dataImport';
import { ConsultantService } from './services/consultantService';
import { LocalServerManager } from './services/localServers';
import { ProviderService } from './services/providerService';
import { storeDataDir } from './services/storePackage';
import { TaskService } from './services/taskService';
import { UpdateService, type Updater } from './services/updateService';
import { ModelCatalogue } from './providers/modelCatalogue';
import type { EventSink } from './services/events';
import { WorkspaceRules } from './services/workspaceRules';

const isDev = !app.isPackaged;
const devServerUrl = isDev ? process.env.ELECTRON_RENDERER_URL : undefined;
const rendererIndex = path.join(__dirname, '../renderer/index.html');

// Where an installed copy keeps its data, for a Store copy to bring over; read before our own folder is
// set below. AGENTDESK_IMPORT_DIR stands in for it in tests of any build.
const installedDataDir = process.env.AGENTDESK_IMPORT_DIR ? path.resolve(process.env.AGENTDESK_IMPORT_DIR) : process.windowsStore ? app.getPath('userData') : null;

// AGENTDESK_DATA_DIR lets you run a throwaway profile, e.g. for manual testing.
if (process.env.AGENTDESK_DATA_DIR) app.setPath('userData', path.resolve(process.env.AGENTDESK_DATA_DIR));
// A Microsoft Store copy never shares its data with an installed copy (see storeDataDir).
else if (process.windowsStore) app.setPath('userData', storeDataDir(process.execPath, process.env.LOCALAPPDATA) ?? `${app.getPath('userData')} Store`);

const electronEncryptor: Encryptor = {
  isAvailable: () => safeStorage.isAsyncEncryptionAvailable(),
  encrypt: (plainText) => safeStorage.encryptStringAsync(plainText),
  decrypt: (cipherText) => safeStorage.decryptStringAsync(cipherText)
};

/** Pushes app events to every open window. */
const broadcast: EventSink = {
  emit(event) {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(EVENT_CHANNEL, event);
    }
  }
};

function isTrustedUrl(url: string): boolean {
  if (devServerUrl) return url.startsWith(devServerUrl);
  return url.startsWith(pathToFileURL(rendererIndex).href);
}

function createMainWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 800,
    minHeight: 560,
    show: false,
    title: 'AgentDesk',
    autoHideMenuBar: true,
    // macOS takes the icon from the app bundle; elsewhere the window needs it (also in development).
    ...(process.platform !== 'darwin' && { icon: path.join(app.getAppPath(), 'resources', 'icon.png') }),
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true
    }
  });

  win.once('ready-to-show', () => win.show());

  // Links open in the user's browser; the app window never navigates away from itself.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (!isTrustedUrl(url)) event.preventDefault();
  });

  if (isDev) {
    // Mirror renderer console output into the terminal running `npm run dev`.
    win.webContents.on('console-message', (event) => {
      if (event.level === 'warning' || event.level === 'error') {
        console.log(`[renderer:${event.level}] ${event.message} (${event.sourceId}:${event.lineNumber})`);
      }
    });
  }

  if (devServerUrl) void win.loadURL(devServerUrl);
  else void win.loadFile(rendererIndex);
  return win;
}

let db: Db | undefined;
let runner: AgentRunner | undefined;
let consultant: ConsultantService | undefined;
let localServers: LocalServerManager | undefined;
let commands: CommandService | undefined;
let updates: UpdateService | undefined;

/** Why this copy can't update itself, or null if it can. */
function updateUnsupportedReason(): string | null {
  if (process.env.AGENTDESK_UPDATE_URL) return null; // a test feed works for any build
  if (process.windowsStore) return 'This copy is updated by the Microsoft Store.';
  if (!app.isPackaged) return 'Updates work only in installed copies of AgentDesk.';
  if (process.platform === 'linux' && !process.env.APPIMAGE) return 'This copy is updated by your package manager.';
  return null;
}

/** electron-updater, or null where updating isn't possible (it is only loaded when needed). */
function createUpdater(): Updater | null {
  if (updateUnsupportedReason()) return null;
  const { autoUpdater } = require('electron-updater') as typeof import('electron-updater');
  autoUpdater.logger = null;
  // For testing an update from a local folder served over HTTP.
  if (process.env.AGENTDESK_UPDATE_URL) {
    autoUpdater.setFeedURL({ provider: 'generic', url: process.env.AGENTDESK_UPDATE_URL });
    autoUpdater.forceDevUpdateConfig = !app.isPackaged;
  }
  return autoUpdater;
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const [win] = BrowserWindow.getAllWindows();
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });

  // Before Electron reads "Local State" (with the key that opens the API keys) and we open the database.
  let imported = false;
  try {
    imported = applyImport(app.getPath('userData'));
  } catch (error) {
    console.error('[import] putting the data in place failed:', error);
    dialog.showErrorBox('AgentDesk', "The installed copy's data could not be put in place yet. Nothing was deleted. Close AgentDesk and start it again to continue.");
    app.exit(1);
  }

  // Windows groups taskbar buttons and notifications by this id; it matches the installer's.
  // Store copies have an id of their own, which Windows sets.
  if (process.platform === 'win32' && !process.windowsStore) app.setAppUserModelId('com.agentdesk.app');

  void app.whenReady().then(() => {
    const dataDir = app.getPath('userData');
    db = openDatabase(dataDir);
    const secrets = new SecretStore(path.join(dataDir, 'secrets.json'), electronEncryptor);
    const audit = new AuditLog(db, broadcast);
    if (imported) audit.record({ category: 'workspaces', action: 'data.imported', actor: 'user', summary: "Brought over the installed copy's data" });
    localServers = new LocalServerManager(broadcast, {
      onStart: (target) =>
        audit.record({
          category: 'providers',
          action: 'provider.server_started',
          actor: 'app',
          summary: `Started the local server of ${target.name}`,
          detail: `$ ${target.startCommand}`
        })
    });
    const providers = new ProviderService(db, secrets, broadcast, createProvider, localServers);
    const agents = new AgentService(db, broadcast);
    const changeSets = new ChangeSetService(db, broadcast);
    const tasks = new TaskService(db, broadcast);
    commands = new CommandService(broadcast);
    const agentRunner = new AgentRunner(db, broadcast, providers, changeSets, tasks, { commands });
    runner = agentRunner;
    agentRunner.recoverInterrupted();
    const services = new AppServices(db, broadcast, {
      afterUserMessage: (message) => agentRunner.handleUserMessage(message),
      beforeConversationsRemoved: (ids) => agentRunner.cancelConversations(ids),
      beforeWorkspaceRemoved: (id) => {
        consultant?.stop(id);
        void providers
          .forgetWorkspace(id)
          .catch((error: unknown) => console.error('[providers] removing a workspace\'s keys failed:', error));
      }
    });
    const workspaceRules = new WorkspaceRules(db, broadcast);
    consultant = new ConsultantService(db, broadcast, {
      services,
      agents,
      providers,
      catalogue: new ModelCatalogue(),
      rules: workspaceRules,
      tasks,
      usage: (id) => agentRunner.usage(id)
    });
    updates = new UpdateService(db, broadcast, createUpdater(), {
      currentVersion: app.getVersion(),
      unsupportedReason: updateUnsupportedReason()
    });
    updates.start();
    registerIpc({ dataDir, installedDataDir, services, providers, agents, consultant, runner: agentRunner, changeSets, commands, audit, commandRules: new CommandRules(db, broadcast), git: new GitService(db, broadcast), tasks, workspaceRules, updates, isTrustedUrl });
    providers.importLegacyKeys().catch((error: unknown) => console.error('[providers] importing saved keys failed:', error));

    createMainWindow();

    // macOS: re-create a window when the dock icon is clicked and none are open.
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('will-quit', () => {
    // Replies still streaming are marked interrupted at the next start.
    updates?.stop();
    runner?.shutdown();
    consultant?.shutdown();
    // Commands agents started stop with the app.
    commands?.shutdown();
    // Model servers AgentDesk started go with it; ones the user started keep running.
    localServers?.stopAll();
    db?.close();
    db = undefined;
  });
}
