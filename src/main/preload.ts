import { contextBridge, ipcRenderer } from 'electron';

const on = (channel: string) => (cb: (payload: any) => void) => {
  const listener = (_e: unknown, payload: any) => cb(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
};

const api = {
  ask: (text: string, images?: { mimeType: string; base64: string }[], voiceProfile?: number[]) => ipcRenderer.invoke('agent:ask', text, images, voiceProfile),
  cancel: () => ipcRenderer.invoke('agent:cancel'),
  reset: () => ipcRenderer.invoke('agent:reset'),
  transcribe: (audio: ArrayBuffer, mime: string, seconds: number) => ipcRenderer.invoke('voice:transcribe', audio, mime, seconds),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (patch: unknown) => ipcRenderer.invoke('settings:save', patch),
  testProvider: (p: string) => ipcRenderer.invoke('settings:test', p),
  getUsage: () => ipcRenderer.invoke('usage:get'),
  hide: () => ipcRenderer.invoke('window:hide'),
  show: () => ipcRenderer.invoke('window:show'),
  ensureWakeModel: () => ipcRenderer.invoke('wake:ensureModel'),
  testEmail: () => ipcRenderer.invoke('email:test'),
  listJobs: () => ipcRenderer.invoke('jobs:list'),
  cancelJob: (id: string) => ipcRenderer.invoke('jobs:cancel', id),
  openJob: (id: string) => ipcRenderer.invoke('jobs:open', id),
  listMemory: () => ipcRenderer.invoke('memory:list'),
  deleteMemory: (id: string) => ipcRenderer.invoke('memory:delete', id),
  addMemory: (m: unknown) => ipcRenderer.invoke('memory:add', m),
  openFolder: (which: 'reports' | 'projects' | 'home') => ipcRenderer.invoke('folder:open', which),
  pin: (on: boolean) => ipcRenderer.invoke('window:pin', on),
  info: () => ipcRenderer.invoke('app:info'),
  onEvent: on('agent:event'),
  onSpeak: on('speak'),
  onListen: on('hotkey:listen'),
  onReminder: on('reminder'),
  onJob: on('jobs:update'),
  // UI bridge: main asks the HUD to do something (camera, recorder, commentary) and waits for the answer.
  onUiRequest: on('ui:request'),
  uiRespond: (id: string, ok: boolean, data: unknown) => ipcRenderer.invoke('ui:response', id, ok, data),
  recChunk: (data: ArrayBuffer) => ipcRenderer.invoke('rec:chunk', data),
  onPairing: on('phone:pairing'),
  onViewing: on('phone:viewing'),
  onPersona: on('persona'),
  onRecState: on('rec:state'),
  onScheduled: on('scheduled'),
  phoneStatus: () => ipcRenderer.invoke('phone:status'),
  phonePair: () => ipcRenderer.invoke('phone:pair'),
  phoneUnpair: (id: string) => ipcRenderer.invoke('phone:unpair', id),
  youtubeConnect: () => ipcRenderer.invoke('youtube:connect'),
  personas: () => ipcRenderer.invoke('personas:list'),
  // whiteboard window
  onBoard: on('board'),
  boardReady: () => ipcRenderer.invoke('board:ready'),
  onWakeProgress: on('wake:progress'),
};

contextBridge.exposeInMainWorld('bluered', api);
export type BlueRedApi = typeof api;
