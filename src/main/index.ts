import { app, BrowserWindow, safeStorage, shell } from 'electron';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { EVENT_CHANNEL } from '../shared/api';
import { openDatabase } from './db/database';
import type { Db } from './db/sqlite';
import { registerIpc } from './ipc';
import { SecretStore, type Encryptor } from './secrets/secretStore';
import { AppServices } from './services/appServices';
import type { EventSink } from './services/events';

const isDev = !app.isPackaged;
const devServerUrl = isDev ? process.env.ELECTRON_RENDERER_URL : undefined;
const rendererIndex = path.join(__dirname, '../renderer/index.html');

// AGENTDESK_DATA_DIR lets you run a throwaway profile, e.g. for manual testing.
if (process.env.AGENTDESK_DATA_DIR) app.setPath('userData', path.resolve(process.env.AGENTDESK_DATA_DIR));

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

  void app.whenReady().then(() => {
    const dataDir = app.getPath('userData');
    db = openDatabase(dataDir);
    const secrets = new SecretStore(path.join(dataDir, 'secrets.json'), electronEncryptor);
    registerIpc({ dataDir, secrets, services: new AppServices(db, broadcast), isTrustedUrl });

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
    db?.close();
    db = undefined;
  });
}
