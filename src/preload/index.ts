import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import { Channels } from '@shared/channels';
import type { CardSpyApi } from '@shared/types';

function subscribe<T>(channel: string, listener: (value: T) => void): () => void {
  const handler = (_event: IpcRendererEvent, value: T) => listener(value);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
}

const api: CardSpyApi = {
  listReaders: () => ipcRenderer.invoke(Channels.listReaders),
  onReadersChanged: (listener) => subscribe(Channels.readersChanged, listener),
  transmit: (readerId, session, command, source) =>
    ipcRenderer.invoke(Channels.transmit, readerId, session, command, source),
  resetCard: (readerId, session, cold) =>
    ipcRenderer.invoke(Channels.resetCard, readerId, session, cold),
  getTrace: () => ipcRenderer.invoke(Channels.getTrace),
  clearTrace: () => ipcRenderer.invoke(Channels.clearTrace),
  onTrace: (listener) => subscribe(Channels.traceEntry, listener),
  insertVirtualCard: (definition) => ipcRenderer.invoke(Channels.insertVirtualCard, definition),
  ejectVirtualCard: () => ipcRenderer.invoke(Channels.ejectVirtualCard),
  listWorkspace: () => ipcRenderer.invoke(Channels.listWorkspace),
  saveScript: (name, content) => ipcRenderer.invoke(Channels.saveScript, name, content),
  deleteScript: (name) => ipcRenderer.invoke(Channels.deleteScript, name),
  renameScript: (from, to) => ipcRenderer.invoke(Channels.renameScript, from, to),
  saveVirtualCard: (definition) => ipcRenderer.invoke(Channels.saveVirtualCard, definition),
  deleteVirtualCard: (id) => ipcRenderer.invoke(Channels.deleteVirtualCard, id),
  revealWorkspace: () => ipcRenderer.invoke(Channels.revealWorkspace),
  onWorkspaceChanged: (listener) => subscribe<void>(Channels.workspaceChanged, listener),
  getMcpStatus: () => ipcRenderer.invoke(Channels.getMcpStatus),
  configureMcp: (change) => ipcRenderer.invoke(Channels.configureMcp, change),
  onMcpChanged: (listener) => subscribe(Channels.mcpChanged, listener),
  getUpdateStatus: () => ipcRenderer.invoke(Channels.getUpdateStatus),
  onUpdateChanged: (listener) => subscribe(Channels.updateChanged, listener),
  installUpdate: () => ipcRenderer.invoke(Channels.installUpdate),
  onRunScript: (listener) => subscribe(Channels.runScript, listener),
  scriptFinished: (id, result) => ipcRenderer.invoke(Channels.scriptFinished, id, result),
};

contextBridge.exposeInMainWorld('cardspy', api);
