import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

// scripts/ops/notify-test.sh（通知の送信だけを試すコマンド。B4-4）のテスト。
// 宛先は 127.0.0.1 のローカル HTTP サーバだけ（実在の通知先・プロキシ・systemd には触れない）。
// HOME はすべて一時ディレクトリに差し替え、実機の ~/.config/mirai-sf/notify.env は読まない・作らない。

const SCRIPT = resolve('scripts/ops/notify-test.sh');
const WRAPPER = resolve('scripts/ops/notify-webhook-run.sh');
const SECRET = 'SYNTHETIC_NOTIFY_TEST_TOKEN_DO_NOT_LEAK';
const AT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

type Received = { method: string; url: string; contentType: string; body: string };
type RunResult = { code: number; out: string };

let server: Server;
let base = '';
let received: Received[] = [];
let root = '';
const homes: string[] = [];

function run(args: string[] = [], home: string | null): Promise<RunResult> {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH };
  if (home !== null) env.HOME = home;
  return new Promise((resolvePromise) => {
    execFile(SCRIPT, args, { env, timeout: 20_000 }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
      resolvePromise({ code, out: `${stdout}\n${stderr}` });
    });
  });
}

/** 一時 HOME（0700）と ~/.config/mirai-sf（0700）を作る。notify.env は 0600 で書く。 */
function makeHome(notifyEnv: string | null): string {
  const home = mkdtempSync(join(root, 'home-'));
  homes.push(home);
  chmodSync(home, 0o700);
  const config = join(home, '.config');
  const cfgdir = join(config, 'mirai-sf');
  mkdirSync(cfgdir, { recursive: true, mode: 0o700 });
  chmodSync(config, 0o700);
  chmodSync(cfgdir, 0o700);
  if (notifyEnv !== null) writeFileSync(join(cfgdir, 'notify.env'), notifyEnv, { mode: 0o600 });
  return home;
}

function notifyEnvFor(options: { url?: string; cmd?: string; timeout?: string; extra?: string } = {}): string {
  const url = options.url ?? base;
  const cmd = options.cmd ?? WRAPPER;
  const timeout = options.timeout ?? '3000';
  return [
    '# 作り物の設定（実在の宛先・秘密は含まない）',
    `MIRAI_SF_NOTIFY_CMD=${cmd}`,
    `MIRAI_SF_NOTIFY_URL=${url}`,
    `MIRAI_SF_NOTIFY_TIMEOUT_MS=${timeout}`,
    ...(options.extra ? [options.extra] : []),
    '',
  ].join('\n');
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'mirai-sf-notify-test-'));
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
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"ok":true}');
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hooks/${SECRET}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  received = [];
});

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

describe('notify-test.sh（通知の送信だけを試す）', () => {
  it('実行可能（手動コマンドとして直接実行できる）', () => {
    expect(statSync(SCRIPT).mode & 0o111).not.toBe(0);
  });

  it('設定なし（notify.env が無い）は exit 2・送信しない', async () => {
    const home = makeHome(null);
    const { code, out } = await run([], home);
    expect(code, out).toBe(2);
    expect(out).toContain('notify.env が無い');
    expect(received).toHaveLength(0);
  });

  it('送信成功は exit 0・合成の unit=test/result=test を 1 件送る（秘密・設定値を出さない）', async () => {
    const home = makeHome(notifyEnvFor());
    const { code, out } = await run([], home);
    expect(code, out).toBe(0);
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ method: 'POST', url: `/hooks/${SECRET}`, contentType: 'application/json' });
    const payload = JSON.parse(received[0]?.body ?? '{}');
    expect(payload).toEqual({ at: expect.stringMatching(AT_PATTERN), unit: 'test', result: 'test' });
    expect(out).toContain('送信 OK');
    // 宛先 URL（トークン相当）・CMD のパス・notify.env の値を出さない
    expect(out).not.toContain(SECRET);
    expect(out).not.toContain('127.0.0.1');
    expect(out).not.toContain(WRAPPER);
    expect(out).not.toContain('MIRAI_SF_NOTIFY_URL');
  });

  it('送信失敗（接続できない）は exit 1・値を出さない', async () => {
    const home = makeHome(notifyEnvFor({ url: 'http://127.0.0.1:9/hooks' }));
    const { code, out } = await run([], home);
    expect(code, out).toBe(1);
    expect(out).toContain('送信に失敗しました');
    expect(out).not.toContain('127.0.0.1');
    expect(out).not.toContain(SECRET);
    expect(received).toHaveLength(0);
  });

  it('--dry-run は送信せず exit 0', async () => {
    const home = makeHome(notifyEnvFor());
    const { code, out } = await run(['--dry-run'], home);
    expect(code, out).toBe(0);
    expect(out).toContain('dry-run');
    expect(out).toContain('送信しません');
    expect(out).not.toContain(SECRET);
    expect(received).toHaveLength(0);
  });

  it('--dry-run でも設定なしは exit 2', async () => {
    const home = makeHome(null);
    const { code, out } = await run(['--dry-run'], home);
    expect(code, out).toBe(2);
    expect(received).toHaveLength(0);
  });

  it('MIRAI_SF_NOTIFY_CMD が無ければ exit 2（設定なし）', async () => {
    const home = makeHome(`MIRAI_SF_NOTIFY_URL=${base}\nMIRAI_SF_NOTIFY_TIMEOUT_MS=3000\n`);
    const { code, out } = await run([], home);
    expect(code, out).toBe(2);
    expect(out).toContain('MIRAI_SF_NOTIFY_CMD が未設定');
    expect(received).toHaveLength(0);
  });

  it('notify.env の権限が 0600 でない（0644）と exit 2・送信しない', async () => {
    const home = makeHome(notifyEnvFor());
    chmodSync(join(home, '.config/mirai-sf/notify.env'), 0o644);
    const { code, out } = await run([], home);
    expect(code, out).toBe(2);
    expect(out).toContain('group/other に開いている');
    expect(received).toHaveLength(0);
  });

  it('MIRAI_SF_NOTIFY_CMD が相対パス・実行不可なら exit 2（値は出さない）', async () => {
    for (const cmd of ['scripts/ops/notify-webhook-run.sh', join(root, 'missing-notify-cmd.sh')]) {
      const home = makeHome(notifyEnvFor({ cmd }));
      const { code, out } = await run([], home);
      expect(code, `${cmd}\n${out}`).toBe(2);
      expect(out).not.toContain(cmd);
      expect(received).toHaveLength(0);
    }
  });

  it('通知コマンドが設定不正（exit 2）なら exit 2', async () => {
    // URL が無い notify.env を webhook ラッパーが読むと exit 2（送信しない）
    const home = makeHome(`MIRAI_SF_NOTIFY_CMD=${WRAPPER}\nMIRAI_SF_NOTIFY_TIMEOUT_MS=3000\n`);
    const { code, out } = await run([], home);
    expect(code, out).toBe(2);
    expect(out).toContain('設定が不正');
    expect(received).toHaveLength(0);
  });

  it('notify.env をシェルとして評価しない（$(...) は実行されない）', async () => {
    const pwned = join(root, 'pwned');
    const home = makeHome(notifyEnvFor({ cmd: `$(touch ${pwned})` }));
    const { code, out } = await run([], home);
    expect(code, out).toBe(2);
    expect(existsSync(pwned)).toBe(false);
    expect(out).not.toContain('touch');
    expect(received).toHaveLength(0);
  });

  it('引数不正は exit 2、--help は exit 0（送信しない）', async () => {
    const home = makeHome(notifyEnvFor());
    const invalid = await run(['--unknown'], home);
    expect(invalid.code, invalid.out).toBe(2);
    expect(invalid.out).toContain('引数が不正');
    const help = await run(['--help'], home);
    expect(help.code, help.out).toBe(0);
    expect(help.out).toContain('使い方');
    expect(received).toHaveLength(0);
  });

  it('HOME が不正（未設定）なら exit 2・送信しない', async () => {
    const { code, out } = await run([], null);
    expect(code, out).toBe(2);
    expect(out).toContain('HOME が不正');
    expect(received).toHaveLength(0);
  });
});
