// Kinomi Web UI 用の依存なしマークダウンレンダラー。
// 安全方針: 入力は必ずHTMLエスケープしてから変換する。生HTMLは通さず、
// リンクは http/https/mailto/相対パス/アンカーだけを許可する
// （javascript: や data: 等はリンク化しない）。

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function isSafeUrl(rawUrl) {
  const url = String(rawUrl || '').trim().replace(/&amp;/g, '&');
  if (!url) return false;
  if (/^(https?:\/\/|mailto:)/i.test(url)) return true;
  if (/^[#/?]/.test(url)) return true; // アンカー・絶対/相対パス・クエリ
  if (/^\.{1,2}\//.test(url)) return true;
  // スキームなしの相対参照（例: docs/page.html）。コロンを含むものは弾く
  return !/^[a-z][a-z0-9+.-]*:/i.test(url) && !url.includes(':');
}

// インライン変換。入力はエスケープ済みテキスト。
function renderInline(escaped) {
  const stash = [];
  const keep = (html) => {
    stash.push(html);
    return `\u0000${stash.length - 1}\u0000`;
  };
  let s = escaped;
  // インラインコード（中身は変換しない）
  s = s.replace(/`([^`\n]+)`/g, (_, code) => keep(`<code>${code}</code>`));
  // 画像
  s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+&quot;[^&]*&quot;)?\)/g, (m, alt, url) =>
    (isSafeUrl(url) && /^https?:\/\//i.test(url.replace(/&amp;/g, '&'))
      ? keep(`<img src="${url}" alt="${alt}" loading="lazy">`)
      : m));
  // リンク
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+&quot;[^&]*&quot;)?\)/g, (m, label, url) =>
    (isSafeUrl(url)
      ? keep(`<a href="${url}" target="_blank" rel="noopener noreferrer">${renderInline(label)}</a>`)
      : label));
  // 裸URLの自動リンク
  s = s.replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, (m, pre, url) => {
    const trail = url.match(/[.,;:!?。、）」]+$/);
    const core = trail ? url.slice(0, -trail[0].length) : url;
    const rest = trail ? trail[0] : '';
    return `${pre}${keep(`<a href="${core}" target="_blank" rel="noopener noreferrer">${core}</a>`)}${rest}`;
  });
  // 太字・斜体・打ち消し
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/__([^_\n]+)__/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  s = s.replace(/(^|[^_])_([^_\n]+)_/g, '$1<em>$2</em>');
  s = s.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
  // 退避した断片を戻す
  s = s.replace(/\u0000(\d+)\u0000/g, (_, i) => stash[Number(i)] ?? '');
  return s;
}

const inline = (text) => renderInline(escapeHtml(text));

function splitTableRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  return s.split('|').map((c) => c.trim());
}

function isTableSeparator(line) {
  const cells = splitTableRow(line);
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

function tableAlign(cell) {
  if (cell.startsWith(':') && cell.endsWith(':')) return 'center';
  if (cell.endsWith(':')) return 'right';
  return '';
}

// リスト行を {indent, ordered, checked(null=通常), text} に分解。違えばnull。
function parseListItem(line) {
  const m = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
  if (!m) return null;
  const indent = m[1].replace(/\t/g, '  ').length;
  const ordered = /\d/.test(m[2]);
  let text = m[3];
  let checked = null;
  const task = text.match(/^\[([ xX])\]\s+(.*)$/);
  if (task && !ordered) {
    checked = task[1].toLowerCase() === 'x';
    text = task[2];
  }
  return { indent, ordered, checked, text };
}

// 連続するリスト行群を入れ子HTMLへ。インデントで階層を決める簡易版。
function renderList(items) {
  let html = '';
  const stack = []; // {indent, tag}
  const closeTo = (indent) => {
    while (stack.length && stack[stack.length - 1].indent > indent) {
      html += `</li></${stack.pop().tag}>`;
    }
  };
  for (const item of items) {
    const tag = item.ordered ? 'ol' : 'ul';
    const top = stack[stack.length - 1];
    if (!top || item.indent > top.indent) {
      html += `<${tag}${item.checked !== null ? ' class="task-list"' : ''}>`;
      stack.push({ indent: item.indent, tag });
    } else {
      closeTo(item.indent);
      const now = stack[stack.length - 1];
      if (!now || now.indent < item.indent) {
        html += `<${tag}${item.checked !== null ? ' class="task-list"' : ''}>`;
        stack.push({ indent: item.indent, tag });
      } else if (now.tag !== tag) {
        html += `</li></${stack.pop().tag}><${tag}>`;
        stack.push({ indent: item.indent, tag });
      } else {
        html += '</li>';
      }
    }
    const box = item.checked !== null
      ? `<input type="checkbox" disabled${item.checked ? ' checked' : ''}> `
      : '';
    html += `<li${item.checked !== null ? ' class="task-item"' : ''}>${box}${inline(item.text)}`;
  }
  while (stack.length) html += `</li></${stack.pop().tag}>`;
  return html;
}

export function renderMarkdown(source) {
  const lines = String(source ?? '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    // コードフェンス（未閉じでも末尾までコードとして扱い崩壊させない）
    const fence = line.match(/^\s*(```+|~~~+)\s*([\w+-]*)\s*$/);
    if (fence) {
      const marker = fence[1][0];
      const lang = fence[2] || '';
      const buf = [];
      i += 1;
      while (i < lines.length && !new RegExp(`^\\s*${marker === '`' ? '```' : '~~~'}`).test(lines[i])) {
        buf.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1; // 閉じフェンス
      out.push(
        '<div class="code-block">'
        + `<div class="code-head"><span class="code-lang">${escapeHtml(lang || 'code')}</span>`
        + '<button type="button" class="code-copy" data-copy-code>コピー</button></div>'
        + `<pre><code>${escapeHtml(buf.join('\n'))}</code></pre></div>`,
      );
      continue;
    }
    if (!line.trim()) { i += 1; continue; }
    // 見出し
    const heading = line.match(/^(#{1,6})\s+(.*?)\s*#*\s*$/);
    if (heading) {
      const level = heading[1].length;
      out.push(`<h${level}>${inline(heading[2])}</h${level}>`);
      i += 1;
      continue;
    }
    // 水平線
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      out.push('<hr>');
      i += 1;
      continue;
    }
    // 表（ヘッダ行＋区切り行）
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const head = splitTableRow(line);
      const aligns = splitTableRow(lines[i + 1]).map(tableAlign);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        rows.push(splitTableRow(lines[i]));
        i += 1;
      }
      const cell = (tag, text, idx) =>
        `<${tag}${aligns[idx] ? ` style="text-align:${aligns[idx]}"` : ''}>${inline(text ?? '')}</${tag}>`;
      out.push(
        '<div class="table-wrap"><table><thead><tr>'
        + head.map((h, idx) => cell('th', h, idx)).join('')
        + '</tr></thead><tbody>'
        + rows.map((r) => `<tr>${head.map((_, idx) => cell('td', r[idx], idx)).join('')}</tr>`).join('')
        + '</tbody></table></div>',
      );
      continue;
    }
    // 引用
    if (/^\s*>\s?/.test(line)) {
      const buf = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        buf.push(lines[i].replace(/^\s*>\s?/, ''));
        i += 1;
      }
      out.push(`<blockquote>${renderMarkdown(buf.join('\n'))}</blockquote>`);
      continue;
    }
    // リスト
    if (parseListItem(line)) {
      const items = [];
      while (i < lines.length) {
        const item = parseListItem(lines[i]);
        if (item) { items.push(item); i += 1; continue; }
        // 継続行（インデントされた通常行）は直前項目へ連結
        if (items.length && /^\s{2,}\S/.test(lines[i]) && lines[i].trim()) {
          items[items.length - 1].text += `\n${lines[i].trim()}`;
          i += 1;
          continue;
        }
        break;
      }
      out.push(renderList(items));
      continue;
    }
    // 段落（空行・他ブロック開始まで）
    const buf = [line.trim()];
    i += 1;
    while (i < lines.length && lines[i].trim()
      && !/^\s*(```+|~~~+)/.test(lines[i])
      && !/^#{1,6}\s+/.test(lines[i])
      && !/^\s*>\s?/.test(lines[i])
      && !parseListItem(lines[i])
      && !/^\s*([-*_])(\s*\1){2,}\s*$/.test(lines[i])
      && !(lines[i].includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]))) {
      buf.push(lines[i].trim());
      i += 1;
    }
    out.push(`<p>${buf.map((l) => inline(l)).join('<br>')}</p>`);
  }
  return out.join('\n');
}
