// Chrome DevTools Protocol クライアント（Node標準WebSocket）。
// 前提: Chromeを --remote-debugging-port=9222 で起動していること。
// 用途: 作ったものの動作確認、SPAのレンダリング後テキスト取得、スクリーンショット。

export async function listTargets(port = 9222, { host = '127.0.0.1', fetchImpl = fetch } = {}) {
  let res;
  try {
    res = await fetchImpl(`http://${host}:${port}/json/list`);
  } catch (err) {
    throw new Error(
      `Chromeに接続できません (http://${host}:${port})。` +
      `Chromeを --remote-debugging-port=${port} つきで起動してください: ${err.message}`);
  }
  if (!res.ok) throw new Error(`Chromeのターゲット一覧取得に失敗: HTTP ${res.status}`);
  return res.json();
}

function cdpCall(wsUrl, method, params = {}, { timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const id = 1;
    const timer = setTimeout(() => {
      try { ws.close(); } catch { /* noop */ }
      reject(new Error(`CDPタイムアウト: ${method}`));
    }, timeoutMs);
    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({ id, method, params }));
    });
    ws.addEventListener('message', (event) => {
      let data;
      try { data = JSON.parse(event.data); } catch { return; }
      if (data.id !== id) return;
      clearTimeout(timer);
      try { ws.close(); } catch { /* noop */ }
      if (data.error) reject(new Error(`CDPエラー ${method}: ${data.error.message || JSON.stringify(data.error)}`));
      else resolve(data.result);
    });
    ws.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new Error(`CDP接続失敗: ${wsUrl}（Chromeが起動しているか確認してください）`));
    });
  });
}

export async function evaluate(wsUrl, expression, options = {}) {
  const result = await cdpCall(wsUrl, 'Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  }, options);
  if (result.exceptionDetails) {
    const desc = result.exceptionDetails.exception?.description || result.exceptionDetails.text;
    throw new Error(`ページ内JSエラー: ${desc}`);
  }
  return result.result?.value;
}

// PNGスクリーンショットのbase64を返す
export async function screenshot(wsUrl, options = {}) {
  await cdpCall(wsUrl, 'Page.enable', {}, options).catch(() => {});
  const result = await cdpCall(wsUrl, 'Page.captureScreenshot', {
    format: 'png',
    fromSurface: true,
  }, options);
  return result.data;
}

// SPAのレンダリング後テキスト取得
export async function getPageText(port = 9222, { host = '127.0.0.1', urlIncludes = '', waitMs = 0, fetchImpl } = {}) {
  const targets = await listTargets(port, { host, fetchImpl });
  const pages = targets.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  const target = urlIncludes
    ? pages.find((t) => t.url.includes(urlIncludes))
    : pages[0];
  if (!target) {
    throw new Error(urlIncludes
      ? `URLに「${urlIncludes}」を含むページがChromeにありません（開いているページ: ${pages.map((p) => p.url).join(', ') || 'なし'}）`
      : 'Chromeに開いているページがありません');
  }
  if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
  const text = await evaluate(target.webSocketDebuggerUrl,
    'document.body ? document.body.innerText : ""');
  return { url: target.url, title: target.title, text: text || '', fetchedAt: new Date().toISOString() };
}
