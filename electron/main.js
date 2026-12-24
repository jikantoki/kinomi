import { app, BrowserWindow, ipcMain, dialog } from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, saveConfig, loadTasks, saveTask, configPath } from '../src/config.js';
import { createReminderStore, parseReminderText } from '../src/reminders.js';
import path2 from 'node:path';
import { runTask } from '../src/agent.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let win = null;
const pendingApprovals = new Map();

function createWindow() {
  win = new BrowserWindow({
    width: 1240,
    height: 820,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.loadFile(path.join(__dirname, 'index.html'));
}

app.whenReady().then(createWindow);
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

ipcMain.handle('config:get', () => loadConfig());
ipcMain.handle('config:save', (_e, config) => { saveConfig(config); return true; });
ipcMain.handle('tasks:list', () => loadTasks());
const reminderStore = () => createReminderStore(path2.join(path2.dirname(configPath()), 'reminders.json'));
ipcMain.handle('reminders:list', () => reminderStore().list());
ipcMain.handle('reminders:add', (_e, text) => {
  const parsed = parseReminderText(text);
  return reminderStore().add(parsed);
});
ipcMain.handle('reminders:complete', (_e, id) => reminderStore().complete(id));
ipcMain.handle('workspace:pick', async () => {
  const result = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
  return result.canceled ? null : result.filePaths[0];
});

ipcMain.handle('approval:answer', (_e, { id, approved }) => {
  const resolve = pendingApprovals.get(id);
  if (resolve) {
    pendingApprovals.delete(id);
    resolve(approved);
  }
  return true;
});

ipcMain.handle('task:start', async (_e, instruction) => {
  const config = loadConfig();
  if (!config.workspace) throw new Error('ワークスペースが未設定です');
  if (!config.llm.model) throw new Error('モデル名が未設定です');
  const state = await runTask({
    instruction,
    workspace: config.workspace,
    llm: config.llm,
    permissionSettings: config.permissions,
    webhooks: config.webhooks,
    webhookPermissions: config.webhookPermissions,
    alarm: config.alarm,
    approvalTimeoutMs: config.approvalTimeoutMs,
    maxSteps: config.maxSteps,
    requestApproval: ({ command, purpose, reasons, cwd }) => new Promise((resolve) => {
      const id = Math.random().toString(36).slice(2);
      pendingApprovals.set(id, resolve);
      win.webContents.send('approval:request', {
        id, command, purpose, reasons, cwd,
        timeoutMs: config.approvalTimeoutMs,
      });
    }),
    onEvent: (event) => {
      saveTask(event.state);
      win.webContents.send('task:event', event);
    },
  });
  saveTask(state);
  return state;
});
