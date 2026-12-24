import { app, BrowserWindow, ipcMain, dialog } from 'electron';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, saveConfig, loadTasks, saveTask, configPath } from '../src/config.js';
import { createReminderStore, parseReminderText } from '../src/reminders.js';
import { runTask } from '../src/agent.js';
import { createGuiClient } from '../src/gui.js';
import { listUploads, saveUpload } from '../src/uploads.js';
import { createWorkfolderStore, normalizeFolderPath } from '../src/workfolders.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let win = null;
let guiClient = null;
const pendingApprovals = new Map();
const MAX_ATTACHMENTS = 10;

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
  guiClient?.stop();
  if (process.platform !== 'darwin') app.quit();
});

function gui() {
  guiClient ??= createGuiClient();
  return guiClient;
}

function screenshotDir(workspace) {
  if (!workspace) throw new Error('ワークスペースが未設定です');
  return path.join(path.resolve(workspace), '.kinomi');
}

async function listScreenshots(workspace) {
  const dir = screenshotDir(workspace);
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const items = [];
  for (const entry of entries) {
    if (!entry.isFile() || !/^screenshot-.+\.png$/i.test(entry.name)) continue;
    const absolutePath = path.join(dir, entry.name);
    const stat = await fs.stat(absolutePath);
    items.push({
      name: entry.name,
      path: absolutePath,
      relativePath: `.kinomi/${entry.name}`,
      mime: 'image/png',
      size: stat.size,
      savedAt: stat.mtime.toISOString(),
      mtimeMs: stat.mtimeMs,
    });
  }
  return items
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .map(({ mtimeMs, ...item }) => item);
}

async function readScreenshot(workspace, name) {
  const base = path.basename(String(name || ''));
  if (!/^screenshot-.+\.png$/i.test(base)) throw new Error('スクリーンショット名が不正です');
  const absolutePath = path.join(screenshotDir(workspace), base);
  const data = await fs.readFile(absolutePath);
  const stat = await fs.stat(absolutePath);
  return {
    name: base,
    path: absolutePath,
    relativePath: `.kinomi/${base}`,
    mime: 'image/png',
    size: stat.size,
    savedAt: stat.mtime.toISOString(),
    dataUrl: `data:image/png;base64,${data.toString('base64')}`,
  };
}

async function captureDesktop(workspace) {
  const shot = await gui().screenshot();
  const base64 = shot?.pngBase64 || shot?.base64 || '';
  if (!base64) throw new Error('スクリーンショットデータが返りませんでした');
  const dir = screenshotDir(workspace);
  await fs.mkdir(dir, { recursive: true });
  const name = `screenshot-${Date.now()}.png`;
  const absolutePath = path.join(dir, name);
  const data = Buffer.from(base64, 'base64');
  await fs.writeFile(absolutePath, data);
  return {
    name,
    path: absolutePath,
    relativePath: `.kinomi/${name}`,
    mime: 'image/png',
    size: data.length,
    width: shot.width || null,
    height: shot.height || null,
    savedAt: new Date().toISOString(),
    dataUrl: `data:image/png;base64,${base64}`,
  };
}

ipcMain.handle('config:get', () => loadConfig());
ipcMain.handle('config:save', (_e, config) => { saveConfig(config); return true; });
ipcMain.handle('tasks:list', () => loadTasks());
const reminderStore = () => createReminderStore(path.join(path.dirname(configPath()), 'reminders.json'));
ipcMain.handle('reminders:list', () => reminderStore().list());
ipcMain.handle('reminders:add', (_e, text) => {
  const parsed = parseReminderText(text);
  return reminderStore().add(parsed);
});
ipcMain.handle('reminders:complete', (_e, id) => reminderStore().complete(id));
const workfolderStore = () => createWorkfolderStore(
  path.join(path.dirname(configPath()), 'workfolders.json'),
);

async function requireWorkfolder(folder) {
  const normalized = normalizeFolderPath(folder);
  if (!normalized) throw new Error('ワークフォルダが未設定です');
  let stat;
  try {
    stat = await fs.stat(normalized);
  } catch {
    throw new Error(`ワークフォルダが存在しません: ${normalized}`);
  }
  if (!stat.isDirectory()) throw new Error(`ワークフォルダがフォルダではありません: ${normalized}`);
  return normalized;
}

ipcMain.handle('workspace:pick', async (_e, defaultPath) => {
  const result = await dialog.showOpenDialog(win, {
    properties: ['openDirectory', 'createDirectory'],
    defaultPath: defaultPath ? normalizeFolderPath(defaultPath) : undefined,
  });
  return result.canceled ? null : result.filePaths[0];
});
ipcMain.handle('workfolders:list', () => ({
  ...workfolderStore().list(),
  defaultWorkspace: loadConfig().workspace || '',
}));
ipcMain.handle('workfolders:info', (_e, folder) => workfolderStore().info(folder));
ipcMain.handle('workfolders:remember', (_e, folder) => workfolderStore().remember(folder));
ipcMain.handle('workfolders:toggle-favorite', (_e, folder) => workfolderStore().toggleFavorite(folder));
ipcMain.handle('workfolders:remove-recent', (_e, folder) => workfolderStore().removeRecent(folder));
ipcMain.handle('workfolders:create', async (_e, { parent, name } = {}) => {
  const parentPath = await requireWorkfolder(parent);
  return workfolderStore().create(parentPath, name);
});
const folderArg = (folder) => normalizeFolderPath(folder) || loadConfig().workspace;
ipcMain.handle('uploads:list', async (_e, folder) => {
  const workspace = folderArg(folder);
  return workspace ? listUploads({ workspace }) : [];
});
ipcMain.handle('desktop:capture', async (_e, folder) => captureDesktop(folderArg(folder)));
ipcMain.handle('desktop:screenshots', async (_e, folder) => {
  const workspace = folderArg(folder);
  return workspace ? listScreenshots(workspace) : [];
});
ipcMain.handle('desktop:screenshot:read', async (_e, name, folder) => readScreenshot(folderArg(folder), name));

ipcMain.handle('approval:answer', (_e, { id, approved }) => {
  const resolve = pendingApprovals.get(id);
  if (resolve) {
    pendingApprovals.delete(id);
    resolve(approved);
  }
  return true;
});

ipcMain.handle('task:start', async (_e, payload) => {
  const config = loadConfig();
  if (!config.llm.model) throw new Error('モデル名が未設定です');

  // 旧形式（指示文だけの文字列）も受け付ける。
  const request = typeof payload === 'string' ? { instruction: payload } : (payload || {});
  // タスクごとのワークフォルダ指定。無ければ設定の既定を使う（既定は書き換えない）。
  const workspace = await requireWorkfolder(request.workspace || config.workspace);
  workfolderStore().remember(workspace);
  const attachmentsInput = Array.isArray(request.attachments) ? request.attachments : [];
  if (attachmentsInput.length > MAX_ATTACHMENTS) {
    throw new Error(`添付画像は${MAX_ATTACHMENTS}枚までです`);
  }

  const attachments = [];
  for (const item of attachmentsInput) {
    attachments.push(await saveUpload({
      workspace,
      name: item?.name || 'image.png',
      mime: item?.mime || '',
      dataBase64: item?.dataBase64 || item?.dataUrl || '',
    }));
  }

  const baseInstruction = String(request.instruction || '').trim()
    || (attachments.length ? '添付画像を確認してください' : '');
  if (!baseInstruction) throw new Error('指示が空です');
  const instruction = attachments.length
    ? `${baseInstruction}\n\n添付画像（ワークスペース内の保存パス）:\n${attachments
      .map((a) => `- ${a.relativePath} (${a.mime}, ${a.size} bytes)`)
      .join('\n')}\n画像内容の確認が必要な場合は、上記パスを参照してください。`
    : baseInstruction;

  const state = await runTask({
    instruction,
    workspace,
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
      // 将来vision対応モデルへimage_url化できるよう、パスとMIMEをタスク状態へ残す。
      event.state.attachments = attachments;
      event.state.workspace = workspace;
      saveTask(event.state);
      win.webContents.send('task:event', event);
    },
  });
  state.attachments = attachments;
  state.workspace = workspace;
  saveTask(state);
  return state;
});
