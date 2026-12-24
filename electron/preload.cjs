const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('kinomi', {
  getConfig: () => ipcRenderer.invoke('config:get'),
  saveConfig: (config) => ipcRenderer.invoke('config:save', config),
  listTasks: () => ipcRenderer.invoke('tasks:list'),
  listReminders: () => ipcRenderer.invoke('reminders:list'),
  addReminder: (text) => ipcRenderer.invoke('reminders:add', text),
  completeReminder: (id) => ipcRenderer.invoke('reminders:complete', id),
  pickWorkspace: () => ipcRenderer.invoke('workspace:pick'),
  listUploads: () => ipcRenderer.invoke('uploads:list'),
  captureDesktop: () => ipcRenderer.invoke('desktop:capture'),
  listScreenshots: () => ipcRenderer.invoke('desktop:screenshots'),
  readScreenshot: (name) => ipcRenderer.invoke('desktop:screenshot:read', name),
  startTask: (payload) => ipcRenderer.invoke('task:start', payload),
  answerApproval: (id, approved) => ipcRenderer.invoke('approval:answer', { id, approved }),
  onTaskEvent: (cb) => ipcRenderer.on('task:event', (_e, event) => cb(event)),
  onApprovalRequest: (cb) => ipcRenderer.on('approval:request', (_e, req) => cb(req)),
});
