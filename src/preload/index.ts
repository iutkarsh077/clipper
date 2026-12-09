import { contextBridge, ipcRenderer } from 'electron';
import type { ClipperApi } from '@shared/types';

const api: ClipperApi = {
  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (s) => ipcRenderer.invoke('settings:save', s),
  setObsPassword: (pw) => ipcRenderer.invoke('obs:password', pw),
  setApiKey: (key) => ipcRenderer.invoke('apikey:set', key),
  clearApiKey: () => ipcRenderer.invoke('apikey:clear'),
  connectYouTube: (secret) => ipcRenderer.invoke('youtube:connect', secret),
  disconnectYouTube: () => ipcRenderer.invoke('youtube:disconnect'),
  connectObs: () => ipcRenderer.invoke('obs:connect'),
  checkObsSettings: () => ipcRenderer.invoke('obs:check'),
  listMicDevices: () => ipcRenderer.invoke('mic:list'),
  getStatus: () => ipcRenderer.invoke('status:get'),
  clipNow: () => ipcRenderer.invoke('clip:now'),
  listClips: (sessionId) => ipcRenderer.invoke('clips:list', sessionId),
  listSessions: () => ipcRenderer.invoke('sessions:list'),
  keepRate: (sessionId) => ipcRenderer.invoke('clips:keepRate', sessionId),
  updateClip: (id, patch) => ipcRenderer.invoke('clip:update', id, patch),
  trimClip: (id, a, b) => ipcRenderer.invoke('clip:trim', id, a, b),
  revealClip: (id) => ipcRenderer.invoke('clip:reveal', id),
  remakeShort: (id) => ipcRenderer.invoke('clip:remakeShort', id),
  models: () => ipcRenderer.invoke('models'),
  testDatabase: (url) => ipcRenderer.invoke('db:test', url),
  checkLink: (link) => ipcRenderer.invoke('link:check', link),
  saveDatabase: (url) => ipcRenderer.invoke('db:save', url),
  databaseInfo: () => ipcRenderer.invoke('db:info'),
  checkTools: () => ipcRenderer.invoke('tools:check'),
  setCapture: (on) => ipcRenderer.invoke('capture:set', on),
  listMoments: () => ipcRenderer.invoke('moments:list'),
  recentSignals: () => ipcRenderer.invoke('signals:recent'),
  on: ((channel: string, cb: (payload: unknown) => void) => {
    const fn = (_e: unknown, payload: unknown) => cb(payload);
    ipcRenderer.on(channel, fn);
    return () => ipcRenderer.removeListener(channel, fn);
  }) as ClipperApi['on'],
};

contextBridge.exposeInMainWorld('clipper', api);
