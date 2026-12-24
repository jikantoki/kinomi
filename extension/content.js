/*
 * Kinomi Browser Bridge - content script
 *
 * 型付き操作のみを受け付ける。任意のJavaScript文字列は実行しない。
 * 操作: click / input / select / scroll / waitFor / getText
 * （screenshot は background.js 側で tabs.captureVisibleTab を使う）
 *
 * 安全判定（isSensitiveInput / isDangerousLabel）は純粋関数として切り出し、
 * Node のテストから vm 経由で読み込めるようにしてある。
 */
(function () {
  'use strict';

  // ---- 安全判定（純粋関数） ----

  var SENSITIVE_AUTOCOMPLETE = [
    'current-password', 'new-password', 'one-time-code',
    'cc-number', 'cc-csc', 'cc-exp', 'cc-exp-month', 'cc-exp-year',
    'cc-name', 'cc-type', 'transaction-amount', 'transaction-currency'
  ];

  var SENSITIVE_NAME_PATTERN =
    /(pass(word|wd|code)?|secret|token|otp|pin|cvv|cvc|card[-_]?(number|no)|credit[-_]?card|cc[-_]?(number|num|csc|exp)|expir|security[-_]?code|暗証|パスワード|カード番号|セキュリティコード|有効期限)/i;

  /**
   * パスワード・決済系など、Kinomi が入力してはいけない欄かどうか。
   * meta: { type, autocomplete, name, id, placeholder, ariaLabel }
   */
  function isSensitiveInput(meta) {
    if (!meta || typeof meta !== 'object') return true; // 不明なものには入力しない
    var type = String(meta.type || '').toLowerCase();
    if (type === 'password' || type === 'hidden' || type === 'file') return true;
    var autocomplete = String(meta.autocomplete || '').toLowerCase().trim();
    if (autocomplete) {
      var tokens = autocomplete.split(/\s+/);
      for (var i = 0; i < tokens.length; i++) {
        if (SENSITIVE_AUTOCOMPLETE.indexOf(tokens[i]) !== -1) return true;
      }
    }
    var haystack = [meta.name, meta.id, meta.placeholder, meta.ariaLabel]
      .filter(Boolean).join(' ');
    return SENSITIVE_NAME_PATTERN.test(haystack);
  }

  var DANGEROUS_LABEL_PATTERN =
    /(送信|購入|注文(を)?確定|決済|支払|削除|退会|解約|登録する|申し込|予約(を)?確定|確定する|send|submit|purchase|buy now|checkout|pay(ment)?\b|delete|remove account|unsubscribe|confirm order|place order)/i;

  /**
   * 送信・購入・削除など、確認フラグなしではクリックしてはいけないラベルかどうか。
   */
  function isDangerousLabel(label) {
    if (!label) return false;
    return DANGEROUS_LABEL_PATTERN.test(String(label));
  }

  var ALLOWED_ACTIONS = ['click', 'input', 'select', 'scroll', 'waitFor', 'getText', 'screenshot'];

  function isAllowedAction(action) {
    return !!action && typeof action === 'object' &&
      ALLOWED_ACTIONS.indexOf(action.type) !== -1;
  }

  var safety = {
    isSensitiveInput: isSensitiveInput,
    isDangerousLabel: isDangerousLabel,
    isAllowedAction: isAllowedAction,
    ALLOWED_ACTIONS: ALLOWED_ACTIONS
  };

  // Node テスト用（vm で module を渡した場合）とブラウザ用に公開する。
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = safety;
  }
  if (typeof window !== 'undefined') {
    window.KinomiContentSafety = safety;
  }

  // ---- ここからブラウザ専用 ----
  if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.onMessage) {
    return;
  }
  if (window.__kinomiContentInstalled) return; // 二重注入防止
  window.__kinomiContentInstalled = true;

  function isVisible(el) {
    if (!el) return false;
    var style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    var rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function elementLabel(el) {
    if (!el) return '';
    return (el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('title'))) ||
      el.value || el.innerText || el.textContent || '';
  }

  function findElement(target) {
    if (!target || typeof target !== 'object') return null;
    if (target.selector) {
      var bySelector = document.querySelector(target.selector);
      if (bySelector) return bySelector;
    }
    if (target.text) {
      var needle = String(target.text).trim();
      var candidates = document.querySelectorAll(
        'a, button, input, select, textarea, label, [role="button"], [role="link"], [role="tab"], [role="menuitem"]'
      );
      var partial = null;
      for (var i = 0; i < candidates.length; i++) {
        var el = candidates[i];
        if (!isVisible(el)) continue;
        var label = String(elementLabel(el)).trim();
        if (label === needle) return el;
        if (!partial && label.indexOf(needle) !== -1) partial = el;
      }
      return partial;
    }
    return null;
  }

  function inputMeta(el) {
    return {
      type: el.getAttribute && el.getAttribute('type'),
      autocomplete: el.getAttribute && el.getAttribute('autocomplete'),
      name: el.getAttribute && el.getAttribute('name'),
      id: el.id,
      placeholder: el.getAttribute && el.getAttribute('placeholder'),
      ariaLabel: el.getAttribute && el.getAttribute('aria-label')
    };
  }

  function setNativeValue(el, value) {
    var proto = el.tagName === 'TEXTAREA'
      ? window.HTMLTextAreaElement.prototype
      : window.HTMLInputElement.prototype;
    var descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    if (descriptor && descriptor.set) descriptor.set.call(el, value);
    else el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function fail(error, extra) {
    var result = { ok: false, error: error };
    if (extra) Object.assign(result, extra);
    return result;
  }

  function doClick(action) {
    var el = findElement(action.target);
    if (!el) return fail('element-not-found');
    var label = String(elementLabel(el)).trim().slice(0, 200);
    if (isDangerousLabel(label) && action.confirm !== true) {
      return fail('confirmation-required', { label: label });
    }
    el.scrollIntoView({ block: 'center' });
    el.click();
    return { ok: true, label: label };
  }

  function doInput(action) {
    var el = findElement(action.target);
    if (!el) return fail('element-not-found');
    if (isSensitiveInput(inputMeta(el))) {
      return fail('sensitive-input-refused');
    }
    var value = action.value == null ? '' : String(action.value);
    el.focus();
    if (el.isContentEditable) {
      el.textContent = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    } else if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      setNativeValue(el, value);
    } else {
      return fail('not-an-input');
    }
    return { ok: true };
  }

  function doSelect(action) {
    var el = findElement(action.target);
    if (!el) return fail('element-not-found');
    if (el.tagName !== 'SELECT') return fail('not-a-select');
    var wanted = String(action.value == null ? '' : action.value);
    for (var i = 0; i < el.options.length; i++) {
      var opt = el.options[i];
      if (opt.value === wanted || opt.text.trim() === wanted) {
        el.value = opt.value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true, value: opt.value, label: opt.text.trim() };
      }
    }
    return fail('option-not-found');
  }

  function doScroll(action) {
    if (action.target && (action.target.selector || action.target.text)) {
      var el = findElement(action.target);
      if (!el) return fail('element-not-found');
      el.scrollIntoView({ block: 'center', behavior: 'smooth' });
      return { ok: true };
    }
    var dx = Number(action.x) || 0;
    var dy = Number(action.y) || 0;
    window.scrollBy({ left: dx, top: dy, behavior: 'smooth' });
    return { ok: true, scrollX: window.scrollX, scrollY: window.scrollY };
  }

  function doWaitFor(action) {
    var timeoutMs = Math.min(Math.max(Number(action.timeoutMs) || 10000, 0), 60000);
    var started = Date.now();
    return new Promise(function (resolve) {
      (function poll() {
        var el = findElement(action.target);
        if (el && isVisible(el)) {
          resolve({ ok: true, label: String(elementLabel(el)).trim().slice(0, 200) });
          return;
        }
        if (Date.now() - started >= timeoutMs) {
          resolve(fail('wait-timeout'));
          return;
        }
        setTimeout(poll, 250);
      })();
    });
  }

  function doGetText(action) {
    var maxChars = Math.min(Math.max(Number(action.maxChars) || 20000, 0), 100000);
    var el = action.target ? findElement(action.target) : document.body;
    if (!el) return fail('element-not-found');
    var text = (el.innerText || el.textContent || '').trim();
    return {
      ok: true,
      url: location.href,
      title: document.title,
      text: text.slice(0, maxChars),
      truncated: text.length > maxChars
    };
  }

  function runAction(action) {
    if (!isAllowedAction(action)) return Promise.resolve(fail('action-not-allowed'));
    switch (action.type) {
      case 'click': return Promise.resolve(doClick(action));
      case 'input': return Promise.resolve(doInput(action));
      case 'select': return Promise.resolve(doSelect(action));
      case 'scroll': return Promise.resolve(doScroll(action));
      case 'waitFor': return doWaitFor(action);
      case 'getText': return Promise.resolve(doGetText(action));
      default:
        // screenshot は background.js が処理する。content には来ない想定。
        return Promise.resolve(fail('handled-by-background'));
    }
  }

  chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
    if (!message || message.type !== 'kinomi:action') return false;
    runAction(message.action).then(sendResponse, function (err) {
      sendResponse(fail('content-error: ' + (err && err.message ? err.message : String(err))));
    });
    return true; // 非同期応答
  });
})();
