import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { sendMail, encodeHeader, buildMessage, normalizeRecipients } from '../src/mailer.js';

// 最小SMTPモックサーバー。受信コマンドとDATA本文を記録する。
function startMockSmtp({ authMechanisms = 'LOGIN PLAIN', rejectAuth = false } = {}) {
  const received = { commands: [], data: '' };
  const server = net.createServer((socket) => {
    socket.setEncoding('utf8');
    socket.write('220 mock.example ESMTP\r\n');
    let buffer = '';
    let inData = false;
    let authStage = 0;
    socket.on('data', (chunk) => {
      buffer += chunk;
      for (;;) {
        const idx = buffer.indexOf('\r\n');
        if (idx < 0) break;
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        if (inData) {
          if (line === '.') {
            inData = false;
            socket.write('250 OK queued\r\n');
          } else {
            received.data += `${line}\r\n`;
          }
          continue;
        }
        received.commands.push(line);
        const upper = line.toUpperCase();
        if (authStage === 1) { authStage = 2; socket.write('334 UGFzc3dvcmQ6\r\n'); continue; }
        if (authStage === 2) {
          authStage = 0;
          socket.write(rejectAuth ? '535 authentication failed\r\n' : '235 authenticated\r\n');
          continue;
        }
        if (upper.startsWith('EHLO')) {
          socket.write(`250-mock.example\r\n250-AUTH ${authMechanisms}\r\n250 8BITMIME\r\n`);
        } else if (upper.startsWith('AUTH PLAIN')) {
          socket.write(rejectAuth ? '535 authentication failed\r\n' : '235 authenticated\r\n');
        } else if (upper.startsWith('AUTH LOGIN')) {
          authStage = 1;
          socket.write('334 VXNlcm5hbWU6\r\n');
        } else if (upper.startsWith('MAIL FROM')) socket.write('250 OK\r\n');
        else if (upper.startsWith('RCPT TO')) socket.write('250 OK\r\n');
        else if (upper === 'DATA') { inData = true; socket.write('354 End data with <CR><LF>.<CR><LF>\r\n'); }
        else if (upper === 'QUIT') { socket.write('221 Bye\r\n'); socket.end(); }
        else socket.write('502 command not implemented\r\n');
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port, received });
    });
  });
}

const baseConfig = (port, extra = {}) => ({
  enabled: true,
  host: '127.0.0.1',
  port,
  secure: false,
  starttls: false,
  user: 'user@example.com',
  pass: 'secret-password',
  from: 'kinomi@example.com',
  to: 'owner@example.com',
  ...extra,
});

test('SMTP: AUTH PLAINで送信でき、件名・本文が届く', async () => {
  const { server, port, received } = await startMockSmtp();
  try {
    const result = await sendMail(baseConfig(port), {
      subject: 'リマインド: 免許更新',
      text: '明日9時です。\n.行頭ドット',
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.accepted, ['owner@example.com']);
    assert.ok(received.commands.some((c) => c.startsWith('AUTH PLAIN ')));
    assert.ok(received.commands.some((c) => c === 'MAIL FROM:<kinomi@example.com>'));
    assert.ok(received.commands.some((c) => c === 'RCPT TO:<owner@example.com>'));
    // 件名はRFC2047エンコード、本文はbase64
    assert.match(received.data, /Subject: =\?UTF-8\?B\?/);
    const bodyB64 = received.data.split('\r\n\r\n')[1].replace(/\r\n/g, '');
    assert.equal(Buffer.from(bodyB64, 'base64').toString('utf8'), '明日9時です。\r\n.行頭ドット');
    // パスワード平文がコマンド列に出ていない
    assert.ok(!received.commands.join('\n').includes('secret-password'));
  } finally {
    server.close();
  }
});

test('SMTP: PLAINが無ければAUTH LOGINにフォールバック', async () => {
  const { server, port, received } = await startMockSmtp({ authMechanisms: 'LOGIN' });
  try {
    const result = await sendMail(baseConfig(port), { subject: 'test', text: 'hello' });
    assert.equal(result.ok, true);
    assert.ok(received.commands.some((c) => c === 'AUTH LOGIN'));
  } finally {
    server.close();
  }
});

test('SMTP: 認証失敗のエラーにパスワードを含めない', async () => {
  const { server, port } = await startMockSmtp({ rejectAuth: true });
  try {
    await assert.rejects(
      sendMail(baseConfig(port), { subject: 'test', text: 'hello' }),
      (err) => {
        assert.match(err.message, /535/);
        assert.ok(!err.message.includes('secret-password'));
        assert.ok(!err.message.includes(Buffer.from('secret-password').toString('base64')));
        return true;
      },
    );
  } finally {
    server.close();
  }
});

test('SMTP: 未設定・無効は分かりやすくエラー', async () => {
  await assert.rejects(sendMail({ enabled: false }, { subject: 'x' }), /無効/);
  await assert.rejects(sendMail({ enabled: true }, { subject: 'x' }), /ホストが未設定/);
  await assert.rejects(
    sendMail({ enabled: true, host: '127.0.0.1', from: 'a@example.com' }, { subject: 'x' }),
    /宛先が未設定/,
  );
});

test('encodeHeader / buildMessage / normalizeRecipients', () => {
  assert.equal(encodeHeader('plain subject'), 'plain subject');
  const encoded = encodeHeader('日本語の件名です');
  assert.match(encoded, /^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/);
  assert.equal(
    Buffer.from(encoded.match(/B\?([A-Za-z0-9+/=]+)\?=/)[1], 'base64').toString('utf8'),
    '日本語の件名です',
  );
  assert.deepEqual(normalizeRecipients('a@example.com, b@example.com'), ['a@example.com', 'b@example.com']);
  const msg = buildMessage({
    from: 'a@example.com', to: ['b@example.com'], subject: '件名', text: '本文',
    date: new Date('2026-12-25T00:00:00Z'), messageId: 'test@kinomi',
  });
  assert.match(msg, /Message-ID: <test@kinomi>/);
  assert.match(msg, /Content-Type: text\/plain; charset=UTF-8/);
});
