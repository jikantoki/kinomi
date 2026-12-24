// Kinomi ライブラリ（スキル/パイプライン/マクロ）の純粋ロジック。
//
// ユーザーごとに登録できる再利用部品:
//   skill    … プロンプト＋使うツールの組（エージェントへの指示テンプレート）
//   pipeline … 指示/マクロ/スキルを順に実行する手順
//   macro    … src/macro.js 互換の決定的ステップ列（command/wait/gui/tool）
// ここにはフォーム⇄content変換・検証・テンプレートだけを置き、
// DOM操作とAPI呼び出しは app.js 側で行う。NodeテストからはESM importできる。
// ブラウザでは window.KinomiLibrary としても公開する。

export const LIBRARY_TYPES = ['skill', 'pipeline', 'macro'];

export const TYPE_LABELS = {
  skill: 'スキル',
  pipeline: 'パイプライン',
  macro: 'マクロ',
};

export const PIPELINE_STEP_KINDS = [
  { value: 'instruction', label: '指示' },
  { value: 'macro', label: 'マクロ' },
  { value: 'skill', label: 'スキル' },
];

// src/macro.js の MACRO_STEP_TYPES と揃える
export const MACRO_STEP_TYPES = [
  { value: 'command', label: 'コマンド' },
  { value: 'wait', label: '待機（秒）' },
  { value: 'gui', label: 'GUI操作' },
  { value: 'tool', label: 'ツール' },
];

export function isLibraryType(type) {
  return LIBRARY_TYPES.includes(type);
}

export function stepKindsFor(type) {
  if (type === 'pipeline') return PIPELINE_STEP_KINDS;
  if (type === 'macro') return MACRO_STEP_TYPES;
  return [];
}

function splitCsv(text) {
  return String(text || '')
    .split(/[,、\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

// 空の編集フォーム。種類を切り替えたときの初期状態。
export function emptyForm(type = 'skill') {
  const t = isLibraryType(type) ? type : 'skill';
  return {
    id: '',
    type: t,
    name: '',
    description: '',
    prompt: '',
    toolsText: '',
    paramsText: '',
    steps: t === 'skill' ? [] : [{ kind: stepKindsFor(t)[0].value, text: '' }],
  };
}

// サーバー項目 {id,type,name,description,content} → 編集フォーム
export function itemToForm(item = {}) {
  const type = isLibraryType(item.type) ? item.type : 'skill';
  const content = (item.content && typeof item.content === 'object') ? item.content : {};
  const form = emptyForm(type);
  form.id = String(item.id || '');
  form.name = String(item.name || '');
  form.description = String(item.description || '');

  if (type === 'skill') {
    form.prompt = String(content.prompt || '');
    form.toolsText = (Array.isArray(content.tools) ? content.tools : []).join(', ');
  } else if (type === 'pipeline') {
    const steps = Array.isArray(content.steps) ? content.steps : [];
    form.steps = steps.length
      ? steps.map((s) => ({
        kind: PIPELINE_STEP_KINDS.some((k) => k.value === s?.kind) ? s.kind : 'instruction',
        text: String(s?.text ?? s?.instruction ?? s?.name ?? ''),
      }))
      : form.steps;
  } else if (type === 'macro') {
    const params = Array.isArray(content.params) ? content.params : [];
    form.paramsText = params
      .map((p) => (typeof p === 'string' ? p : String(p?.name || '')))
      .filter(Boolean)
      .join(', ');
    const steps = Array.isArray(content.steps) ? content.steps : [];
    form.steps = steps.length
      ? steps.map((s) => macroStepToRow(s))
      : form.steps;
  }
  return form;
}

// src/macro.js のステップ → フォーム行 {kind, text}
function macroStepToRow(step = {}) {
  const kind = MACRO_STEP_TYPES.some((k) => k.value === step.type) ? step.type : 'command';
  let text = '';
  if (kind === 'command') text = String(step.command || '');
  else if (kind === 'wait') {
    const seconds = step.seconds !== undefined
      ? Number(step.seconds)
      : (step.ms !== undefined ? Number(step.ms) / 1000 : '');
    text = seconds === '' || Number.isNaN(seconds) ? '' : String(seconds);
  } else if (kind === 'gui') text = String(step.action || '');
  else if (kind === 'tool') text = String(step.name || step.tool || '');
  return { kind, text };
}

// フォーム行 → src/macro.js 互換ステップ
function rowToMacroStep(row) {
  const text = String(row.text || '').trim();
  switch (row.kind) {
    case 'wait': return { type: 'wait', seconds: Number(text) };
    case 'gui': return { type: 'gui', action: text };
    case 'tool': return { type: 'tool', name: text };
    case 'command':
    default: return { type: 'command', command: text };
  }
}

// フォーム検証。エラー文字列の配列を返す（空なら妥当）。
export function validateForm(form = {}) {
  const errors = [];
  if (!isLibraryType(form.type)) errors.push(`種類が不正です: ${form.type}`);
  if (!String(form.name || '').trim()) errors.push('名前が必要です');

  if (form.type === 'skill') {
    if (!String(form.prompt || '').trim()) errors.push('プロンプトが必要です');
  }

  if (form.type === 'pipeline' || form.type === 'macro') {
    const steps = Array.isArray(form.steps) ? form.steps : [];
    const filled = steps.filter((s) => String(s?.text || '').trim());
    if (!filled.length) errors.push('ステップが1件以上必要です');
    const kinds = stepKindsFor(form.type).map((k) => k.value);
    steps.forEach((s, i) => {
      if (!kinds.includes(s?.kind)) errors.push(`ステップ${i + 1}の種別が不正です: ${s?.kind}`);
      if (form.type === 'macro' && s?.kind === 'wait' && String(s.text || '').trim()) {
        const n = Number(s.text);
        if (!Number.isFinite(n) || n < 0) errors.push(`ステップ${i + 1}の待機秒数は0以上の数で入力してください`);
      }
    });
  }

  if (form.type === 'macro') {
    const params = splitCsv(form.paramsText);
    const seen = new Set();
    for (const p of params) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(p)) {
        errors.push(`パラメータ名が不正です: ${p}（英字・数字・アンダースコア、先頭は英字か_）`);
      } else if (seen.has(p)) {
        errors.push(`パラメータ名が重複しています: ${p}`);
      }
      seen.add(p);
    }
  }
  return errors;
}

// フォーム → POST/PUT /api/library のペイロード。不正なら Error。
export function formToPayload(form = {}) {
  const errors = validateForm(form);
  if (errors.length) throw new Error(errors.join(' / '));

  const payload = {
    type: form.type,
    name: String(form.name).trim(),
    description: String(form.description || '').trim(),
    content: {},
  };

  if (form.type === 'skill') {
    payload.content = {
      prompt: String(form.prompt).trim(),
      tools: splitCsv(form.toolsText),
    };
  } else if (form.type === 'pipeline') {
    payload.content = {
      steps: form.steps
        .filter((s) => String(s.text || '').trim())
        .map((s) => ({ kind: s.kind, text: String(s.text).trim() })),
    };
  } else if (form.type === 'macro') {
    payload.content = {
      params: splitCsv(form.paramsText).map((name) => ({ name })),
      steps: form.steps
        .filter((s) => String(s.text || '').trim())
        .map(rowToMacroStep),
    };
  }
  return payload;
}

// 一覧の検索絞り込み（名前・説明の部分一致、大文字小文字無視）
export function filterItems(items = [], query = '') {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return [...items];
  return items.filter((item) => [item.name, item.description]
    .some((v) => String(v || '').toLowerCase().includes(q)));
}

// 一覧カード用の1行要約
export function summarizeItem(item = {}) {
  const content = (item.content && typeof item.content === 'object') ? item.content : {};
  if (item.type === 'skill') {
    const tools = Array.isArray(content.tools) && content.tools.length
      ? ` / ツール: ${content.tools.join(', ')}` : '';
    return `${String(content.prompt || '').slice(0, 80)}${tools}`;
  }
  if (item.type === 'pipeline' || item.type === 'macro') {
    const steps = Array.isArray(content.steps) ? content.steps : [];
    return `${steps.length}ステップ`;
  }
  return '';
}

// ---- テンプレート例（「例を入れる」ボタン用） ----

export const TEMPLATES = {
  skill: {
    name: 'バグ修正スキル',
    description: '再現→原因特定→最小修正→検証の型',
    prompt: [
      'バグを修正してください。手順:',
      '1. まず再現手順を確認し、失敗するテストかコマンドで再現する',
      '2. 原因を特定してから、最小限の修正を入れる（関係ない変更を混ぜない）',
      '3. 修正後に再現手順と既存テストを実行し、結果を証拠として報告する',
      '確認できていないことは「未確認」と明言すること。',
    ].join('\n'),
    toolsText: 'search_text, read_file, apply_patch, run_command',
    paramsText: '',
    steps: [],
  },
  pipeline: {
    name: '朝の確認パイプライン',
    description: 'メール・予定・ビルドを順に確認する',
    prompt: '',
    toolsText: '',
    paramsText: '',
    steps: [
      { kind: 'instruction', text: '未読メールを確認し、重要なものだけ要約して' },
      { kind: 'instruction', text: '今日の予定を時刻順に一覧にして' },
      { kind: 'macro', text: 'ビルド確認' },
    ],
  },
  macro: {
    name: 'ビルド確認',
    description: '依存インストールからテストまで',
    prompt: '',
    toolsText: '',
    paramsText: 'workspace',
    steps: [
      { kind: 'command', text: 'npm install' },
      { kind: 'wait', text: '2' },
      { kind: 'command', text: 'npm test' },
    ],
  },
};

// テンプレートを編集フォームとして返す（新規作成として扱うため id は空）
export function templateForm(type) {
  const t = isLibraryType(type) ? type : 'skill';
  const tpl = TEMPLATES[t];
  return {
    ...emptyForm(t),
    name: tpl.name,
    description: tpl.description,
    prompt: tpl.prompt,
    toolsText: tpl.toolsText,
    paramsText: tpl.paramsText,
    steps: tpl.steps.map((s) => ({ ...s })),
  };
}

if (typeof window !== 'undefined') {
  window.KinomiLibrary = {
    LIBRARY_TYPES, TYPE_LABELS, PIPELINE_STEP_KINDS, MACRO_STEP_TYPES,
    isLibraryType, stepKindsFor, emptyForm, itemToForm, validateForm,
    formToPayload, filterItems, summarizeItem, TEMPLATES, templateForm,
  };
}
