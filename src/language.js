// 回答言語の決定的判定。LLMには判定させず、文字種比率だけで見る。
// コードブロック・インラインコード・URL・パスは判定材料から除く
// （エラーログやコード引用が多い回答でも、説明文の言語で判定するため）。

export const LANGUAGE_NAMES = {
  ja: '日本語',
  en: 'English（英語）',
  zh: '中文（中国語）',
  ko: '한국어（韓国語）',
};

export const SUPPORTED_LANGUAGES = ['ja', 'en', 'zh', 'ko', 'auto'];

// 設定値・CLI引数を正規化する。未知の値は既定の 'ja' に倒す。
export function normalizeLanguage(value) {
  if (typeof value !== 'string') return 'ja';
  const v = value.trim().toLowerCase();
  if (v === 'auto' || v === '') return v === 'auto' ? 'auto' : 'ja';
  if (v === 'ja' || v === 'jp' || v.startsWith('ja-') || v === 'japanese' || v === '日本語') return 'ja';
  if (v === 'en' || v.startsWith('en-') || v === 'english' || v === '英語') return 'en';
  if (v === 'zh' || v.startsWith('zh-') || v === 'chinese' || v === '中文' || v === '中国語') return 'zh';
  if (v === 'ko' || v === 'kr' || v.startsWith('ko-') || v === 'korean' || v === '한국어' || v === '韓国語') return 'ko';
  return 'ja';
}

export function languageName(lang) {
  return LANGUAGE_NAMES[normalizeLanguage(lang)] || '日本語';
}

// 判定対象の散文だけを残す。コード・URL・パス・ファイル名は言語の手がかりにならない。
export function stripNonProse(text) {
  return String(text || '')
    .replace(/```[\s\S]*?(?:```|$)/g, ' ') // フェンス付きコードブロック
    .replace(/`[^`\n]*`/g, ' ') // インラインコード
    .replace(/https?:\/\/\S+/g, ' ') // URL
    .replace(/[A-Za-z]:\\[^\s]*/g, ' ') // Windowsパス
    .replace(/(?:^|\s)(?:~|\.{1,2})?\/[\w./-]+/g, ' ') // Unixパス
    .replace(/\b[\w-]+\.(?:js|mjs|cjs|ts|tsx|jsx|py|java|c|cpp|h|cs|go|rs|php|rb|vue|css|scss|html|json|ya?ml|toml|xml|md|txt|csv|xlsx?|docx?|pptx?|pdf|png|jpe?g|gif|webp|wav|mp3|mp4|zip|sh|ps1|bat|sql|env|lock)\b/gi, ' ');
}

const KANA = /[\u3040-\u309F\u30A0-\u30FF\u31F0-\u31FF]/g; // ひらがな・カタカナ
const HANGUL = /[\uAC00-\uD7A3\u1100-\u11FF]/g;
const HAN = /[\u4E00-\u9FFF\u3400-\u4DBF]/g;
const LATIN = /[A-Za-zÀ-ÖØ-öø-ÿ]/g;

function count(text, re) {
  return (text.match(re) || []).length;
}

// 文字種比率で言語を判定する。
// かな→ja、ハングル→ko、漢字のみ（かな無し）→zh寄り、ラテン→en。
export function detectLanguage(text) {
  const prose = stripNonProse(text);
  const counts = {
    kana: count(prose, KANA),
    hangul: count(prose, HANGUL),
    han: count(prose, HAN),
    latin: count(prose, LATIN),
  };
  const total = counts.kana + counts.hangul + counts.han + counts.latin;
  const ratios = {
    kana: total ? counts.kana / total : 0,
    hangul: total ? counts.hangul / total : 0,
    han: total ? counts.han / total : 0,
    latin: total ? counts.latin / total : 0,
  };
  if (total === 0) return { lang: 'unknown', confidence: 0, ratios, counts, total };

  // 言語ごとのスコア。日本語は漢字も使うので、かながある場合は漢字もja側に寄せる。
  // 逆に中国語はかな・ハングルを含まないので、漢字のみならzh。
  const scores = {
    ja: counts.kana > 0 ? counts.kana + counts.han : 0,
    ko: counts.hangul,
    zh: counts.kana === 0 && counts.hangul === 0 ? counts.han : 0,
    en: counts.latin,
  };
  // かな・ハングルが少量でもあれば、その言語の決定的な証拠になる
  // （中国語・英語の文にかな/ハングルは通常現れない）。
  if (counts.kana >= 2 && ratios.kana >= 0.03) scores.ja += total * 0.25;
  if (counts.hangul >= 2 && ratios.hangul >= 0.03) scores.ko += total * 0.25;

  const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  const [bestLang, bestScore] = ranked[0];
  const secondScore = ranked[1][1];
  if (bestScore === 0) return { lang: 'unknown', confidence: 0, ratios, counts, total };

  // 確信度: 1位の占有率と、2位との差から決める。
  const share = bestScore / (total * 1.25);
  const margin = (bestScore - secondScore) / Math.max(bestScore, 1);
  const confidence = Math.min(1, Math.max(0, share * 0.6 + margin * 0.4 + (total >= 20 ? 0.15 : 0)));

  return { lang: bestLang, confidence: Number(confidence.toFixed(3)), ratios, counts, total };
}

// 翻訳が必要か。auto指定・判定不能・短文・コード中心は翻訳しない
// （短い相づちやコードだけの回答を翻訳しても壊すだけのため）。
export function needsTranslation(text, targetLang) {
  const target = normalizeLanguage(targetLang);
  if (target === 'auto') return false;
  const raw = String(text || '');
  if (!raw.trim()) return false;
  const detected = detectLanguage(raw);
  if (detected.lang === 'unknown' || detected.lang === target) return false;
  if (detected.total < 20) return false; // 短文は判定が当てにならない
  // コード中心: 散文が全体の2割未満で、散文自体も短い場合は翻訳しない
  const proseLength = stripNonProse(raw).trim().length;
  if (proseLength < 50 && proseLength < raw.trim().length * 0.2) return false;
  if (detected.confidence < 0.35) return false;
  return true;
}

// システムプロンプトへ足す回答言語の指示。autoなら空。
export function languageInstruction(lang) {
  const target = normalizeLanguage(lang);
  if (target === 'auto') return '';
  return `\n\n回答言語:\n- 回答は必ず${languageName(target)}で書く。ユーザーの入力やエラーログ・引用が他言語でも、説明・要約・報告は${languageName(target)}にする\n- コード・コマンド・パス・URL・固有名詞・数値は翻訳せずそのまま書く`;
}
