import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// scripts/ops/offsite-r2.mjs の再試行と失敗理由の分類（B11-3）。
// 偽の wrangler を MIRAI_SF_WRANGLER で指定し、put/get の失敗を注入する。実 R2 には触れない。

const SCRIPT = fileURLToPath(new URL('../../scripts/ops/offsite-r2.mjs', import.meta.url));
const BUCKET = 'mirai-sf-prod-backups';
const PREFIX = 'mirai_sf_prod';

let work: string;
let home: string;
let store: string;
let state: string;
let fakeWrangler: string;
let dump: string;
let manifest: string;

function sha256(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

function writeFakeWrangler(): string {
  const path = join(work, 'fake-wrangler');
  const body = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const store = process.env.FAKE_STORE;
const stateFile = process.env.FAKE_STATE;
const readState = () => {
  try {
    return JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  } catch {
    return { puts: 0, gets: 0 };
  }
};
const writeState = (value) => fs.writeFileSync(stateFile, JSON.stringify(value));
const fail = (kind) => {
  const secret = process.env.FAKE_SECRET_MARKER || 'SECRET_MARKER';
  process.stderr.write(
    '✘ [ERROR] Failed to fetch https://api.example.invalid/accounts/' + secret + '-ACCOUNT/r2/buckets/' + secret +
      '-BUCKET/objects/' + kind + ' - 503: Service Unavailable;\\n' +
      '  {"success":false,"errors":[{"code":10043,"message":"Please look at https://example.invalid/x"}]}\\n' +
      '🪵  Logs were written to "/tmp/fake-wrangler-' + kind + '.log"\\n',
  );
  process.exit(1);
};
if (args[0] === 'r2' && args[1] === 'object' && args[2] === 'put') {
  const key = args[3];
  const file = args[5];
  const s = readState();
  s.puts += 1;
  writeState(s);
  if (s.puts <= Number(process.env.FAKE_FAIL_PUTS || 0)) fail('put');
  const target = path.join(store, key);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(file, target);
  process.exit(0);
}
if (args[0] === 'r2' && args[1] === 'object' && args[2] === 'get') {
  const key = args[3];
  const s = readState();
  s.gets += 1;
  writeState(s);
  if (s.gets <= Number(process.env.FAKE_FAIL_GETS || 0)) fail('get');
  const target = path.join(store, key);
  if (!fs.existsSync(target)) {
    process.stderr.write('object not found\\n');
    process.exit(1);
  }
  process.stdout.write(fs.readFileSync(target));
  process.exit(0);
}
process.stderr.write('unexpected args\\n');
process.exit(2);
`;
  writeFileSync(path, body, { mode: 0o755 });
  chmodSync(path, 0o755);
  return path;
}

function run(extraEnv: Record<string, string> = {}) {
  return spawnSync(process.execPath, [SCRIPT, dump, manifest], {
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: home,
      MIRAI_SF_WRANGLER: fakeWrangler,
      MIRAI_SF_OFFSITE_RETRY_DELAY_MS: '10',
      FAKE_STORE: store,
      FAKE_STATE: state,
      FAKE_SECRET_MARKER: 'DO_NOT_LEAK',
      ...extraEnv,
    },
  });
}

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'offsite-r2-test-'));
  home = join(work, 'home');
  store = join(work, 'store');
  state = join(work, 'state.json');
  mkdirSync(home, { recursive: true });
  mkdirSync(store, { recursive: true });
  fakeWrangler = writeFakeWrangler();
  dump = join(work, 'mirai_sf_prod-20261209T000000Z.dump');
  manifest = join(work, 'mirai_sf_prod-20261209T000000Z.manifest.tsv');
  writeFileSync(dump, 'FAKE-DUMP-CONTENT', { mode: 0o600 });
  writeFileSync(manifest, '# fake manifest\n1\n', { mode: 0o600 });
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

describe('offsite-r2: 再試行と失敗理由の分類（B11-3）', () => {
  it('put が 1 回失敗しても再試行で送信でき、マーカーを書く', () => {
    const result = run({ FAKE_FAIL_PUTS: '1' });
    expect(result.status).toBe(0);
    expect(result.stderr).toContain('再試行します');
    expect(result.stdout).toContain('offsite-r2 OK');
    const marker = `${dump}.r2.json`;
    expect(existsSync(marker)).toBe(true);
    const parsed = JSON.parse(readFileSync(marker, 'utf8'));
    expect(parsed.bucket).toBe(BUCKET);
    expect(parsed.dump.key).toBe(`${PREFIX}/mirai_sf_prod-20261209T000000Z.dump`);
    expect(parsed.dump.size).toBe(Buffer.byteLength('FAKE-DUMP-CONTENT'));
    expect(parsed.dump.sha256).toBe(sha256(Buffer.from('FAKE-DUMP-CONTENT')));
    expect(parsed.manifest.sha256).toBe(sha256(Buffer.from('# fake manifest\n1\n')));
    expect(Number.isNaN(Date.parse(parsed.uploadedAt))).toBe(false);
    expect(statSync(marker).mode & 0o777).toBe(0o600);
  });

  it('読み戻し（get）が 1 回失敗しても再試行で検証できる', () => {
    const result = run({ FAKE_FAIL_GETS: '1' });
    expect(result.status).toBe(0);
    expect(result.stderr).toContain('再試行します');
    expect(existsSync(`${dump}.r2.json`)).toBe(true);
    const counters = JSON.parse(readFileSync(state, 'utf8'));
    expect(counters.puts).toBe(3);
    expect(counters.gets).toBe(3);
  });

  it('すべて失敗したら exit 1・マーカーなし・理由は分類だけ（URL/ID/秘密を出さない）', () => {
    const result = run({ FAKE_FAIL_PUTS: '99' });
    expect(result.status).toBe(1);
    expect(existsSync(`${dump}.r2.json`)).toBe(false);
    expect(result.stderr).toContain('HTTP 503');
    expect(result.stderr).toContain('API code 10043');
    expect(result.stderr).toContain('3 回試行して失敗');
    expect(result.stderr).not.toContain('DO_NOT_LEAK');
    expect(result.stderr).not.toContain('api.example.invalid');
    expect(result.stderr).not.toContain('SECRET_ACCOUNT');
    const counters = JSON.parse(readFileSync(state, 'utf8'));
    expect(counters.puts).toBe(6);
  });

  it('再試行の設定が不正なら exit 2（値を出さない）', () => {
    const result = run({ MIRAI_SF_OFFSITE_RETRY_ATTEMPTS: '0' });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('1〜5 の整数');
    expect(result.stderr).not.toContain('DO_NOT_LEAK');
    expect(existsSync(`${dump}.r2.json`)).toBe(false);
  });

  it('wrangler が見つからなければ exit 2', () => {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, PATH: '/usr/bin:/bin' };
    delete env.MIRAI_SF_WRANGLER;
    const result = spawnSync(process.execPath, [SCRIPT, dump, manifest], { encoding: 'utf8', env });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('wrangler が見つかりません');
    expect(existsSync(`${dump}.r2.json`)).toBe(false);
  });
});
