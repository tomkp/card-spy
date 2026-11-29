import { app, BrowserWindow, ipcMain, Menu, shell } from 'electron';
import { autoUpdater } from 'electron-updater';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Channels } from '@shared/channels';
import icon from '../../resources/icon.png?asset';
import type { AgentScriptRequest, AgentScriptResult, ExchangeSource } from '@shared/types';
import { DeviceManager } from './devices';
import { McpService } from './mcp/service';
import { buildMenu } from './menu';
import { Updater } from './updates';
import { Workspace } from './workspace';

const devices = new DeviceManager();
const workspace = new Workspace(
  process.env.CARDSPY_WORKSPACE ?? join(homedir(), 'Documents', 'Card Spy'),
);
const mcp = new McpService({
  devices,
  workspace,
  workspaceChanged: () => broadcast(Channels.workspaceChanged, undefined),
  runScript,
  file: join(app.getPath('userData'), 'mcp.json'),
  version: app.getVersion(),
});

/**
 * Only an installed copy can update itself. On Linux that means the AppImage: a .deb needs root to
 * replace, so there the user is told about a new version and downloads it themselves.
 */
const updater = app.isPackaged
  ? new Updater({
      source: autoUpdater,
      version: app.getVersion(),
      canInstall: process.platform !== 'linux' || Boolean(process.env.APPIMAGE),
      downloadUrl: 'https://github.com/tomkp/card-spy/releases/latest',
    })
  : undefined;

/** Scripts an agent asked for that a window is running, by request id. */
const scripts = new Map<number, (result: AgentScriptResult) => void>();
let nextScript = 1;

/**
 * Has a window run a script for an agent. Scripts run there, in the worker the user's own run in:
 * it has no access to files or Node, and the user sees the run and can stop it.
 */
function runScript(request: Omit<AgentScriptRequest, 'id'>): Promise<AgentScriptResult> {
  const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
  if (!win) throw new Error('Card Spy has no window open, and scripts run in its window');
  const id = nextScript++;
  return new Promise((resolve, reject) => {
    const closed = () => {
      scripts.delete(id);
      reject(new Error('The Card Spy window was closed while the script ran'));
    };
    win.once('closed', closed);
    scripts.set(id, (result) => {
      win.off('closed', closed);
      resolve(result);
    });
    win.webContents.send(Channels.runScript, { ...request, id });
  });
}

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 600,
    title: 'Card Spy',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    backgroundColor: '#16181d',
    show: false,
    // macOS and Windows take the icon from the app bundle; Linux needs it on the window.
    ...(process.platform === 'linux' ? { icon } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.once('ready-to-show', () => win.show());

  // Links open in the browser, never inside the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) void shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event) => event.preventDefault());

  if (process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'));
  }
  return win;
}

function registerIpc(): void {
  ipcMain.handle(Channels.listReaders, () => devices.listReaders());
  ipcMain.handle(
    Channels.transmit,
    (_e, readerId: string, session: number, command: string, source: ExchangeSource) => {
      // A script an agent runs sends from the window, and is held to the agent's limits here.
      if (source === 'mcp') mcp.guard(readerId, command);
      return devices.transmit(readerId, session, command, source);
    },
  );
  ipcMain.handle(Channels.resetCard, (_e, readerId: string, session: number, cold?: boolean) =>
    devices.resetCard(readerId, session, cold),
  );
  ipcMain.handle(Channels.getTrace, () => devices.getTrace());
  ipcMain.handle(Channels.clearTrace, () => devices.clearTrace());
  ipcMain.handle(Channels.insertVirtualCard, (_e, definition: unknown) =>
    devices.insertVirtualCard(definition),
  );
  ipcMain.handle(Channels.ejectVirtualCard, () => devices.ejectVirtualCard());
  ipcMain.handle(Channels.listWorkspace, () => workspace.list());
  ipcMain.handle(Channels.saveScript, (_e, name: string, content: string) =>
    workspace.saveScript(name, content),
  );
  ipcMain.handle(Channels.deleteScript, (_e, name: string) => workspace.deleteScript(name));
  ipcMain.handle(Channels.renameScript, (_e, from: string, to: string) =>
    workspace.renameScript(from, to),
  );
  ipcMain.handle(Channels.saveVirtualCard, (_e, definition) => workspace.saveCard(definition));
  ipcMain.handle(Channels.deleteVirtualCard, (_e, id: string) => workspace.deleteCard(id));
  ipcMain.handle(Channels.revealWorkspace, () => shell.openPath(workspace.root));
  ipcMain.handle(Channels.scriptFinished, (_e, id: number, result: AgentScriptResult) => {
    scripts.get(id)?.(result);
    scripts.delete(id);
  });
  ipcMain.handle(Channels.getUpdateStatus, () => updater?.status() ?? { state: 'idle' });
  ipcMain.handle(Channels.installUpdate, () => updater?.install());
  ipcMain.handle(Channels.getMcpStatus, () => mcp.status());
  ipcMain.handle(
    Channels.configureMcp,
    (_e, change: { enabled?: boolean; allowWrites?: boolean }) => mcp.configure(change ?? {}),
  );
}

function broadcast(channel: string, value: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) win.webContents.send(channel, value);
}

app.whenReady().then(async () => {
  // A packaged mac app gets its Dock icon from the bundle; in development show ours, not Electron's.
  if (process.platform === 'darwin' && !app.isPackaged) app.dock?.setIcon(icon);
  await workspace.init();
  registerIpc();
  devices.on('readers', (readers) => broadcast(Channels.readersChanged, readers));
  devices.on('trace', (entry) => broadcast(Channels.traceEntry, entry));
  mcp.on('changed', (status) => broadcast(Channels.mcpChanged, status));
  updater?.on('changed', (status) => broadcast(Channels.updateChanged, status));
  Menu.setApplicationMenu(
    buildMenu({
      checkForUpdates: updater && (() => void updater.check(true)),
      homepage: 'https://tomkp.github.io/card-spy/',
      issues: 'https://github.com/tomkp/card-spy/issues',
    }),
  );
  createWindow();
  await devices.start();
  await mcp.start();
  updater?.start();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('will-quit', () => {
  updater?.stop();
  void mcp.stop();
  devices.stop();
});
