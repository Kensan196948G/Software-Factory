import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

// scripts/ops/notify-webhook.mjs（送信スクリプト）と scripts/ops/notify-webhook-run.sh（ラッパー）、
// および mirai-sf-onfailure.body.sh（通知本文）との接続のテスト。
// 宛先は 127.0.0.1 のローカル HTTP サーバだけ（実在の通知先・プロキシ・systemd には触れない）。
// 通知本文は ExecStart と同じ形（/bin/sh -c <本文>）で実行し、一時 HOME だけを使う。
// URL・応答本文・設定値が出力へ漏れないことも、同じサーバで検証する。

const SCRIPT = resolve('scripts/ops/notify-webhook.mjs');
const WRAPPER = resolve('scripts/ops/notify-webhook-run.sh');
const EXECSTART_GEN = resolve('scripts/ops/tests/onfailure-execstart.mjs');
const SECRET = 'SYNTHETIC_NOTIFY_SECRET_DO_NOT_LEAK';
const AT = '2026-12-08T00:00:00Z';
const UNIT = 'mirai-sf-fake-backup.service';
// 通知本文（unit の ExecStart と同じ 1 行）。本文と unit の一致は scripts/ops/tests/onfailure-notify.test.sh が検証する。
const BODY = execFileSync(process.execPath, [EXECSTART_GEN, '--body'], { encoding: 'utf8' }).trim();

type Behavior = 'ok' | 'noContent' | 'error500' | 'redirect' | 'hang';
type Received = { method: string; url: string; contentType: string; body: string };

let server: Server;
let base = '';
let behavior: Behavior = 'ok';
let received: Received[] = [];
let root = '';

type RunResult = { code: number; out: string };

function run(args: string[] = ['mirai-sf-prod-backup.service', 'exit-code', AT], env: Record<string, string> = {}) {
  const merged: NodeJS.ProcessEnv = { PATH: process.env.PATH };
  if (env.MIRAI_SF_NOTIFY_URL !== undefined) merged.MIRAI_SF_NOTIFY_URL = env.MIRAI_SF_NOTIFY_URL;
  if (env.MIRAI_SF_NOTIFY_TIMEOUT_MS !== undefined) merged.MIRAI_SF_NOTIFY_TIMEOUT_MS = env.MIRAI_SF_NOTIFY_TIMEOUT_MS;
  return new Promise<RunResult>((resolvePromise) => {
    execFile(process.execPath, [SCRIPT, ...args], { env: merged, timeout: 15_000 }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
      resolvePromise({ code, out: `${stdout}\n${stderr}` });
    });
  });
}

/** shebang（#!/usr/bin/env node）での実行。MIRAI_SF_NOTIFY_CMD が直接実行する経路と同じ。 */
function runDirect(args: string[] = ['mirai-sf-prod-backup.service', 'exit-code', AT], env: Record<string, string> = {}) {
  const merged: NodeJS.ProcessEnv = { PATH: process.env.PATH };
  if (env.MIRAI_SF_NOTIFY_URL !== undefined) merged.MIRAI_SF_NOTIFY_URL = env.MIRAI_SF_NOTIFY_URL;
  return new Promise<RunResult>((resolvePromise) => {
    execFile(SCRIPT, args, { env: merged, timeout: 15_000 }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
      resolvePromise({ code, out: `${stdout}\n${stderr}` });
    });
  });
}

function urlWithSecret(path = `/${SECRET}`) {
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`;
}

/** 一時 HOME（0700）と ~/.config/mirai-sf（0700）を作る。本文の検査を通る最小構成。 */
function makeHome(notifyEnv: string | null): string {
  const home = mkdtempSync(join(root, 'home-'));
  chmodSync(home, 0o700);
  const config = join(home, '.config');
  const cfgdir = join(config, 'mirai-sf');
  mkdirSync(cfgdir, { recursive: true, mode: 0o700 });
  chmodSync(config, 0o700);
  chmodSync(cfgdir, 0o700);
  if (notifyEnv !== null) writeFileSync(join(cfgdir, 'notify.env'), notifyEnv, { mode: 0o600 });
  return home;
}

/** ラッパー（MIRAI_SF_NOTIFY_CMD の実体）を、本文と同じように引数 3 つで実行する。 */
function runWrapper(home: string | null, args: string[] = [UNIT, 'exit-code', AT]) {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH };
  if (home !== null) env.HOME = home;
  return new Promise<RunResult>((resolvePromise) => {
    execFile(WRAPPER, args, { env, timeout: 15_000 }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
      resolvePromise({ code, out: `${stdout}\n${stderr}` });
    });
  });
}

/** 通知本文を unit の ExecStart と同じ形で実行する（systemd は起動しない）。
 *  systemd 251 以降は OnFailure= の unit へ MONITOR_SERVICE_RESULT を渡す（無ければ本文は unknown にする）。 */
function runBody(home: string, unit = UNIT, result = 'exit-code') {
  return new Promise<RunResult>((resolvePromise) => {
    execFile(
      '/bin/sh',
      ['-c', BODY, 'mirai-sf-onfailure', unit],
      { env: { PATH: process.env.PATH, HOME: home, MONITOR_SERVICE_RESULT: result }, timeout: 20_000 },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
        resolvePromise({ code, out: `${stdout}\n${stderr}` });
      },
    );
  });
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'mirai-sf-notify-webhook-'));
  server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on('error', () => {});
    response.on('error', () => {});
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      received.push({
        method: request.method ?? '',
        url: request.url ?? '',
        contentType: String(request.headers['content-type'] ?? ''),
        body: Buffer.concat(chunks).toString('utf8'),
      });
      if (behavior === 'hang') return; // 応答しない（クライアント側のタイムアウトを再現する）
      if (behavior === 'noContent') {
        response.writeHead(204);
        response.end();
        return;
      }
      if (behavior === 'error500') {
        response.writeHead(500, { 'content-type': 'text/plain' });
        response.end('upstream error');
        return;
      }
      if (behavior === 'redirect') {
        response.writeHead(302, { location: 'http://127.0.0.1:9/elsewhere' });
        response.end();
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"ok":true}');
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
  base = urlWithSecret();
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  behavior = 'ok';
  received = [];
});

describe('notify-webhook.mjs', () => {
  it('unit/result/at を JSON で POST し、成功は終了コード 0', async () => {
    const { code, out } = await run(undefined, { MIRAI_SF_NOTIFY_URL: base });
    expect(code, out).toBe(0);
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      method: 'POST',
      url: `/${SECRET}`,
      contentType: 'application/json',
    });
    expect(JSON.parse(received[0]?.body ?? '')).toEqual({
      at: AT,
      unit: 'mirai-sf-prod-backup.service',
      result: 'exit-code',
    });
    // 送信先 URL（パスを含む）は成功時も出さない
    expect(out).not.toContain(SECRET);
    expect(out).toContain('送信 OK（status=200）');
  });

  it('本文（shebang 実行）でも動く: MIRAI_SF_NOTIFY_CMD と同じ起動経路', async () => {
    expect(statSync(SCRIPT).mode & 0o111).not.toBe(0); // 本文は「実行可能な絶対パス」を要求する
    const { code, out } = await runDirect(undefined, { MIRAI_SF_NOTIFY_URL: base });
    expect(code, out).toBe(0);
    expect(received).toHaveLength(1);
    expect(out).not.toContain(SECRET);
  });

  it('204 No Content も成功（応答本文は読まない）', async () => {
    behavior = 'noContent';
    const { code, out } = await run(undefined, { MIRAI_SF_NOTIFY_URL: base });
    expect(code, out).toBe(0);
    expect(out).toContain('status=204');
    expect(received).toHaveLength(1);
  });

  it('2xx 以外は送信失敗（終了コード 1）。応答本文・URL は出さない', async () => {
    behavior = 'error500';
    const { code, out } = await run(undefined, { MIRAI_SF_NOTIFY_URL: base });
    expect(code, out).toBe(1);
    expect(out).toContain('status=500');
    expect(out).not.toContain('upstream error');
    expect(out).not.toContain(SECRET);
    expect(received).toHaveLength(1); // 送信自体は行われている
  });

  it('リダイレクトは追わない（3xx は失敗）', async () => {
    behavior = 'redirect';
    const { code, out } = await run(undefined, { MIRAI_SF_NOTIFY_URL: base });
    expect(code, out).toBe(1);
    expect(out).toContain('status=302');
    expect(out).not.toContain('elsewhere');
  });

  it('無応答は指定時間でタイムアウトして終了コード 1', async () => {
    behavior = 'hang';
    const started = Date.now();
    const { code, out } = await run(undefined, { MIRAI_SF_NOTIFY_URL: base, MIRAI_SF_NOTIFY_TIMEOUT_MS: '200' });
    expect(code, out).toBe(1);
    expect(out).toContain('200ms でタイムアウト');
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(out).not.toContain(SECRET);
  });

  it('接続できないときは終了コード 1（理由のコードだけを出す）', async () => {
    const { code, out } = await run(undefined, { MIRAI_SF_NOTIFY_URL: 'http://127.0.0.1:9/hooks' });
    expect(code, out).toBe(1);
    expect(out).toContain('接続できません');
    expect(out).toContain('code=ECONNREFUSED');
  });

  it('MIRAI_SF_NOTIFY_URL が無ければ終了コード 2 で送信しない', async () => {
    const { code, out } = await run();
    expect(code, out).toBe(2);
    expect(out).toContain('未設定');
    expect(received).toHaveLength(0);
  });

  it('設定不正の URL は終了コード 2 で送信しない（値は表示しない）', async () => {
    const cases = [
      '', // 空
      'ftp://127.0.0.1/hooks', // スキーム
      'hooks', // 相対
      `http://127.0.0.1:${(server.address() as AddressInfo).port}/hooks?token=${SECRET}`, // クエリ
      `http://127.0.0.1:${(server.address() as AddressInfo).port}/hooks#${SECRET}`, // フラグメント
      `http://user:${SECRET}@127.0.0.1:${(server.address() as AddressInfo).port}/hooks`, // 資格情報
      `http://127.0.0.1:${(server.address() as AddressInfo).port}/hooks\u0001`, // 制御文字
    ];
    for (const url of cases) {
      const { code, out } = await run(undefined, { MIRAI_SF_NOTIFY_URL: url });
      expect(code, `${url}\n${out}`).toBe(2);
      expect(out).not.toContain(SECRET); // 資格情報・クエリ・フラグメントの値は出さない
    }
    expect(received).toHaveLength(0);
  });

  it('MIRAI_SF_NOTIFY_TIMEOUT_MS の不正は終了コード 2（値は表示しない）', async () => {
    for (const timeout of ['abc', '0', '30001', '-1', '1.5']) {
      const { code, out } = await run(undefined, { MIRAI_SF_NOTIFY_URL: base, MIRAI_SF_NOTIFY_TIMEOUT_MS: timeout });
      expect(code, `${timeout}\n${out}`).toBe(2);
      expect(out).toContain('MIRAI_SF_NOTIFY_TIMEOUT_MS');
      expect(out).toContain('値は表示しません');
    }
    expect(received).toHaveLength(0);
  });

  it('引数の個数・形式が不正なら終了コード 2（値を表示しない）', async () => {
    const cases: string[][] = [
      [],
      ['mirai-sf-prod-backup.service'],
      ['mirai-sf-prod-backup.service', 'exit-code'],
      ['mirai-sf-prod-backup.service', 'exit-code', AT, 'extra'],
      [`mirai-sf-prod-backup.service\n${SECRET}`, 'exit-code', AT], // 改行
      ['mirai-sf-$(reboot).service', 'exit-code', AT], // シェル記号
      ['mirai-sf-prod-backup.service', 'EXIT-CODE', AT], // result の形式
      ['mirai-sf-prod-backup.service', 'exit-code', '2026-02-31T00:00:00Z'], // 実在しない日付
      ['mirai-sf-prod-backup.service', 'exit-code', '2026-12-08T00:00:00.000Z'], // 形式
    ];
    for (const args of cases) {
      const { code, out } = await run(args, { MIRAI_SF_NOTIFY_URL: base });
      expect(code, `${args.join(' ')}\n${out}`).toBe(2);
      expect(out).not.toContain(SECRET);
      expect(out).not.toContain('reboot');
      expect(out).not.toContain('2026-02-31');
    }
    expect(received).toHaveLength(0);
  });

  it('--help は送信せずに終了コード 0', async () => {
    const { code, out } = await run(['--help'], { MIRAI_SF_NOTIFY_URL: base });
    expect(code, out).toBe(0);
    expect(out).toContain('MIRAI_SF_NOTIFY_URL');
    expect(received).toHaveLength(0);
  });
});

describe('notify-webhook-run.sh（MIRAI_SF_NOTIFY_CMD のラッパー）', () => {
  // notify.env は本文が検査した後にだけ読まれる。ここでは「本文と同じように、確実に整った HOME」を用意する。
  const envLine = (url: string, timeout = '3000') =>
    `# 作り物の設定\nMIRAI_SF_NOTIFY_CMD=/tmp/not-a-real-cmd\nMIRAI_SF_NOTIFY_URL=${url}\nMIRAI_SF_NOTIFY_TIMEOUT_MS=${timeout}\n`;

  it('notify.env から URL とタイムアウトを読んで送信する（引用符・CRLF・= や & を含むパスも可）', async () => {
    const home = makeHome(envLine(`"http://127.0.0.1:${(server.address() as AddressInfo).port}/hooks/a=b&c"\r\n`));
    const { code, out } = await runWrapper(home);
    expect(code, out).toBe(0);
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ method: 'POST', url: '/hooks/a=b&c' });
    expect(JSON.parse(received[0]?.body ?? '')).toEqual({ at: AT, unit: UNIT, result: 'exit-code' });
    expect(out).not.toContain('not-a-real-cmd'); // MIRAI_SF_NOTIFY_CMD の値は使わない・出さない
  });

  it('末尾に改行が無い notify.env も読める', async () => {
    const home = makeHome(`MIRAI_SF_NOTIFY_URL=${base}`);
    const { code, out } = await runWrapper(home);
    expect(code, out).toBe(0);
    expect(received).toHaveLength(1);
    expect(out).not.toContain(SECRET);
  });

  it('notify.env が無ければ終了コード 2 で送信しない', async () => {
    const home = makeHome(null);
    const { code, out } = await runWrapper(home);
    expect(code, out).toBe(2);
    expect(out).toContain('notify.env が無い');
    expect(received).toHaveLength(0);
  });

  it('HOME が無い・絶対パスでないときは終了コード 2 で送信しない', async () => {
    for (const home of [null, 'relative-home']) {
      const { code, out } = await runWrapper(home);
      expect(code, `${home}\n${out}`).toBe(2);
      expect(out).toContain('HOME が不正');
    }
    expect(received).toHaveLength(0);
  });

  it('MIRAI_SF_NOTIFY_URL が無ければ終了コード 2（スクリプト側の設定検査）', async () => {
    const home = makeHome('MIRAI_SF_NOTIFY_CMD=/tmp/not-a-real-cmd\nMIRAI_SF_NOTIFY_TIMEOUT_MS=3000\n');
    const { code, out } = await runWrapper(home);
    expect(code, out).toBe(2);
    expect(out).toContain('未設定');
    expect(received).toHaveLength(0);
  });

  it('notify.env をシェルとして評価しない（$(...) は実行されない）', async () => {
    const pwned = join(root, 'pwned');
    const home = makeHome(`MIRAI_SF_NOTIFY_URL=$(touch ${pwned})\n`);
    const { code, out } = await runWrapper(home);
    expect(code, out).toBe(2); // 値はそのまま URL として検査され、不正になる
    expect(existsSync(pwned)).toBe(false);
    expect(received).toHaveLength(0);
  });
});

describe('mirai-sf-onfailure.body.sh との接続', () => {
  // 本文は notify.env から MIRAI_SF_NOTIFY_CMD だけを読み、環境変数は作らない。
  // したがって CMD にはラッパーを指定し、ラッパーが notify.env から URL を読む（docs/production/66 の手順）。
  it('本文 → ラッパー → webhook の順で送信し、終了コード 0・ローカル記録も 1 行', async () => {
    const config = [
      '# 作り物の設定',
      `MIRAI_SF_NOTIFY_CMD=${WRAPPER}`,
      `MIRAI_SF_NOTIFY_URL=${base}`,
      'MIRAI_SF_NOTIFY_TIMEOUT_MS=3000',
      '',
    ].join('\n');
    const home = makeHome(config);
    const { code, out } = await runBody(home);
    expect(code, out).toBe(0);
    expect(out).toContain('外部送信 OK');
    expect(received).toHaveLength(1);
    const payload = JSON.parse(received[0]?.body ?? '{}');
    expect(payload).toMatchObject({ unit: UNIT, result: 'exit-code' });
    expect(payload.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect(out).not.toContain(SECRET);
    const alerts = join(home, '.local/state/mirai-sf/alerts.jsonl');
    expect(existsSync(alerts)).toBe(true);
    expect(readFileSync(alerts, 'utf8').trim().split('\n')).toHaveLength(1);
  });

  it('URL が未設定なら本文は終了コード 4（ローカル記録は済み・送信しない）', async () => {
    const home = makeHome(`MIRAI_SF_NOTIFY_CMD=${WRAPPER}\n`);
    const { code, out } = await runBody(home);
    expect(code, out).toBe(4);
    expect(out).toContain('外部送信に失敗（exit=2');
    expect(received).toHaveLength(0);
  });
});
