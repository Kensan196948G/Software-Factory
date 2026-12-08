#!/usr/bin/env node
/**
 * テスト専用の最小 SMTP サーバ（B6-3）。外部へは接続しない（127.0.0.1 で待ち受けるだけ）。
 *
 * 目的: メール通知（scripts/ops/notify-mail.mjs）の送信経路を、実 SMTP・外部宛先・実メールなしで
 *   E2E 検証するための受信側。依存パッケージは使わない（node: 組み込みだけ）。
 *
 * 使い方:
 *   node scripts/ops/tests/smtp-sink.mjs <port-file> <messages-file>
 *     port-file    待受けを開始したら、実際のポート番号を 1 行で書く（0600）
 *     messages-file 受信した 1 通を 1 行の JSON で追記する（0600）:
 *                   {"at":"…","from":"…","to":["…"],"data":"<DATA 本文（ヘッダ含む）>"}
 *
 * 話すプロトコル: EHLO / HELO / MAIL FROM / RCPT TO / DATA / RSET / NOOP / QUIT。
 *   - STARTTLS は広告しない。要求されたら 502（5.5.1）で断る（平文テスト用）。
 *   - AUTH は広告しない。要求されたら 502。
 *   - 本文は DATA の終端（CRLF.CRLF）まで読み、ドットスタッフィングを戻して保存する。
 *   - メッセージ本文の上限は 1 MiB（テスト用の安全弁）。
 *
 * 終了: SIGTERM / SIGINT で待受けを閉じる（テストの後片付け用）。ポート番号と受信ファイルは
 *   起動時に引数で受け渡す（標準出力には何も出さない）。
 */
import { appendFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';

const HOST = '127.0.0.1';
const MAX_MESSAGE_BYTES = 1024 * 1024;
const USAGE = '使い方: node smtp-sink.mjs <port-file> <messages-file>（テスト専用。127.0.0.1 で待ち受ける）';

const args = process.argv.slice(2);
if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
  console.log(USAGE);
  process.exit(0);
}
if (args.length !== 2) {
  console.error(`smtp-sink: ${USAGE}`);
  process.exit(2);
}
const [portFile, messagesFile] = args;

/** 宛先・送信元の値から <...> の中だけを取り出す（無ければ先頭のトークン）。 */
function extractAddress(value) {
  const matched = /<([^<>]*)>/.exec(value);
  if (matched !== null) return matched[1].trim();
  return value.trim().split(/\s+/)[0] ?? '';
}

/** 受信した 1 通を 1 行の JSON として追記する（DATA 本文はヘッダを含む生テキスト）。 */
function saveMessage(from, to, dataLines) {
  const data = dataLines.length === 0 ? '' : `${dataLines.join('\r\n')}\r\n`;
  const record = { at: new Date().toISOString(), from, to: [...to], data };
  appendFileSync(messagesFile, `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

const server = createServer((socket) => {
  socket.setEncoding('utf8');
  socket.on('error', () => {});
  let buffer = '';
  let dataMode = false;
  let from = null;
  let to = [];
  let dataLines = [];
  let dataBytes = 0;
  let closed = false;

  const write = (line) => {
    if (!closed) socket.write(`${line}\r\n`);
  };
  const resetTransaction = () => {
    from = null;
    to = [];
    dataLines = [];
    dataBytes = 0;
    dataMode = false;
  };
  const handleCommand = (line) => {
    const upper = line.toUpperCase();
    if (upper === 'QUIT') {
      write('221 2.0.0 Bye');
      closed = true;
      socket.end();
      return;
    }
    if (upper.startsWith('EHLO')) {
      // STARTTLS は広告しない（平文のテスト用）。8BITMIME だけ広告する。
      write('250-smtp-sink');
      write('250-8BITMIME');
      write('250 HELP');
      return;
    }
    if (upper.startsWith('HELO')) {
      write('250 smtp-sink');
      return;
    }
    if (upper.startsWith('MAIL FROM:')) {
      from = extractAddress(line.slice('MAIL FROM:'.length));
      write('250 2.1.0 Ok');
      return;
    }
    if (upper.startsWith('RCPT TO:')) {
      if (from === null) {
        write('503 5.5.1 Send MAIL FROM first');
        return;
      }
      to.push(extractAddress(line.slice('RCPT TO:'.length)));
      write('250 2.1.5 Ok');
      return;
    }
    if (upper === 'DATA') {
      if (from === null || to.length === 0) {
        write('503 5.5.1 Send MAIL FROM and RCPT TO first');
        return;
      }
      dataMode = true;
      write('354 End data with <CR><LF>.<CR><LF>');
      return;
    }
    if (upper === 'RSET') {
      resetTransaction();
      write('250 2.0.0 Ok');
      return;
    }
    if (upper === 'NOOP') {
      write('250 2.0.0 Ok');
      return;
    }
    if (upper === 'STARTTLS') {
      write('502 5.5.1 STARTTLS not supported (test sink is plaintext only)');
      return;
    }
    if (upper.startsWith('AUTH')) {
      write('502 5.5.1 AUTH not supported');
      return;
    }
    write('502 5.5.2 Command not recognized');
  };

  socket.on('data', (chunk) => {
    buffer += chunk;
    for (;;) {
      const index = buffer.indexOf('\r\n');
      if (index < 0) return;
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      if (dataMode) {
        if (line === '.') {
          saveMessage(from, to, dataLines);
          resetTransaction();
          write('250 2.0.0 Ok: queued');
          continue;
        }
        // ドットスタッフィングを戻す（行頭の ".." → "."）
        const content = line.startsWith('..') ? line.slice(1) : line;
        dataLines.push(content);
        dataBytes += Buffer.byteLength(content, 'utf8') + 2;
        if (dataBytes > MAX_MESSAGE_BYTES) {
          resetTransaction();
          write('552 5.3.4 Message too big');
        }
        continue;
      }
      handleCommand(line);
    }
  });
  socket.on('close', () => {
    closed = true;
  });
  write('220 smtp-sink ESMTP ready');
});

server.on('error', (error) => {
  console.error(`smtp-sink: 待受けに失敗しました（${error.code ?? 'listen-error'}）`);
  process.exit(1);
});

server.listen(0, HOST, () => {
  const address = server.address();
  if (address === null || typeof address === 'string') {
    console.error('smtp-sink: 待受けポートを取得できません');
    process.exit(1);
  }
  writeFileSync(portFile, `${address.port}\n`, { mode: 0o600 });
});

let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  server.close(() => process.exit(0));
  // 接続が残っていてもテストを止めないための安全弁
  setTimeout(() => process.exit(0), 500).unref();
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
