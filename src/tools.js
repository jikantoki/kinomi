// ワークスペース内に閉じたツール群。パスはワークスペース外へ出られない。
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { decideCommand } from './permissions.js';
import { fetchWebPage } from './web.js';
import { readXlsx, sheetsToChecklist } from './excel.js';
import { getStatus, getDiffSummary } from './git.js';
import { detectVerifyCommands } from './verify.js';
import { getPageText } from './cdp.js';
import { createGuiClient } from './gui.js';
import { listConflicts, readConflict, resolveConflict, autoResolve } from './conflict.js';
import { staticReviewChecks, formatReview } from './review.js';
import { getDiff } from './git.js';
import { sanitizeFileContent } from './sanitize.js';
import { currentPlatform, buildShellInvocation } from './platform.js';

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', '__pycache__', 'vendor']);
const MAX_READ_BYTES = 200_000;
const MAX_OUTPUT_CHARS = 12_000;

export function resolveInWorkspace(workspace, rel) {
  const root = path.resolve(workspace);
  const abs = path.resolve(root, rel || '.');
  if (abs !== root && !abs.startsWith(root + path.sep)) {
    throw new Error(`ワークスペース外のパスは操作できません: ${rel}`);
  }
  return abs;
}

function truncate(text, max = MAX_OUTPUT_CHARS) {
  if (text.length <= max) return text;
  const head = text.slice(0, Math.floor(max * 0.7));
  const tail = text.slice(-Math.floor(max * 0.3));
  return `${head}\n... [${text.length - max}文字省略] ...\n${tail}`;
}

function walk(dir, root, out, depth = 0) {
  if (depth > 12 || out.length > 5000) return;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (e.isDirectory() && SKIP_DIRS.has(e.name)) continue;
    const abs = path.join(dir, e.name);
    const rel = path.relative(root, abs).split(path.sep).join('/');
    out.push({ path: rel, type: e.isDirectory() ? 'dir' : 'file' });
    if (e.isDirectory()) walk(abs, root, out, depth + 1);
  }
}

export function createTools({ workspace, permissionSettings, requestApproval, approvalTimeoutMs = 5 * 60 * 1000, platformInfo = currentPlatform(), guiClient = null }) {
  const root = path.resolve(workspace);
  let guiClientInstance = guiClient;
  // GUI代理操作は現状Windows専用。未対応OSでは呼ばせず理由を返す。
  function gui() {
    if (!platformInfo.capabilities.gui) {
      throw new Error(platformInfo.capabilities.guiNote);
    }
    guiClientInstance ??= createGuiClient();
    return guiClientInstance;
  }
  function guiUnsupported() {
    return platformInfo.capabilities.gui
      ? null
      : { ok: false, unsupported: true, output: `${platformInfo.capabilities.guiNote}。GUI確認は未確認として報告してください` };
  }

  async function runCommand({ command, purpose = 'other', description = '' }) {
    // description は「何をするコマンドか・意図」の1文（ユーザー言語）。
    // 必須チェックと差し戻しは agent 側で行い、ここでは承認・結果へ引き継ぐ。
    const desc = String(description || '').trim();
    const verdict = decideCommand(command, permissionSettings);
    if (verdict.decision === 'deny') {
      return { ok: false, denied: true, exitCode: null, description: desc, output: `権限設定により拒否: ${verdict.reasons.join(' / ')}`, verdict };
    }
    if (verdict.decision === 'prompt') {
      if (!requestApproval) {
        return { ok: false, denied: true, exitCode: null, description: desc, output: `承認が必要ですが承認手段がありません: ${verdict.reasons.join(' / ')}`, verdict };
      }
      let timer;
      const approved = await Promise.race([
        requestApproval({ command, purpose, description: desc, reasons: verdict.reasons, cwd: root }),
        new Promise((resolve) => { timer = setTimeout(() => resolve(false), approvalTimeoutMs); }),
      ]);
      clearTimeout(timer);
      if (!approved) {
        return { ok: false, denied: true, exitCode: null, description: desc, output: '承認されなかったため実行しませんでした（自動拒否含む）', verdict };
      }
    }
    // 判定したシェル（Windows: PowerShell / macOS: zsh等 / Linux: bash等）で実行する。
    const invocation = buildShellInvocation(platformInfo.shell, command);
    return new Promise((resolve) => {
      execFile(invocation.command, invocation.args,
        { cwd: root, timeout: 10 * 60 * 1000, maxBuffer: 10 * 1024 * 1024, windowsHide: true },
        (err, stdout, stderr) => {
          const exitCode = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
          resolve({
            ok: exitCode === 0,
            exitCode,
            description: desc,
            output: truncate([stdout, stderr].filter(Boolean).join('\n')),
            verdict,
            shell: platformInfo.shell.kind,
          });
        });
    });
  }

  const impl = {
    list_files({ dir = '.' } = {}) {
      const abs = resolveInWorkspace(root, dir);
      const out = [];
      walk(abs, root, out);
      return { ok: true, output: out.map((e) => (e.type === 'dir' ? `${e.path}/` : e.path)).join('\n') || '(空)' };
    },
    read_file({ path: rel, offset = 1, limit = 400 } = {}) {
      const abs = resolveInWorkspace(root, rel);
      const stat = fs.statSync(abs);
      if (stat.size > MAX_READ_BYTES) {
        return { ok: false, output: `ファイルが大きすぎます (${stat.size} bytes)。offset/limitで部分読みしてください` };
      }
      const lines = fs.readFileSync(abs, 'utf8').split('\n');
      const slice = lines.slice(offset - 1, offset - 1 + limit);
      return {
        ok: true,
        output: slice.map((l, i) => `${offset + i}: ${l}`).join('\n') +
          (lines.length > offset - 1 + limit ? `\n... 全${lines.length}行` : ''),
      };
    },
    search_text({ query, maxResults = 50 } = {}) {
      if (!query) return { ok: false, output: 'queryが必要です' };
      const files = [];
      walk(root, root, files);
      const hits = [];
      for (const f of files) {
        if (f.type !== 'file' || hits.length >= maxResults) continue;
        const abs = path.join(root, f.path);
        let stat;
        try { stat = fs.statSync(abs); } catch { continue; }
        if (stat.size > MAX_READ_BYTES) continue;
        let text;
        try { text = fs.readFileSync(abs, 'utf8'); } catch { continue; }
        if (text.includes('\0')) continue;
        text.split('\n').forEach((line, i) => {
          if (line.includes(query) && hits.length < maxResults) {
            hits.push(`${f.path}:${i + 1}: ${line.trim().slice(0, 200)}`);
          }
        });
      }
      return { ok: true, output: hits.join('\n') || '一致なし' };
    },
    apply_patch({ path: rel, oldText, newText } = {}) {
      const abs = resolveInWorkspace(root, rel);
      const before = fs.readFileSync(abs, 'utf8');
      const count = before.split(oldText).length - 1;
      if (count === 0) return { ok: false, output: 'oldTextが見つかりません。read_fileで現在の内容を確認してください' };
      if (count > 1) return { ok: false, output: `oldTextが${count}箇所に一致します。前後を含めて一意にしてください` };
      const clean = sanitizeFileContent(rel, newText ?? '');
      if (clean.rejected) return { ok: false, output: clean.rejected };
      // フェンス剥がしで付いた末尾改行が、改行なし置換で二重にならないよう調整
      const replacement = String(newText ?? '').endsWith('\n') ? clean.content : clean.content.replace(/\n$/, '');
      fs.writeFileSync(abs, before.replace(oldText, replacement));
      const note = clean.stripped.length ? `（前置き等を除去: ${clean.stripped.join(' / ')}。次回からファイル内容そのものだけを渡してください）` : '';
      return { ok: true, output: `${rel} を更新しました${note}`, changedFile: rel };
    },
    create_file({ path: rel, content } = {}) {
      const abs = resolveInWorkspace(root, rel);
      if (fs.existsSync(abs)) return { ok: false, output: '既に存在します。apply_patchを使ってください' };
      const clean = sanitizeFileContent(rel, content ?? '');
      if (clean.rejected) return { ok: false, output: clean.rejected };
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, clean.content);
      const note = clean.stripped.length ? `（前置き等を除去: ${clean.stripped.join(' / ')}。次回からファイル内容そのものだけを渡してください）` : '';
      return { ok: true, output: `${rel} を作成しました${note}`, changedFile: rel };
    },
    run_command: runCommand,
    async web_fetch({ url } = {}) {
      const page = await fetchWebPage(url);
      return { ok: true, output: `# ${page.title}\nURL: ${page.finalUrl} (${page.fetchedAt})${page.spaLikely ? '\n[SPAの可能性: 本文が短い。browser_textでレンダリング後取得を検討]' : ''}\n\n${page.text}` };
    },
    async browser_text({ port = 9222, urlIncludes = '' } = {}) {
      const text = await getPageText(port, { urlIncludes, waitMs: 1000 });
      return { ok: true, output: String(text).slice(0, MAX_OUTPUT_CHARS) };
    },
    excel_read({ path: rel } = {}) {
      const abs = resolveInWorkspace(root, rel);
      const { sheets } = readXlsx(abs);
      return { ok: true, output: sheetsToChecklist(sheets).slice(0, MAX_OUTPUT_CHARS) };
    },
    async git_status() {
      const [status, summary] = await Promise.all([getStatus(root), getDiffSummary(root)]);
      return { ok: true, output: `${JSON.stringify(status, null, 2)}\n${summary.text || ''}` };
    },
    async gui_foreground() {
      const unsupported = guiUnsupported();
      if (unsupported) return unsupported;
      return { ok: true, output: JSON.stringify(await gui().foreground()) };
    },
    async gui_screenshot() {
      const unsupported = guiUnsupported();
      if (unsupported) return unsupported;
      const shot = await gui().screenshot();
      const dir = path.join(root, '.kinomi');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `screenshot-${Date.now()}.png`);
      fs.writeFileSync(file, Buffer.from(shot.pngBase64 || shot.base64 || '', 'base64'));
      return { ok: true, output: `スクリーンショットを保存: ${path.relative(root, file)} (${shot.width || '?'}x${shot.height || '?'})` };
    },
    async gui_click({ x, y, expectTitle } = {}) {
      const unsupported = guiUnsupported();
      if (unsupported) return unsupported;
      await gui().click({ x, y, expectTitle });
      return { ok: true, output: `クリック (${x}, ${y})` };
    },
    async gui_type({ text, expectTitle } = {}) {
      const unsupported = guiUnsupported();
      if (unsupported) return unsupported;
      await gui().type({ text, expectTitle });
      return { ok: true, output: `${String(text).length}文字を入力` };
    },
    async gui_key({ keys, expectTitle } = {}) {
      const unsupported = guiUnsupported();
      if (unsupported) return unsupported;
      await gui().key({ keys, expectTitle });
      return { ok: true, output: `キー送信: ${keys.join('+')}` };
    },
    async gui_ui_tree({ maxElements, maxDepth, expectTitle } = {}) {
      const unsupported = guiUnsupported();
      if (unsupported) return unsupported;
      const r = await gui().uiTree({ maxElements, maxDepth, expectTitle });
      const lines = (r.elements || []).map((e) =>
        `${'  '.repeat(e.depth || 0)}[${e.controlType}] 「${e.name}」 rect=(${e.rect.left},${e.rect.top})-(${e.rect.right},${e.rect.bottom}) center=(${e.center.x},${e.center.y})${e.invoke ? ' invoke可' : ''}${e.value ? ' value可' : ''}${e.enabled ? '' : ' 無効'}${e.offscreen ? ' 画面外' : ''}`);
      return { ok: true, output: `前面: ${JSON.stringify(r.foreground)} / 走査${r.scanned}件・表示${r.count}件${r.truncated ? '（上限で打ち切り）' : ''}\n${lines.join('\n') || '(要素なし。UIAが届かない画面の可能性)'}`.slice(0, MAX_OUTPUT_CHARS) };
    },
    async gui_ui_find({ name, controlType, expectTitle } = {}) {
      const unsupported = guiUnsupported();
      if (unsupported) return unsupported;
      const r = await gui().uiFind({ name, controlType, expectTitle });
      if (!r.count) return { ok: false, output: `UI要素が見つかりません: name=「${name || ''}」 controlType=「${controlType || ''}」。gui_ui_treeで一覧を確認するか、UIAが届かない画面なら座標クリックを使ってください` };
      return { ok: true, output: JSON.stringify(r.elements, null, 2).slice(0, MAX_OUTPUT_CHARS) };
    },
    async gui_ui_invoke({ name, controlType, expectTitle } = {}) {
      const unsupported = guiUnsupported();
      if (unsupported) return unsupported;
      const r = await gui().uiInvoke({ name, controlType, expectTitle });
      return { ok: true, output: `UI要素を押しました（${r.method}）: [${r.element.controlType}] 「${r.element.name}」` };
    },
    async gui_ui_set_value({ name, controlType, text, expectTitle } = {}) {
      const unsupported = guiUnsupported();
      if (unsupported) return unsupported;
      const r = await gui().uiSetValue({ name, controlType, text, expectTitle });
      return { ok: true, output: `UI要素へテキストを設定しました（${r.method}）: [${r.element.controlType}] 「${r.element.name}」` };
    },
    async conflict_list() {
      const files = await listConflicts(root);
      return { ok: true, output: files.length ? files.join('\n') : '競合はありません' };
    },
    async conflict_read({ path: rel } = {}) {
      const c = await readConflict(root, rel);
      return { ok: true, output: JSON.stringify(c, null, 2).slice(0, MAX_OUTPUT_CHARS) };
    },
    async conflict_resolve({ path: rel, content, strategy } = {}) {
      const r = strategy
        ? await autoResolve(root, rel, strategy)
        : await resolveConflict(root, rel, content);
      return { ok: true, output: `解決済み: ${rel} / 残り競合: ${(r.remaining || []).join(', ') || 'なし'}` };
    },
    async review_diff() {
      const diff = await getDiff(root);
      const findings = staticReviewChecks(diff);
      return { ok: true, output: formatReview(findings) };
    },
    verify_commands() {
      const cmds = detectVerifyCommands(root);
      return { ok: true, output: cmds.length ? cmds.map((c) => `${c.command} (${c.kind})`).join('\n') : '検証コマンドを検出できませんでした' };
    },
  };

  return impl;
}

// LLMへ渡すツール定義（OpenAI互換 function calling 形式）
export const TOOL_DEFS = {
  list_files: {
    type: 'function',
    function: {
      name: 'list_files',
      description: 'ワークスペース内のファイル一覧を取得する',
      parameters: { type: 'object', properties: { dir: { type: 'string', description: '相対ディレクトリ（省略時はルート）' } } },
    },
  },
  read_file: {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'ファイルを行番号つきで読む',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          offset: { type: 'number', description: '開始行（1始まり）' },
          limit: { type: 'number', description: '読む行数' },
        },
        required: ['path'],
      },
    },
  },
  search_text: {
    type: 'function',
    function: {
      name: 'search_text',
      description: 'ワークスペース全体から文字列を検索する',
      parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    },
  },
  apply_patch: {
    type: 'function',
    function: {
      name: 'apply_patch',
      description: 'ファイル内のoldText（一意に一致すること）をnewTextへ置換する。全文書き換えはしない',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, oldText: { type: 'string' }, newText: { type: 'string' } },
        required: ['path', 'oldText', 'newText'],
      },
    },
  },
  create_file: {
    type: 'function',
    function: {
      name: 'create_file',
      description: '新規ファイルを作成する（既存ファイルには使えない）',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, content: { type: 'string' } },
        required: ['path', 'content'],
      },
    },
  },
  run_command: {
    type: 'function',
    function: {
      name: 'run_command',
      description: 'ワークスペースでコマンドを実行する。実行シェルはシステムプロンプトの実行環境に従う。purpose=verify は検証証拠として記録される。description（何をするコマンドか・意図の1文）は必須で、欠けていると実行せず差し戻される',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string' },
          description: {
            type: 'string',
            description: '必須。このコマンドが何をするか・意図を、ユーザーの回答言語で1文で書く（例:「テストを実行して修正が通るか確認する」）。承認カードとコマンド履歴に表示される',
          },
          purpose: { type: 'string', enum: ['verify', 'other'] },
        },
        required: ['command', 'description'],
      },
    },
  },
  web_fetch: { type: 'function', function: { name: 'web_fetch', description: 'Webページを取得して本文テキストを読む。SPAはbrowser_textを使う', parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] } } },
  browser_text: { type: 'function', function: { name: 'browser_text', description: 'CDP接続したChromeからレンダリング後のページテキストを取得する（SPA用）', parameters: { type: 'object', properties: { port: { type: 'number' }, urlIncludes: { type: 'string' } } } } },
  excel_read: { type: 'function', function: { name: 'excel_read', description: 'Excel設計書(.xlsx)を読み、シート・セル単位の仕様チェックリストとして返す', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } },
  git_status: { type: 'function', function: { name: 'git_status', description: 'gitの状態とdiff要約を取得する', parameters: { type: 'object', properties: {} } } },
  verify_commands: { type: 'function', function: { name: 'verify_commands', description: 'ワークスペースの検証コマンド候補（テスト/ビルド等）を検出する', parameters: { type: 'object', properties: {} } } },
  gui_foreground: { type: 'function', function: { name: 'gui_foreground', description: '前面ウィンドウのタイトル等を取得する。GUI操作前に必ず確認', parameters: { type: 'object', properties: {} } } },
  gui_screenshot: { type: 'function', function: { name: 'gui_screenshot', description: '画面スクリーンショットを撮ってワークスペースに保存する', parameters: { type: 'object', properties: {} } } },
  gui_click: { type: 'function', function: { name: 'gui_click', description: '指定座標をクリック。UI Automationで要素が取れる画面ではgui_ui_invokeを優先し、これはリモートデスクトップ/ゲーム等UIAが届かない画面用。expectTitleで前面ウィンドウを照合し不一致なら入力しない', parameters: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, expectTitle: { type: 'string' } }, required: ['x', 'y'] } } },
  gui_type: { type: 'function', function: { name: 'gui_type', description: 'テキストを入力する。expectTitleで前面照合', parameters: { type: 'object', properties: { text: { type: 'string' }, expectTitle: { type: 'string' } }, required: ['text'] } } },
  gui_key: { type: 'function', function: { name: 'gui_key', description: 'キー送信。例 keys=["ctrl","s"]。expectTitleで前面照合', parameters: { type: 'object', properties: { keys: { type: 'array', items: { type: 'string' } }, expectTitle: { type: 'string' } }, required: ['keys'] } } },
  gui_ui_tree: { type: 'function', function: { name: 'gui_ui_tree', description: 'UI Automationで前面ウィンドウ配下の要素一覧（名前・種別・矩形座標・Invoke/Value可否）を取得する。GUI操作では座標クリックの前にまずこれで要素矩形を確認すること。要素が取れない画面（リモートデスクトップ/ゲーム/Canvas）でのみ座標クリックへ落とす', parameters: { type: 'object', properties: { maxElements: { type: 'number', description: '取得上限（既定200、最大1000）' }, maxDepth: { type: 'number', description: '深さ上限（既定6、最大20）' }, expectTitle: { type: 'string' } } } } },
  gui_ui_find: { type: 'function', function: { name: 'gui_ui_find', description: 'UI Automationで要素を名前部分一致＋種別（Button/Edit等）で検索し矩形を返す。座標クリックの前に要素位置の確認に使う', parameters: { type: 'object', properties: { name: { type: 'string', description: '要素名の部分一致' }, controlType: { type: 'string', description: 'Button/Edit/CheckBox等の種別' }, expectTitle: { type: 'string' } } } } },
  gui_ui_invoke: { type: 'function', function: { name: 'gui_ui_invoke', description: 'UI AutomationのInvokeパターンでボタン等を押す（無ければ要素矩形の中心クリックへ自動フォールバック）。座標を推定してgui_clickするより優先すること。expectTitleで前面照合', parameters: { type: 'object', properties: { name: { type: 'string' }, controlType: { type: 'string' }, expectTitle: { type: 'string' } } } } },
  gui_ui_set_value: { type: 'function', function: { name: 'gui_ui_set_value', description: 'UI AutomationのValueパターンで入力欄へテキストを設定する（無ければフォーカス＋入力へ自動フォールバック）。expectTitleで前面照合', parameters: { type: 'object', properties: { name: { type: 'string' }, controlType: { type: 'string' }, text: { type: 'string' }, expectTitle: { type: 'string' } }, required: ['text'] } } },
  conflict_list: { type: 'function', function: { name: 'conflict_list', description: 'マージ競合ファイル一覧', parameters: { type: 'object', properties: {} } } },
  conflict_read: { type: 'function', function: { name: 'conflict_read', description: '競合ファイルのours/theirs/baseと競合区間を読む', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } },
  conflict_resolve: { type: 'function', function: { name: 'conflict_resolve', description: '競合を解決する。contentに解決後全文、またはstrategy=ours/theirs。競合マーカー残しは拒否される', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' }, strategy: { type: 'string' } }, required: ['path'] } } },
  review_diff: { type: 'function', function: { name: 'review_diff', description: '現在のdiffに決定的コードレビュー（console残し・秘密情報・テスト無し等）をかける', parameters: { type: 'object', properties: {} } } },
  set_phase: {
    type: 'function',
    function: {
      name: 'set_phase',
      description: '作業フェーズを進める。investigate→plan→implement→verify→report の順。verifyからimplementへ戻るのは可',
      parameters: {
        type: 'object',
        properties: {
          phase: { type: 'string', enum: ['plan', 'implement', 'verify', 'report'] },
          summary: { type: 'string', description: 'このフェーズで分かったこと・計画の要約' },
          unit: {
            type: 'object',
            description: 'implementへ進むとき必須に近い: 今回の1実装単位の見積もり。上限（既定 ファイル5件/変更300行/推定8000トークン）超えは分割ゲートで差し戻される',
            properties: {
              files: { type: 'array', items: { type: 'string' } },
              estimatedLines: { type: 'number' },
              contextTokens: { type: 'number' },
            },
          },
        },
        required: ['phase', 'summary'],
      },
    },
  },
  finish: {
    type: 'function',
    function: {
      name: 'finish',
      description: 'タスクを完了として納品する。検証証拠がない場合はunverifiedに未確認事項を必ず書く',
      parameters: {
        type: 'object',
        properties: {
          summary: { type: 'string', description: 'やったことの要約' },
          unverified: { type: 'array', items: { type: 'string' }, description: '検証できていない事項' },
        },
        required: ['summary'],
      },
    },
  },
};

// フェーズごとに使えるツール（調査中は編集させない）
export const PHASE_TOOLS = {
  investigate: ['list_files', 'read_file', 'search_text', 'web_fetch', 'browser_text', 'excel_read', 'git_status', 'conflict_list', 'conflict_read', 'review_diff', 'verify_commands', 'set_phase'],
  plan: ['list_files', 'read_file', 'search_text', 'web_fetch', 'excel_read', 'git_status', 'verify_commands', 'set_phase'],
  implement: ['list_files', 'read_file', 'search_text', 'web_fetch', 'excel_read', 'git_status', 'gui_foreground', 'gui_screenshot', 'gui_ui_tree', 'gui_ui_find', 'gui_ui_invoke', 'gui_ui_set_value', 'gui_click', 'gui_type', 'gui_key', 'conflict_list', 'conflict_read', 'conflict_resolve', 'review_diff', 'apply_patch', 'create_file', 'run_command', 'set_phase'],
  verify: ['list_files', 'read_file', 'search_text', 'browser_text', 'git_status', 'gui_foreground', 'gui_screenshot', 'conflict_list', 'review_diff', 'verify_commands', 'run_command', 'set_phase', 'finish'],
  report: ['finish'],
};
