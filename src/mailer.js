// 依存なしSMTPクライアント（平文 / STARTTLS / 暗黙TLS、AUTH LOGIN/PLAIN）。
// 設定 config.mail: { enabled, host, port, secure, starttls, user, pass, from, to }
// パスワードはエラー・ログ・戻り値に出さない。
import net from 'node:net';
import tls from 'node:tls';
import crypto from 'node:crypto';

export class MailError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'MailError';
    this.code = code;
  }
}

export function normalizeRecipients(to) {
  const list = Array.isArray(to) ? to : String(to || '').split(',');
  return list.map((s) => String(s).trim()).filter(Boolean);
}

function assertAddress(addr, label) {
  if (!/^[^\s<>@]+@[^\s<>@]+$/.test(String(addr || ''))) {
    throw new MailError(`${label}が不正です: ${addr}`, 'invalid_address');
  }
  return String(addr);
}

// RFC 2047 encoded-word（UTF-8 / Base64）。ASCIIのみならそのまま。
export function encodeHeader(value) {
  const text = String(value ?? '').replace(/[\r\n]+/g, ' ');
  if (/^[\x20-\x7e]*$/.test(text)) return text;
  const words = [];
  let chunk = '';
  for (const ch of text) {
    if (Buffer.byteLength(chunk + ch, 'utf8') > 45) {
      words.push(chunk);
      chunk = ch;
    } else {
      chunk += ch;
    }
  }
  if (chunk) words.push(chunk);
  return words
    .map((w) => `=?UTF-8?B?${Buffer.from(w, 'utf8').toString('base64')}?=`)
    .join('\r\n ');
}

export function buildMessage({ from, to, subject = '', text = '', date = new Date(), messageId } = {}) {
  const recipients = normalizeRecipients(to);
  const headers = [
    `From: ${assertAddress(from, 'from')}`,
    `To: ${recipients.map((r) => assertAddress(r, 'to')).join(', ')}`,
    `Subject: ${encodeHeader(subject)}`,
    `Date: ${new Date(date).toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${messageId || `${crypto.randomUUID()}@kinomi`}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
  ];
  const body = Buffer.from(String(text ?? '').replace(/\r?\n/g, '\r\n'), 'utf8')
    .toString('base64')
    .replace(/.{1,76}/g, '$&\r\n')
    .trimEnd();
  return `${headers.join('\r\n')}\r\n\r\n${body}\r\n`;
}

function redact(message, secrets) {
  let out = String(message);
  for (const secret of secrets) {
    if (secret && String(secret).length >= 2) out = out.split(String(secret)).join('***');
    if (secret) {
      const b64 = Buffer.from(String(secret), 'utf8').toString('base64');
      if (b64.length >= 4) out = out.split(b64).join('***');
    }
  }
  return out.slice(0, 500);
}

// SMTP応答を1つ読む（複数行 250-... / 250 ... 対応）。
class SmtpConnection {
  constructor(socket, { timeoutMs, secrets }) {
    this.socket = socket;
    this.timeoutMs = timeoutMs;
    this.secrets = secrets;
    this.buffer = '';
    this.waiters = [];
    this.failure = null;
    this.attach(socket);
  }

  attach(socket) {
    this.socket = socket;
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      this.buffer += chunk;
      this.pump();
    });
    socket.on('error', (err) => this.fail(err));
    socket.on('close', () => {
      if (this.waiters.length) this.fail(new Error('SMTP接続が閉じられました'));
    });
  }

  fail(err) {
    if (!this.failure) {
      this.failure = new MailError(
        `SMTP通信エラー: ${redact(err?.message || err, this.secrets)}`, 'smtp_io');
    }
    for (const w of this.waiters.splice(0)) {
      clearTimeout(w.timer);
      w.reject(this.failure);
    }
  }

  pump() {
    while (this.waiters.length) {
      const lines = this.buffer.split('\r\n');
      // 最終行（"250 " で始まる）まで揃っているか
      let consumed = -1;
      let code = null;
      const texts = [];
      for (let i = 0; i < lines.length - 1; i++) {
        const m = /^(\d{3})([ -])(.*)$/.exec(lines[i]);
        if (!m) continue;
        code = Number(m[1]);
        texts.push(m[3]);
        if (m[2] === ' ') { consumed = i; break; }
      }
      if (consumed < 0) return;
      this.buffer = lines.slice(consumed + 1).join('\r\n');
      const waiter = this.waiters.shift();
      clearTimeout(waiter.timer);
      waiter.resolve({ code, lines: texts, text: texts.join('\n') });
    }
  }

  readResponse() {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== waiter);
        reject(new MailError('SMTP応答がタイムアウトしました', 'smtp_timeout'));
        this.socket.destroy();
      }, this.timeoutMs);
      this.waiters.push(waiter);
      this.pump();
    });
  }

  async command(line, expected, { secret = false } = {}) {
    if (this.failure) throw this.failure;
    this.socket.write(`${line}\r\n`);
    const res = await this.readResponse();
    const codes = Array.isArray(expected) ? expected : [expected];
    if (!codes.includes(res.code)) {
      const shown = secret ? '(認証情報は省略)' : line.split(' ')[0];
      throw new MailError(
        `SMTPエラー（${shown}）: ${res.code} ${redact(res.text, this.secrets)}`, 'smtp_rejected');
    }
    return res;
  }

  writeRaw(data) {
    this.socket.write(data);
  }

  destroy() {
    try { this.socket.destroy(); } catch { /* 既に閉じている */ }
  }
}

function connectSocket({ host, port, secure, timeoutMs, tlsOptions }) {
  return new Promise((resolve, reject) => {
    const socket = secure
      ? tls.connect({ host, port, servername: host, ...tlsOptions })
      : net.connect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new MailError('SMTP接続がタイムアウトしました', 'smtp_timeout'));
    }, timeoutMs);
    socket.once('error', (err) => {
      clearTimeout(timer);
      reject(new MailError(`SMTP接続エラー: ${err.message}`, 'smtp_connect'));
    });
    socket.once(secure ? 'secureConnect' : 'connect', () => {
      clearTimeout(timer);
      socket.removeAllListeners('error');
      resolve(socket);
    });
  });
}

function upgradeToTls(socket, { host, timeoutMs, tlsOptions }) {
  return new Promise((resolve, reject) => {
    const secureSocket = tls.connect({ socket, servername: host, ...tlsOptions });
    const timer = setTimeout(() => {
      secureSocket.destroy();
      reject(new MailError('STARTTLSがタイムアウトしました', 'smtp_timeout'));
    }, timeoutMs);
    secureSocket.once('error', (err) => {
      clearTimeout(timer);
      reject(new MailError(`STARTTLSエラー: ${err.message}`, 'smtp_starttls'));
    });
    secureSocket.once('secureConnect', () => {
      clearTimeout(timer);
      secureSocket.removeAllListeners('error');
      resolve(secureSocket);
    });
  });
}

/**
 * メール送信。config.mail を渡す。to/subject/text は message 側が優先。
 * 戻り値: { ok:true, accepted:[...], messageId }
 * 失敗時は MailError（パスワードは含まない）。
 */
export async function sendMail(mailConfig = {}, message = {}, opts = {}) {
  const cfg = { ...mailConfig };
  if (cfg.enabled === false) throw new MailError('メール通知が無効です（config.mail.enabled）', 'mail_disabled');
  const host = cfg.host;
  if (!host) throw new MailError('SMTPホストが未設定です（config.mail.host）', 'mail_not_configured');
  const secure = cfg.secure === true;
  const port = Number(cfg.port) || (secure ? 465 : 587);
  const from = assertAddress(message.from || cfg.from || cfg.user, 'from');
  const recipients = normalizeRecipients(message.to || cfg.to);
  if (!recipients.length) throw new MailError('宛先が未設定です（config.mail.to）', 'mail_not_configured');
  recipients.forEach((r) => assertAddress(r, 'to'));
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const heloName = opts.heloName || 'kinomi.local';
  const secrets = [cfg.pass];
  const messageId = `${crypto.randomUUID()}@kinomi`;

  const socket = await connectSocket({ host, port, secure, timeoutMs, tlsOptions: opts.tlsOptions });
  const conn = new SmtpConnection(socket, { timeoutMs, secrets });
  try {
    const greeting = await conn.readResponse();
    if (greeting.code !== 220) {
      throw new MailError(`SMTPエラー（接続）: ${greeting.code} ${redact(greeting.text, secrets)}`, 'smtp_rejected');
    }
    let ehlo = await conn.command(`EHLO ${heloName}`, 250);
    let extensions = ehlo.lines.join('\n').toUpperCase();

    const wantStarttls = !secure && cfg.starttls !== false;
    if (wantStarttls && extensions.includes('STARTTLS')) {
      await conn.command('STARTTLS', 220);
      conn.socket.removeAllListeners('data');
      conn.socket.removeAllListeners('error');
      conn.socket.removeAllListeners('close');
      conn.buffer = '';
      const secureSocket = await upgradeToTls(conn.socket, { host, timeoutMs, tlsOptions: opts.tlsOptions });
      conn.attach(secureSocket);
      ehlo = await conn.command(`EHLO ${heloName}`, 250);
      extensions = ehlo.lines.join('\n').toUpperCase();
    } else if (wantStarttls && cfg.requireStarttls) {
      throw new MailError('SMTPサーバーがSTARTTLSに対応していません', 'smtp_starttls');
    }

    if (cfg.user) {
      const pass = cfg.pass || '';
      if (extensions.includes('AUTH') && extensions.includes('PLAIN')) {
        const token = Buffer.from(`\0${cfg.user}\0${pass}`, 'utf8').toString('base64');
        await conn.command(`AUTH PLAIN ${token}`, 235, { secret: true });
      } else {
        await conn.command('AUTH LOGIN', 334);
        await conn.command(Buffer.from(String(cfg.user), 'utf8').toString('base64'), 334, { secret: true });
        await conn.command(Buffer.from(String(pass), 'utf8').toString('base64'), 235, { secret: true });
      }
    }

    await conn.command(`MAIL FROM:<${from}>`, 250);
    for (const rcpt of recipients) {
      await conn.command(`RCPT TO:<${rcpt}>`, [250, 251]);
    }
    await conn.command('DATA', 354);
    const raw = buildMessage({
      from,
      to: recipients,
      subject: message.subject || '',
      text: message.text || '',
      messageId,
    });
    // dot-stuffing: 行頭の . を .. に
    conn.writeRaw(`${raw.replace(/^\./gm, '..')}\r\n.\r\n`);
    const accepted = await conn.readResponse();
    if (accepted.code !== 250) {
      throw new MailError(
        `SMTPエラー（DATA）: ${accepted.code} ${redact(accepted.text, secrets)}`, 'smtp_rejected');
    }
    try { await conn.command('QUIT', 221); } catch { /* 送信済みなので無視 */ }
    return { ok: true, accepted: recipients, messageId: `<${messageId}>` };
  } catch (err) {
    if (err instanceof MailError) throw err;
    throw new MailError(`SMTPエラー: ${redact(err?.message || err, secrets)}`, 'smtp_io');
  } finally {
    conn.destroy();
  }
}
