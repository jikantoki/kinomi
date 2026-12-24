const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('kinomi', {
  getConfig: () => ipcRenderer.invoke('config:get'),
  saveConfig: (config) => ipcRenderer.invoke('config:save', config),
  listTasks: () => ipcRenderer.invoke('tasks:list'),
  listReminders: () => ipcRenderer.invoke('reminders:list'),
  addReminder: (text) => ipcRenderer.invoke('reminders:add', text),
  completeReminder: (id) => ipcRenderer.invoke('reminders:complete', id),
  pickWorkspace: () => ipcRenderer.invoke('workspace:pick'),
  startTask: (instruction) => ipcRenderer.invoke('task:start', instruction),
  answerApproval: (id, approved) => ipcRenderer.invoke('approval:answer', { id, approved }),
  onTaskEvent: (cb) => ipcRenderer.on('task:event', (_e, event) => cb(event)),
  onApprovalRequest: (cb) => ipcRenderer.on('approval:request', (_e, req) => cb(req)),
});
