/*
 * Kinomi Browser Bridge - service worker
 *
 * 役割:
 *  - Native Messaging (com.kinomi.host) で Kinomi 本体（Windows側）と接続し、
 *    型付き操作を受け取って対象タブへ中継する。
 *  - 許可サイトリスト（chrome.storage.local の allowedOrigins）に無い
 *    オリジンでは一切操作しない。
 *  - screenshot は tabs.captureVisibleTab で処理する。
 *  - popup からの状態照会・許可リスト操作に応答する。
 *
 * 任意のJavaScript文字列は受け付けない。操作は content.js の型付き操作のみ。
 */
'use strict';

const NATIVE_HOST = 'com.kinomi.host';
const ALLOWED_ACTIONS = ['click', 'input', 'select', 'scroll', 'waitFor', 'getText', 'screenshot'];

let nativePort = null;
let nativeError = null;

// ---- 許可サイトリスト ----

async function getAllowedOrigins() {
  const data = await chrome.storage.local.get({ allowedOrigins: [] });
  return Array.isArray(data.allowedOrigins) ? data.allowedOrigins : [];
}

async function setAllowedOrigins(origins) {
  await chrome.storage.local.set({ allowedOrigins: origins });
}

function originOf(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.origin;
  } catch {
    return null;
  }
}

async function isTabAllowed(tab) {
  const origin = tab && originOf(tab.url || '');
  if (!origin) return false;
  const allowed = await getAllowedOrigins();
  return allowed.includes(origin);
}

// ---- 操作の中継 ----

async function resolveTab(action) {
  if (action && typeof action.tabId === 'number') {
    return chrome.tabs.get(action.tabId);
  }
  const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tabs[0] || null;
}

async function sendToContent(tabId, action) {
  try {
    return await chrome.tabs.sendMessage(tabId, { type: 'kinomi:action', action });
  } catch (err) {
    // content script 未注入（許可直後・ページ遷移直後など）なら注入して再試行。
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
    return chrome.tabs.sendMessage(tabId, { type: 'kinomi:action', action });
  }
}

async function runAction(action) {
  if (!action || typeof action !== 'object' || !ALLOWED_ACTIONS.includes(action.type)) {
    return { ok: false, error: 'action-not-allowed' };
  }
  const tab = await resolveTab(action);
  if (!tab || tab.id == null) return { ok: false, error: 'no-active-tab' };
  if (!(await isTabAllowed(tab))) {
    return { ok: false, error: 'origin-not-allowed', origin: originOf(tab.url || '') };
  }
  if (action.type === 'screenshot') {
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
    return { ok: true, url: tab.url, title: tab.title, dataUrl };
  }
  return sendToContent(tab.id, action);
}

// ---- Native Messaging ----

function connectNative() {
  if (nativePort) return nativePort;
  try {
    nativePort = chrome.runtime.connectNative(NATIVE_HOST);
  } catch (err) {
    nativeError = String(err && err.message ? err.message : err);
    nativePort = null;
    return null;
  }
  nativeError = null;
  nativePort.onMessage.addListener(async (message) => {
    // 期待する形式: { id, action: { type: 'click', target: {...}, ... } }
    const id = message && message.id;
    let result;
    try {
      result = await runAction(message && message.action);
    } catch (err) {
      result = { ok: false, error: 'bridge-error: ' + (err && err.message ? err.message : String(err)) };
    }
    try {
      nativePort.postMessage({ id, result });
    } catch {
      // 切断済みなら何もしない（onDisconnect 側で後始末）
    }
  });
  nativePort.onDisconnect.addListener(() => {
    const err = chrome.runtime.lastError;
    nativeError = err ? err.message : 'native host disconnected';
    nativePort = null;
  });
  return nativePort;
}

// 起動時と popup 表示時に接続を試みる。ホスト未登録でも拡張自体は動く。
chrome.runtime.onStartup.addListener(connectNative);
chrome.runtime.onInstalled.addListener(connectNative);
connectNative();

// ---- popup とのやり取り ----

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') return false;

  (async () => {
    switch (message.type) {
      case 'kinomi:status': {
        if (!nativePort) connectNative();
        const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        const tab = tabs[0] || null;
        sendResponse({
          ok: true,
          nativeConnected: !!nativePort,
          nativeError,
          tab: tab ? { id: tab.id, title: tab.title, url: tab.url } : null,
          origin: tab ? originOf(tab.url || '') : null,
          allowed: tab ? await isTabAllowed(tab) : false,
          allowedOrigins: await getAllowedOrigins()
        });
        break;
      }
      case 'kinomi:allow-origin': {
        const origin = originOf(message.origin || '');
        if (!origin) { sendResponse({ ok: false, error: 'invalid-origin' }); break; }
        const allowed = await getAllowedOrigins();
        if (!allowed.includes(origin)) {
          allowed.push(origin);
          await setAllowedOrigins(allowed);
        }
        sendResponse({ ok: true, allowedOrigins: allowed });
        break;
      }
      case 'kinomi:remove-origin': {
        const allowed = (await getAllowedOrigins()).filter((o) => o !== message.origin);
        await setAllowedOrigins(allowed);
        sendResponse({ ok: true, allowedOrigins: allowed });
        break;
      }
      case 'kinomi:action': {
        // popup からの手動テスト用。許可チェックは runAction 内で行う。
        sendResponse(await runAction(message.action));
        break;
      }
      default:
        sendResponse({ ok: false, error: 'unknown-message' });
    }
  })().catch((err) => {
    sendResponse({ ok: false, error: String(err && err.message ? err.message : err) });
  });
  return true; // 非同期応答
});
