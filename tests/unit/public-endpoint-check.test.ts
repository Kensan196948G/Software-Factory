import { execFile } from 'node:child_process';
import {
  chmodSync,
  existsSync,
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

function stateDir() {
  return join(home, '.local/state/mirai-sf/public-endpoint');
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

  it('引数不正は exit 2（値は出さない）', async () => {
    const cases: string[][] = [
      ['--unknown-option'],
      ['--public-url', 'ftp://127.0.0.1/'],
      ['--public-url', 'staging=http://user:pass@127.0.0.1/'],
      ['--health-url', 'staging=http://127.0.0.1/healthz?token=SHOULD_NOT_APPEAR'],
      ['--public-url', 'staging=http://127.0.0.1/a', '--public-url', 'staging=http://127.0.0.1/b'],
      ['--public-url', 'dev=http://127.0.0.1/a'],
      ['--health-url'],
      ['--json', '--public-url', 'staging=http://127.0.0.1/a', '--public-url', 'b', '--public-url', 'c'],
    ];
    for (const item of cases) {
      const { code, out } = await run(item);
      expect(code, `${item.join(' ')}\n${out}`).toBe(2);
      expect(out).not.toContain('user:pass');
      expect(out).not.toContain('SHOULD_NOT_APPEAR');
      expect(out).not.toContain('unknown-option');
    }
  });

  it('タイムアウトの環境変数が不正なら exit 2（値を出さない）', async () => {
    const { code, out } = await run(args(), { MIRAI_SF_PUBLIC_ENDPOINT_TIMEOUT_MS: 'abc' });
    expect(code, out).toBe(2);
    expect(out).not.toContain('abc');
  });
});
