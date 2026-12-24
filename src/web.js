// Web参照（静的取得）: タイトル・本文・リンク抽出とSPA判定。
// 動的コンテンツは cdp.js の getPageText でレンダリング後に取る。
import { decodeEntities } from './excel.js';

const DEFAULT_MAX_CHARS = 20000;

function stripTags(html) {
  return html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|iframe)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|section|article|header|footer|main)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
}

function normalizeText(text) {
  return decodeEntities(text)
    .split('\n')
    .map((line) => line.replace(/[ \t　]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

export async function fetchWebPage(url, { fetchImpl = fetch, maxChars = DEFAULT_MAX_CHARS } = {}) {
  const parsed = new URL(url);
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error(`http/https 以外のURLは取得しません: ${url}`);
  }
  const fetchedAt = new Date().toISOString();
  const res = await fetchImpl(url, {
    headers: { 'User-Agent': 'Kinomi/0.2 (+local agent)' },
    redirect: 'follow',
  });
  if (!res.ok) throw new Error(`Web取得失敗 ${res.status}: ${url}`);
  const html = await res.text();
  const finalUrl = res.url || url;

  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? normalizeText(stripTags(titleMatch[1])) : '';
  const scriptCount = (html.match(/<script\b/gi) || []).length;

  const links = [];
  const seen = new Set();
  for (const m of html.matchAll(/<a\b[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi)) {
    let href;
    try { href = new URL(decodeEntities(m[1]), finalUrl).href; } catch { continue; }
    if (!/^https?:/.test(href) || seen.has(href)) continue;
    seen.add(href);
    links.push({ href, text: normalizeText(stripTags(m[2])).slice(0, 120) });
    if (links.length >= 200) break;
  }

  const bodyMatch = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(html);
  let text = normalizeText(stripTags(bodyMatch ? bodyMatch[1] : html));
  const truncated = text.length > maxChars;
  if (truncated) text = `${text.slice(0, maxChars)}\n... [以降省略]`;

  // 本文が極端に短くscriptが多い = SPAでJS実行後でないと中身が無い可能性
  const spaLikely = text.length < 200 && scriptCount >= 3;

  return { url, finalUrl, status: res.status, title, text, links, scriptCount, spaLikely, truncated, fetchedAt };
}
