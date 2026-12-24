/*
 * Kinomi Browser Bridge - popup
 * 接続状態・現在のタブ・許可サイトの表示と追加/削除。
 * サイト許可は「拡張の許可リスト追加」と「Chrome のホスト権限付与」の両方を行う。
 */
'use strict';

const $ = (id) => document.getElementById(id);
let currentOrigin = null;

function send(message) {
  return chrome.runtime.sendMessage(message);
}

async function refresh() {
  const status = await send({ type: 'kinomi:status' });
  if (!status || !status.ok) {
    $('native').textContent = '取得失敗';
    $('native').className = 'value ng';
    return;
  }

  const native = $('native');
  if (status.nativeConnected) {
    native.textContent = '接続中';
    native.className = 'value ok';
  } else {
    native.textContent = '未接続' + (status.nativeError ? `（${status.nativeError}）` : '');
    native.className = 'value ng';
  }

  $('tabTitle').textContent = status.tab ? status.tab.title || '(無題)' : '-';
  $('tabUrl').textContent = status.tab ? status.tab.url || '-' : '-';
  currentOrigin = status.origin;

  const allowedState = $('allowedState');
  const allowBtn = $('allowBtn');
  if (!currentOrigin) {
    allowedState.textContent = '対象外ページ';
    allowedState.className = 'value ng';
    allowBtn.disabled = true;
    allowBtn.textContent = 'このサイトを許可する';
  } else if (status.allowed) {
    allowedState.textContent = '許可済み';
    allowedState.className = 'value ok';
    allowBtn.disabled = true;
    allowBtn.textContent = '許可済み';
  } else {
    allowedState.textContent = '未許可';
    allowedState.className = 'value ng';
    allowBtn.disabled = false;
    allowBtn.textContent = 'このサイトを許可する';
  }

  const list = $('allowedList');
  list.innerHTML = '';
  $('allowedEmpty').style.display = status.allowedOrigins.length ? 'none' : '';
  for (const origin of status.allowedOrigins) {
    const li = document.createElement('li');
    const span = document.createElement('span');
    span.textContent = origin;
    const btn = document.createElement('button');
    btn.textContent = '削除';
    btn.addEventListener('click', async () => {
      await send({ type: 'kinomi:remove-origin', origin });
      // Chrome 側のホスト権限も合わせて外す（失敗してもリスト削除は有効）。
      try {
        await chrome.permissions.remove({ origins: [origin + '/*'] });
      } catch { /* 無視 */ }
      refresh();
    });
    li.append(span, btn);
    list.appendChild(li);
  }
}

$('allowBtn').addEventListener('click', async () => {
  if (!currentOrigin) return;
  // ホスト権限はユーザー操作の文脈で要求する必要があるため popup から行う。
  const granted = await chrome.permissions.request({ origins: [currentOrigin + '/*'] });
  if (!granted) return;
  await send({ type: 'kinomi:allow-origin', origin: currentOrigin });
  refresh();
});

refresh();
