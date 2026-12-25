// Web版用の指示振り分け。src/router.js と同じ決定的判定をブラウザでも使う
// （雑談・質問はストリーミングチャット、作業指示は実行デバイス経路）。
// 判定を変えるときは src/router.js と両方を揃えること。
// 指示の振り分け: 雑談・その場の返答はワークフローに入れずLLM素通しにする。
// 決定的判定のみ（LLMに判定させない）。迷う場合はworkflowに倒す
// （作業依頼を雑談扱いして「やったふり」になるのが一番まずいため）。

// 作業動詞・作業名詞。含まれれば原則workflow。
const WORK_KEYWORDS = [
  // 作業動詞（依頼形）
  '直して', '直してください', '作って', '作ってください', '実装', '修正', '調べて', '調査して',
  '実行', 'デプロイ', 'push', 'プッシュ', 'コミット', 'commit', 'テストして', 'ビルド',
  '開いて', '操作して', '送って', '送信して', '登録して', '削除して', '作成して', '変更して',
  '確認して', '書き換えて', '追加して', '消して', '入れて', 'インストール', 'ダウンロードして',
  'アップロードして', '変換して', '生成して', 'リファクタ', 'マージ', 'リベース', '起動して',
  '止めて', '再起動', '設定して', '直しといて', 'やっといて', 'やっておいて', '進めて',
  '見ておいて', 'チェックして', '検証して', 'レビューして', '書いて', '編集して', '移動して',
  'コピーして', '保存して', '読み込んで', '取り込んで', '貼って', 'クリックして', '入力して',
  // 作業対象の名詞
  'ファイル', 'コード', 'コマンド', 'スクリプト', 'リポジトリ', 'ブランチ', 'ワークスペース',
  'フォルダ', 'ディレクトリ', '関数', 'クラス', 'バグ', 'エラー', '例外', 'ログを見',
  'データベース', 'テーブル', 'マイグレーション', 'サーバーを', 'アプリを', '画面を',
  'テスト', 'ビルド', 'デプロイ',
  // 英語の作業動詞（文頭・依頼形中心に拾う）
  'fix ', 'implement', 'refactor', 'deploy', 'please create', 'please delete', 'please run',
  'run the', 'edit ', 'update the', 'add a ', 'remove the',
];

// パスらしい文字列・拡張子・URL
const PATH_PATTERN = /(?:[A-Za-z]:\\|\/(?:[\w.-]+\/)+[\w.-]*|\.{1,2}\/[\w./-]+|~\/[\w./-]+)/;
const FILE_EXT_PATTERN = /\b[\w-]+\.(?:js|mjs|cjs|ts|tsx|jsx|py|java|c|cpp|h|cs|go|rs|php|rb|vue|css|scss|html|json|ya?ml|toml|xml|md|txt|csv|xlsx?|docx?|pptx?|pdf|png|jpe?g|gif|webp|wav|mp3|mp4|zip|sh|ps1|bat|sql|env|lock)\b/i;
const URL_PATTERN = /https?:\/\/\S+/;

// 概念・一般知識の質問（作業名詞を含んでいても質問自体が目的ならchat）
const CONCEPT_QUESTION = /(とは|って何|ってなに|何ですか|なんですか|どういう意味|どういうこと|なぜ|どうして|違いは|意味を教えて)/;
// 作業依頼の言い回し（概念質問より優先する）
const WORK_REQUEST = /(して|してください|お願い|頼む|やって|直し|作り|書き|送り|調べ|確認|実行|開い|消し|追加|変更|作成|削除|登録|実装|修正)/;

// 雑談らしい短い文（挨拶・感想・相づち・意見・一般質問）
const CHAT_PATTERNS = [
  /^(おはよう|こんにちは|こんばんは|やあ|やっほー|hello|hi|hey)[！!。.\s]*$/i,
  /^(ありがとう|ありがと|助かった|お疲れ|おつかれ|すごい|なるほど|了解|わかった|オッケー|ok|うん|そうだね|いいね|楽しみ|疲れた|眠い|暑い|寒い|腹減った|お腹すいた)/i,
  /(どう思う|どう思いますか|好き|嫌い|おすすめ|オススメ|何がいい|どっちがいい|意見を聞かせて)/,
  /(暑い|寒い|眠い|疲れた|楽しい|嬉しい|悲しい|腹減った|お腹すいた|いい天気|気持ちいい)/,
  /(天気|何時|今日は何日|何曜日|元気|調子はどう|最近どう|暇|退屈|雑談|話そう|おしゃべり)/,
  /(教えて|知ってる|知っていますか|分かりますか|わかりますか|何ですか|なんですか|ですか[？?]?$|ますか[？?]?$|だろう[？?]?$|かな[？?]?$)/,
];

// 迷う文（指示語＋曖昧な依頼など）はworkflowに倒す
const AMBIGUOUS_PATTERNS = [
  /^(あれ|これ|それ|あの件|例の)/,
  /(どうなった|どうなってる|進捗|状況は|終わった|できた|まだ)/,
  /^(お願い|頼んだ|よろしく|やって|進めて|見て|確認|チェック)[！!。.\s]*$/,
];

export function classifyInstruction(text, { hasAttachments = false } = {}) {
  const t = String(text || '').trim();
  if (hasAttachments) return { route: 'workflow', reason: '添付あり（コンテキスト作業前提）' };
  if (!t) return { route: 'workflow', reason: '空の指示（安全側）' };
  if (t.length > 200) return { route: 'workflow', reason: '長文（200文字超）' };

  const lower = t.toLowerCase();
  const hasPath = PATH_PATTERN.test(t) || FILE_EXT_PATTERN.test(t);
  const hasUrl = URL_PATTERN.test(t);
  const workKeyword = WORK_KEYWORDS.find((k) => lower.includes(k.toLowerCase()));

  // URL付きは「見てきて」系の作業依頼であることが多い。単体でも取得作業が要る。
  if (hasUrl) return { route: 'workflow', reason: 'URLを含む（取得・確認作業の可能性）' };
  if (hasPath) return { route: 'workflow', reason: 'パス・ファイル名らしい文字列を含む' };

  // 概念質問は、作業依頼の言い回しが無ければchat（例:「コミットとは何ですか」）
  if (CONCEPT_QUESTION.test(t) && !/(して|してください|お願い)/.test(t.replace(/教えて/g, ''))) {
    return { route: 'chat', reason: '概念・一般知識の質問' };
  }

  if (workKeyword) return { route: 'workflow', reason: `作業キーワード「${workKeyword.trim()}」を含む` };

  if (AMBIGUOUS_PATTERNS.some((p) => p.test(t))) {
    return { route: 'workflow', reason: '曖昧な指示（安全側でワークフロー）' };
  }

  if (CHAT_PATTERNS.some((p) => p.test(t))) {
    return { route: 'chat', reason: '挨拶・感想・一般質問らしい短文' };
  }

  // 短い疑問文はその場の返答で足りることが多い
  if (t.length <= 60 && /[？?]$/.test(t) && !WORK_REQUEST.test(t)) {
    return { route: 'chat', reason: '短い質問文' };
  }

  // 判定できないものはworkflowに倒す
  return { route: 'workflow', reason: '判定不能（安全側でワークフロー）' };
}
