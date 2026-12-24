// 長期記憶: アカウント/プロジェクト/スレッドの3層をJSON保存し、
// キーワードスコアリング（部分文字列＋2gram）で想起する。
// 秘密情報らしい文字列は保存を拒否する（記憶に秘密を入れない）。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const MEMORY_LAYERS = ['account', 'project', 'thread'];

// 秘密情報らしいパターン。値そのものが含まれていそうなものを弾く。
// 「パスワードを変更した」のような言及だけの文は通すため、
// キー名＋区切り＋値、既知のトークン形式、長いランダム文字列を対象にする。
const SECRET_PATTERNS = [
  // api_key: xxx / token=xxx / password: xxx など
  /\b(api[_-]?key|access[_-]?token|auth[_-]?token|token|secret|password|passwd|credential|private[_-]?key)\b\s*[:=]\s*\S+/i,
  // パスワードはxxx / トークン：xxx
  /(パスワード|暗証番号|秘密鍵|アクセストークン|APIキー)\s*(は|：|:|=)\s*\S+/,
  // Bearer xxx
  /\bBearer\s+[A-Za-z0-9._\-]{8,}/,
  // 既知のトークン形式
  /\b(sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{16})\b/,
  // PEM秘密鍵
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  // 長いランダム文字列（英数字混在32文字以上）
  /\b(?=[A-Za-z0-9+/=_-]*\d)(?=[A-Za-z0-9+/=_-]*[a-z])(?=[A-Za-z0-9+/=_-]*[A-Z])[A-Za-z0-9+/=_-]{32,}\b/,
];

export function looksLikeSecret(text) {
  return SECRET_PATTERNS.some((re) => re.test(String(text)));
}

function normalize(text) {
  return String(text).toLowerCase().replace(/\s+/g, ' ').trim();
}

// 検索用トークン: 英数字の単語＋日本語部分の2gram
function tokens(text) {
  const s = normalize(text);
  const out = new Set();
  for (const word of s.match(/[a-z0-9_.\-]{2,}/g) || []) out.add(word);
  const ja = s.replace(/[a-z0-9_.\-\s]/g, '');
  for (let i = 0; i + 1 < ja.length; i++) out.add(ja.slice(i, i + 2));
  if (ja.length === 1) out.add(ja);
  return out;
}

function score(query, item) {
  const q = normalize(query);
  const body = normalize(item.text);
  let s = 0;
  if (q && body.includes(q)) s += 10;
  const qt = tokens(query);
  const bt = tokens(item.text);
  for (const t of qt) if (bt.has(t)) s += t.length >= 3 ? 2 : 1;
  return s;
}

export function createMemoryStore(file) {
  function load() {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      return Array.isArray(data) ? data : [];
    } catch {
      return [];
    }
  }
  function save(items) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${crypto.randomUUID()}`;
    fs.writeFileSync(tmp, JSON.stringify(items, null, 2));
    fs.renameSync(tmp, file);
  }

  function validate({ layer, project, text }) {
    if (!MEMORY_LAYERS.includes(layer)) {
      throw new Error(`layerが不正です: ${layer}（${MEMORY_LAYERS.join('/')}）`);
    }
    if (layer === 'project' && !project) {
      throw new Error('project層にはproject名が必要です');
    }
    if (!text || !String(text).trim()) throw new Error('textが必要です');
    if (looksLikeSecret(text)) {
      throw new Error('秘密情報らしい文字列を含むため記憶に保存しません');
    }
  }

  return {
    add({ layer = 'account', project = null, text, source = null } = {}) {
      validate({ layer, project, text });
      const items = load();
      const item = {
        id: crypto.randomUUID(),
        layer,
        project: layer === 'project' ? project : (project || null),
        text: String(text).trim(),
        source,
        supersededBy: null,
        supersedes: null,
        createdAt: new Date().toISOString(),
      };
      items.push(item);
      save(items);
      return item;
    },

    // 新しい決定で古いものを置き換える。古い方は消さず来歴として残す。
    supersede(oldId, { text, source = null } = {}) {
      const items = load();
      const old = items.find((i) => i.id === oldId);
      if (!old) throw new Error(`記憶が見つかりません: ${oldId}`);
      validate({ layer: old.layer, project: old.project, text });
      const item = {
        id: crypto.randomUUID(),
        layer: old.layer,
        project: old.project,
        text: String(text).trim(),
        source,
        supersededBy: null,
        supersedes: old.id,
        createdAt: new Date().toISOString(),
      };
      old.supersededBy = item.id;
      items.push(item);
      save(items);
      return item;
    },

    list({ layer, project, includeSuperseded = false } = {}) {
      return load()
        .filter((i) => includeSuperseded || !i.supersededBy)
        .filter((i) => !layer || i.layer === layer)
        .filter((i) => !project || i.project === project)
        .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    },

    get(id) {
      return load().find((i) => i.id === id) || null;
    },

    remove(id) {
      const items = load();
      const next = items.filter((i) => i.id !== id);
      if (next.length === items.length) return false;
      save(next);
      return true;
    },

    // 関連する記憶をスコア順に返す。project指定時はそのプロジェクト＋account層を対象にする
    // （プロジェクト記憶は原則そのプロジェクト内でのみ使い、account層は共通）。
    search(query, { layer, project, limit = 10, includeSuperseded = false } = {}) {
      return load()
        .filter((i) => includeSuperseded || !i.supersededBy)
        .filter((i) => !layer || i.layer === layer)
        .filter((i) => !project || i.project === project || i.layer === 'account')
        .map((i) => ({ ...i, score: score(query, i) }))
        .filter((i) => i.score > 0)
        .sort((a, b) => b.score - a.score || new Date(b.createdAt) - new Date(a.createdAt))
        .slice(0, limit);
    },
  };
}
