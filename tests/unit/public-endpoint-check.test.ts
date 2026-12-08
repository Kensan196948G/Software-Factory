import { execFile } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

// scripts/ops/public-endpoint-check.mjs（B3-6）のテスト。
// HOME を一時ディレクトリへ向け、ローカルに立てた HTTP サーバ（127.0.0.1 の動的ポート）と
// 偽の systemctl（PATH の先頭に置く）だけを使う。実機の公開 URL・Staging/本番・systemd には触らない。

const SCRIPT = resolve('scripts/ops/public-endpoint-check.mjs');
const ACCESS_HOST = 'winter-lake-f4c9.cloudflareaccess.com';
const ACCESS_LOCATION = `https://${ACCESS_HOST}/cdn-cgi/access/login/sf?token=SECRET_TOKEN&redirect_url=https%3A%2F%2Fsf.mirai-dx-platform.com%2F`;
const SECRET = 'SECRET_TOKEN';

let server: Server;
let port = 0;
let base = '';
let root = '';
let home = '';
let binDir = '';

type RunResult = { code: number; out: string; json: any };

function run(args: string[], extraEnv: Record<string, string | undefined> = {}): Promise<RunResult> {
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    PATH: `${binDir}:${process.env.PATH ?? ''}`,
    ...extraEnv,
  };
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete env[key];
  }
  return new Promise((resolvePromise) => {
    execFile(process.execPath, [SCRIPT, ...args], { env, timeout: 30_000 }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
      let parsed: any = null;
      if (args.includes('--json')) {
        try {
          parsed = JSON.parse(stdout);
        } catch {
          parsed = null;
        }
      }
      resolvePromise({ code, out: `${stdout}\n${stderr}`, json: parsed });
    });
  });
}

/** 既定の監視対象をローカルのサーバへ向ける（公開 URL は両環境とも /pub-302、healthz は /health-ok）。 */
function args(overrides: { pub?: string; health?: string } = {}): string[] {
  const pub = overrides.pub ?? '/pub-302';
  const health = overrides.health ?? '/health-ok';
  return [
    '--json',
    '--public-url',
    `staging=${base}${pub}`,
    '--public-url',
    `production=${base}${pub}`,
    '--health-url',
    `staging=${base}${health}`,
    '--health-url',
    `production=${base}${health}`,
  ];
}

/** `--json` を外した（ログを確認するための）引数。 */
function textArgs(): string[] {
  return args().filter((arg) => arg !== '--json');
}

function stateDir() {
  return join(home, '.local/state/mirai-sf/public-endpoint');
}

/** JST の月（YYYY-MM）。offsetMonths=-1 で前月。 */
function jstMonth(offsetMonths: number) {
  const now = new Date(Date.now() + 9 * 60 * 60 * 1000);
  const index = now.getUTCFullYear() * 12 + now.getUTCMonth() + offsetMonths;
  const year = Math.floor(index / 12);
  const month = (index % 12) + 1;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`;
}

/** 記録ディレクトリを作り、指定した月の記録ファイル（0600）を置く。 */
function writeMonthFiles(names: string[]) {
  mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  for (const name of names) writeFileSync(join(stateDir(), name), '{"dummy":true}\n', { mode: 0o600 });
}

/** 追記された 1 行を読む（無ければ null）。 */
function readRecord(): any {
  const month = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 7);
  const file = join(stateDir(), `${month}.jsonl`);
  if (!existsSync(file)) return null;
  const lines = readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line !== '');
  return { lines, first: JSON.parse(lines[0] ?? '') };
}

beforeAll(async () => {
  server = createServer((request, response) => {
    const path = request.url ?? '/';
    if (path.startsWith('/pub-302')) {
      response.writeHead(302, { location: ACCESS_LOCATION });
      response.end();
      return;
    }
    if (path.startsWith('/pub-301')) {
      response.writeHead(301, { location: ACCESS_LOCATION });
      response.end();
      return;
    }
    if (path.startsWith('/pub-evil')) {
      response.writeHead(302, { location: 'https://evil.example.com/login?token=SECRET_TOKEN' });
      response.end();
      return;
    }
    if (path.startsWith('/pub-200')) {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('<html>login page</html>');
      return;
    }
    if (path.startsWith('/pub-no-location')) {
      response.writeHead(302);
      response.end();
      return;
    }
    if (path.startsWith('/health-ok')) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ status: 'ok', db: { ok: true }, commit: 'a'.repeat(40) }));
      return;
    }
    if (path.startsWith('/health-db-false')) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ status: 'ok', db: { ok: false } }));
      return;
    }
    if (path.startsWith('/health-500')) {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ status: 'error', db: { ok: false } }));
      return;
    }
    if (path.startsWith('/health-text')) {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end('not json');
      return;
    }
    if (path.startsWith('/health-weird')) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ status: 'ok\nINJECTED', db: { ok: 'yes' }, auth: { teamDomain: 'secret.example' } }));
      return;
    }
    if (path.startsWith('/health-slow')) {
      setTimeout(() => {
        if (response.writableEnded) return;
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ status: 'ok', db: { ok: true } }));
      }, 2000);
      return;
    }
    response.writeHead(404, { 'content-type': 'text/plain' });
    response.end('not found');
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
  port = (server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;

  root = mkdtempSync(join(tmpdir(), 'mirai-sf-public-endpoint-'));
  binDir = join(root, 'bin');
  mkdirSync(binDir, { recursive: true, mode: 0o700 });
  // 偽 systemctl（テスト専用）。is-active に対して FAKE_TUNNEL_STATE（既定 active）を返す。
  const fakeSystemctl = `#!/bin/sh
if [ "$1" = "--user" ] && [ "$2" = "is-active" ]; then
  state="\${FAKE_TUNNEL_STATE:-active}"
  printf '%s\\n' "$state"
  if [ "$state" = "active" ]; then exit 0; fi
  exit 3
fi
printf 'unexpected arguments\\n' >&2
exit 1
`;
  writeFileSync(join(binDir, 'systemctl'), fakeSystemctl);
  chmodSync(join(binDir, 'systemctl'), 0o755);
});

afterAll(async () => {
  server.closeAllConnections?.();
  await new Promise<void>((done) => server.close(() => done()));
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  home = mkdtempSync(join(root, 'home-'));
  // 記録先もテストごとに作る（前のテストの行を数えない）
});

/** 一時的に listen して閉じたポート（接続拒否の再現用）。 */
async function closedPort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, '127.0.0.1', () => done()));
  const closed = (probe.address() as AddressInfo).port;
  await new Promise<void>((done) => probe.close(() => done()));
  return closed;
}

describe('public-endpoint-check.mjs', () => {
  it('302 で *.cloudflareaccess.com へリダイレクト・healthz 200・tunnel active を 1 行で記録する（0600 / 0700）', async () => {
    const { code, json, out } = await run(args());
    expect(code, out).toBe(0);
    expect(json).toMatchObject({
      version: 1,
      tool: 'public-endpoint-check',
      dryRun: false,
      recorded: true,
      writeError: null,
      ok: true,
    });
    for (const environment of ['staging', 'production'] as const) {
      expect(json.public[environment]).toMatchObject({
        host: `127.0.0.1:${port}`,
        reachable: true,
        httpStatus: 302,
        redirectHost: ACCESS_HOST,
        ok: true,
        error: null,
      });
      expect(json.local[environment]).toMatchObject({ httpStatus: 200, appStatus: 'ok', dbOk: true, ok: true, error: null });
      expect(json.tunnels[environment]).toMatchObject({ state: 'active', ok: true, error: null });
    }
    expect(json.tunnels.staging.unit).toBe('mirai-sf-tunnel.service');
    expect(json.tunnels.production.unit).toBe('mirai-sf-prod-tunnel.service');

    const month = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 7);
    expect(json.file).toBe(`~/.local/state/mirai-sf/public-endpoint/${month}.jsonl`);
    expect(statSync(stateDir()).mode & 0o777).toBe(0o700);
    const stored = readRecord();
    expect(stored?.lines).toHaveLength(1);
    expect(Object.keys(stored.first)).toEqual(['at', 'version', 'tool', 'public', 'local', 'tunnels', 'ok']);
    expect(Object.keys(stored.first.public.staging)).toEqual([
      'host',
      'reachable',
      'httpStatus',
      'redirectHost',
      'ok',
      'error',
      'ms',
    ]);
    expect(statSync(join(stateDir(), `${month}.jsonl`)).mode & 0o777).toBe(0o600);

    // 秘密・パス・クエリ・Access のログイン画面の中身を出さない
    expect(stored?.lines.join('\n')).not.toContain(SECRET);
    expect(stored?.lines.join('\n')).not.toContain('cdn-cgi');
    expect(stored?.lines.join('\n')).not.toContain('redirect_url');
    expect(out).not.toContain(SECRET);
    expect(out).not.toContain('cdn-cgi');
    expect(out).not.toContain('teamDomain');
    expect(out).not.toContain('secret.example');
  });

  it('302 でも Access 以外のホストなら失敗（exit 1）。ホストだけを記録しクエリは残さない', async () => {
    const { code, json, out } = await run(args({ pub: '/pub-evil' }));
    expect(code, out).toBe(1);
    expect(json.ok).toBe(false);
    expect(json.recorded).toBe(true);
    expect(json.public.staging).toMatchObject({
      reachable: true,
      httpStatus: 302,
      redirectHost: 'evil.example.com',
      ok: false,
      error: 'not-access-host',
    });
    expect(readRecord()?.lines.join('\n')).not.toContain(SECRET);
    expect(out).not.toContain(SECRET);
  });

  it('302 以外（200・301）と location 無しは失敗として記録する', async () => {
    const plain = await run(args({ pub: '/pub-200' }));
    expect(plain.code, plain.out).toBe(1);
    expect(plain.json.public.staging).toMatchObject({ httpStatus: 200, redirectHost: null, ok: false, error: 'no-location' });

    const moved = await run(args({ pub: '/pub-301' }));
    expect(moved.code, moved.out).toBe(1);
    expect(moved.json.public.staging).toMatchObject({
      httpStatus: 301,
      redirectHost: ACCESS_HOST,
      ok: false,
      error: 'unexpected-status',
    });

    const missing = await run(args({ pub: '/pub-no-location' }));
    expect(missing.code, missing.out).toBe(1);
    expect(missing.json.public.staging).toMatchObject({ httpStatus: 302, redirectHost: null, ok: false, error: 'no-location' });
  });

  it('ネットワークエラーは reachable:false として記録し exit 1（隠さない）', async () => {
    const refused = await closedPort();
    const { code, json, out } = await run([
      '--json',
      '--public-url',
      `staging=http://127.0.0.1:${refused}/`,
      '--public-url',
      `production=${base}/pub-302`,
      '--health-url',
      `staging=${base}/health-ok`,
      '--health-url',
      `production=${base}/health-ok`,
    ]);
    expect(code, out).toBe(1);
    expect(json.ok).toBe(false);
    expect(json.recorded).toBe(true);
    expect(json.public.staging).toMatchObject({
      reachable: false,
      httpStatus: null,
      redirectHost: null,
      ok: false,
      error: 'ECONNREFUSED',
    });
    expect(json.public.production.ok).toBe(true);
    expect(readRecord()?.first.public.staging.reachable).toBe(false);
  });

  it('タイムアウトは reachable:false・error=timeout として記録し exit 1', async () => {
    const { code, json, out } = await run(args({ health: '/health-slow' }), {
      MIRAI_SF_PUBLIC_ENDPOINT_TIMEOUT_MS: '300',
    });
    expect(code, out).toBe(1);
    expect(json.local.staging).toMatchObject({ httpStatus: null, ok: false, error: 'timeout' });
    expect(json.recorded).toBe(true);
  });

  it('healthz の 200 以外・本文不正・db.ok=false は失敗（本文の値は記録しない）', async () => {
    const dbFalse = await run(args({ health: '/health-db-false' }));
    expect(dbFalse.code, dbFalse.out).toBe(1);
    expect(dbFalse.json.local.staging).toMatchObject({
      httpStatus: 200,
      appStatus: 'ok',
      dbOk: false,
      ok: false,
      error: 'db-not-ok',
    });

    const error500 = await run(args({ health: '/health-500' }));
    expect(error500.code, error500.out).toBe(1);
    expect(error500.json.local.staging).toMatchObject({ httpStatus: 500, ok: false, error: 'unexpected-status' });

    const notJson = await run(args({ health: '/health-text' }));
    expect(notJson.code, notJson.out).toBe(1);
    expect(notJson.json.local.staging).toMatchObject({ appStatus: null, ok: false, error: 'invalid-json' });

    const weird = await run(args({ health: '/health-weird' }));
    expect(weird.code, weird.out).toBe(1);
    expect(weird.json.local.staging).toMatchObject({ appStatus: null, dbOk: null, ok: false, error: 'status-not-ok' });
    expect(readRecord()?.lines.join('\n')).not.toContain('INJECTED');
    expect(readRecord()?.lines.join('\n')).not.toContain('secret.example');
  });

  it('トンネルが active でなければ exit 1（状態を記録する）', async () => {
    const { code, json, out } = await run(args(), { FAKE_TUNNEL_STATE: 'inactive' });
    expect(code, out).toBe(1);
    expect(json.tunnels.staging).toMatchObject({ state: 'inactive', ok: false, error: 'not-active' });
    expect(json.tunnels.production.ok).toBe(false);
    expect(json.ok).toBe(false);
  });

  it('--dry-run は確認するが記録しない（ディレクトリも作らない）', async () => {
    const { code, json, out } = await run([...args(), '--dry-run']);
    expect(code, out).toBe(0);
    expect(json).toMatchObject({ dryRun: true, recorded: false, ok: true });
    expect(json.file).toContain('--dry-run');
    expect(existsSync(stateDir())).toBe(false);
  });

  it('2 回実行すると 2 行追記する（上書きしない）', async () => {
    const first = await run(args());
    expect(first.code, first.out).toBe(0);
    const second = await run(args());
    expect(second.code, second.out).toBe(0);
    const stored = readRecord();
    expect(stored?.lines).toHaveLength(2);
    expect(stored?.first.at).toBeTruthy();
  });

  it('記録先がシンボリックリンクなら書かずに exit 1（リンク先へ書かない）', async () => {
    const outside = join(home, 'outside');
    mkdirSync(join(home, '.local/state/mirai-sf'), { recursive: true, mode: 0o700 });
    mkdirSync(outside, { recursive: true, mode: 0o700 });
    symlinkSync(outside, stateDir());
    const { code, json, out } = await run(args());
    expect(code, out).toBe(1);
    expect(json).toMatchObject({ ok: true, recorded: false });
    expect(json.writeError).toContain('記録に失敗しました');
    expect(existsSync(join(outside, new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 7) + '.jsonl'))).toBe(false);
  });

  it('既定 24 か月より古い YYYY-MM.jsonl だけを削除する（境界・対象外・シンボリックリンクは残す）', async () => {
    const old = jstMonth(-25);
    const older = jstMonth(-30);
    const boundary = jstMonth(-24);
    const previous = jstMonth(-1);
    const current = jstMonth(0);
    writeMonthFiles([
      `${old}.jsonl`,
      `${older}.jsonl`,
      `${boundary}.jsonl`,
      `${previous}.jsonl`,
      // 対象外（このパターンに一致しないもの）
      `${old}.jsonl.bak`,
      `x${old}.jsonl`,
      `${old.slice(0, 4)}-1.jsonl`,
      `${old.slice(0, 4)}-13.jsonl`,
    ]);
    mkdirSync(join(stateDir(), `${jstMonth(-26)}.jsonl`), { recursive: true, mode: 0o700 });
    const outside = join(home, 'outside');
    mkdirSync(outside, { recursive: true, mode: 0o700 });
    writeFileSync(join(outside, 'target.json'), 'keep me\n');
    symlinkSync(join(outside, 'target.json'), join(stateDir(), `${jstMonth(-27)}.jsonl`));

    const { code, json, out } = await run([...args(), '--keep-months', '24']);
    expect(code, out).toBe(0);
    expect(json.recorded).toBe(true);
    expect(json.retention).toMatchObject({
      enabled: true,
      keepMonths: 24,
      cutoffMonth: boundary,
      deleted: 2,
      wouldDelete: 0,
      failed: 0,
      error: null,
    });
    expect(existsSync(join(stateDir(), `${old}.jsonl`))).toBe(false);
    expect(existsSync(join(stateDir(), `${older}.jsonl`))).toBe(false);
    expect(existsSync(join(stateDir(), `${boundary}.jsonl`))).toBe(true);
    expect(existsSync(join(stateDir(), `${previous}.jsonl`))).toBe(true);
    expect(existsSync(join(stateDir(), `${current}.jsonl`))).toBe(true);
    expect(existsSync(join(stateDir(), `${old}.jsonl.bak`))).toBe(true);
    expect(existsSync(join(stateDir(), `x${old}.jsonl`))).toBe(true);
    expect(existsSync(join(stateDir(), `${old.slice(0, 4)}-1.jsonl`))).toBe(true);
    expect(existsSync(join(stateDir(), `${old.slice(0, 4)}-13.jsonl`))).toBe(true);
    expect(statSync(join(stateDir(), `${jstMonth(-26)}.jsonl`)).isDirectory()).toBe(true);
    expect(lstatSync(join(stateDir(), `${jstMonth(-27)}.jsonl`)).isSymbolicLink()).toBe(true);
    expect(existsSync(join(outside, 'target.json'))).toBe(true);
    // 追記された記録の形は変えない（保持期間の情報は stdout の JSON とログだけ）
    expect(Object.keys(readRecord()?.first ?? {})).toEqual(['at', 'version', 'tool', 'public', 'local', 'tunnels', 'ok']);
  });

  it('--keep-months 1 の境界（2 か月前は削除・1 か月前は残す）', async () => {
    writeMonthFiles([`${jstMonth(-2)}.jsonl`, `${jstMonth(-1)}.jsonl`, `${jstMonth(0)}.jsonl`]);
    const { code, json, out } = await run([...args(), '--keep-months', '1']);
    expect(code, out).toBe(0);
    expect(json.retention).toMatchObject({ keepMonths: 1, cutoffMonth: jstMonth(-1), deleted: 1, error: null });
    expect(existsSync(join(stateDir(), `${jstMonth(-2)}.jsonl`))).toBe(false);
    expect(existsSync(join(stateDir(), `${jstMonth(-1)}.jsonl`))).toBe(true);
    expect(existsSync(join(stateDir(), `${jstMonth(0)}.jsonl`))).toBe(true);
  });

  it('--keep-months 0 は無効（古い記録を削除しない）', async () => {
    writeMonthFiles([`${jstMonth(-120)}.jsonl`]);
    const { code, json, out } = await run([...args(), '--keep-months', '0']);
    expect(code, out).toBe(0);
    expect(json.retention).toMatchObject({ enabled: false, keepMonths: 0, deleted: 0, wouldDelete: 0, error: null });
    expect(existsSync(join(stateDir(), `${jstMonth(-120)}.jsonl`))).toBe(true);
  });

  it('--dry-run は削除せず、削除対象の件数だけを出す', async () => {
    writeMonthFiles([`${jstMonth(-25)}.jsonl`, `${jstMonth(-40)}.jsonl`]);
    const { code, json, out } = await run([...args(), '--dry-run', '--keep-months', '24']);
    expect(code, out).toBe(0);
    expect(json).toMatchObject({ dryRun: true, recorded: false });
    expect(json.retention).toMatchObject({ deleted: 0, wouldDelete: 2, failed: 0, error: null });
    expect(existsSync(join(stateDir(), `${jstMonth(-25)}.jsonl`))).toBe(true);
    expect(existsSync(join(stateDir(), `${jstMonth(-40)}.jsonl`))).toBe(true);
  });

  it('保持期間のログ（無効・削除件数・dry-run の対象件数）を出す', async () => {
    const disabled = await run([...textArgs(), '--keep-months', '0']);
    expect(disabled.code, disabled.out).toBe(0);
    expect(disabled.out).toContain('保持期間    : 無効（--keep-months 0）');

    writeMonthFiles([`${jstMonth(-25)}.jsonl`]);
    const removed = await run([...textArgs(), '--keep-months', '24']);
    expect(removed.code, removed.out).toBe(0);
    expect(removed.out).toContain('古い記録を削除 1 件');
    expect(removed.out).toContain(`基準月 ${jstMonth(-24)} より前`);
    expect(existsSync(join(stateDir(), `${jstMonth(-25)}.jsonl`))).toBe(false);

    writeMonthFiles([`${jstMonth(-40)}.jsonl`]);
    const dry = await run([...textArgs(), '--dry-run', '--keep-months', '24']);
    expect(dry.code, dry.out).toBe(0);
    expect(dry.out).toContain('保持期間    : 削除対象 1 件');
    expect(dry.out).toContain('--dry-run のため削除しない');
    expect(existsSync(join(stateDir(), `${jstMonth(-40)}.jsonl`))).toBe(true);
  });

  it('削除に失敗したら exit 1（記録は行い、失敗を隠さない）', async () => {
    const old = `${jstMonth(-25)}.jsonl`;
    writeMonthFiles([old]);
    // ディレクトリを書き込み不可にすると、追記（既存/新規ファイルへの書込み）はできるが unlink は失敗する
    chmodSync(stateDir(), 0o500);
    const { code, json, out } = await run([...args(), '--keep-months', '24']);
    expect(code, out).toBe(1);
    expect(json.recorded).toBe(true);
    expect(json.retention).toMatchObject({ deleted: 0, failed: 1, error: 'delete-failed' });
    expect(existsSync(join(stateDir(), old))).toBe(true);
    // 追記は成立している（記録ファイルが 0600 で作られ、ディレクトリは 0700 に戻る）
    const currentFile = join(stateDir(), `${jstMonth(0)}.jsonl`);
    expect(existsSync(currentFile)).toBe(true);
    expect(statSync(currentFile).mode & 0o777).toBe(0o600);
    expect(statSync(stateDir()).mode & 0o777).toBe(0o700);
  });

  it('引数不正は exit 2（値は出さない）', async () => {
    const cases: string[][] = [
      ['--unknown-option'],
      ['--public-url', 'ftp://127.0.0.1/'],
      ['--public-url', 'staging=http://user:pass@127.0.0.1/'],
      ['--health-url', 'staging=http://127.0.0.1/healthz?token=SHOULD_NOT_APPEAR'],
      ['--public-url', 'staging=http://127.0.0.1/a', '--public-url', 'staging=http://127.0.0.1/b'],
      ['--public-url', 'dev=http://127.0.0.1/a'],
      ['--keep-months', 'abc'],
      ['--keep-months', '99999'],
      ['--keep-months'],
      ['--health-url'],
      ['--json', '--public-url', 'staging=http://127.0.0.1/a', '--public-url', 'b', '--public-url', 'c'],
    ];
    for (const item of cases) {
      const { code, out } = await run(item);
      expect(code, `${item.join(' ')}\n${out}`).toBe(2);
      expect(out).not.toContain('user:pass');
      expect(out).not.toContain('SHOULD_NOT_APPEAR');
      expect(out).not.toContain('unknown-option');
      expect(out).not.toContain('abc');
      expect(out).not.toContain('99999');
    }
  });

  it('タイムアウトの環境変数が不正なら exit 2（値を出さない）', async () => {
    const { code, out } = await run(args(), { MIRAI_SF_PUBLIC_ENDPOINT_TIMEOUT_MS: 'abc' });
    expect(code, out).toBe(2);
    expect(out).not.toContain('abc');
  });
});
