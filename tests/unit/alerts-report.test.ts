import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

// scripts/ops/alerts-report.mjs のダイジェスト・fail-closed テスト。
// HOME を一時ディレクトリへ向け、合成した alerts.jsonl / healthcheck.json / secops.json だけを使う。
// systemctl は PATH 上の偽物（シェルスクリプト）に差し替え、実機の systemd には触らない。

const SCRIPT = resolve('scripts/ops/alerts-report.mjs');
const DAY = 24 * 60 * 60 * 1000;
const SECRET_EMAIL = 'operator-secret@example.com';
const SECRET_QUERY = 'token=should-not-appear';
const SECRET_REASON = 'secret-failure-reason-should-not-appear';

let root = '';
let bin = '';
let home = '';
let staging = '';
let production = '';

type RunResult = { code: number; out: string; json: any };

function shellQuote(value: string) {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** PATH 上の systemctl を、指定した行を出す偽物に差し替える（exitCode で「実行できない」も再現する）。 */
function installSystemctl(lines: string[] = [], exitCode = 0) {
  const body = lines.map((line) => `printf '%s\\n' ${shellQuote(line)}`).join('\n');
  writeFileSync(join(bin, 'systemctl'), `#!/bin/sh\n${body}\nexit ${exitCode}\n`, { mode: 0o755 });
}

function run(args: string[], json = true): Promise<RunResult> {
  return new Promise((resolvePromise) => {
    execFile(
      process.execPath,
      [SCRIPT, ...args],
      { env: { PATH: `${bin}:${process.env.PATH}`, HOME: home }, timeout: 30_000 },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
        let parsed: any = null;
        if (json) {
          try {
            parsed = JSON.parse(stdout);
          } catch {
            parsed = null;
          }
        }
        resolvePromise({ code, out: `${stdout}\n${stderr}`, json: parsed });
      },
    );
  });
}

function isoAgo(ms: number) {
  return new Date(Date.now() - ms).toISOString();
}

function alertLine(at: string, unit: string, result = 'exit-code') {
  return JSON.stringify({ at, unit, result });
}

function writeAlerts(dir: string, lines: string[]) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, 'alerts.jsonl'), `${lines.join('\n')}\n`, { mode: 0o600 });
}

function writeState(dir: string, name: string, value: unknown) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, name), `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

function expectNoSecrets(out: string) {
  expect(out).not.toContain(SECRET_EMAIL);
  expect(out).not.toContain(SECRET_QUERY);
  expect(out).not.toContain(SECRET_REASON);
  expect(out).not.toContain(home);
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'mirai-sf-alerts-report-'));
  bin = join(root, 'bin');
  mkdirSync(bin, { recursive: true, mode: 0o755 });
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  home = mkdtempSync(join(root, 'home-'));
  staging = join(home, '.local/state/mirai-sf');
  production = join(home, '.local/state/mirai-sf-prod');
  installSystemctl();
});

describe('alerts-report.mjs', () => {
  it('記録が無ければ 0 件・異常なし（終了コード 0）。失敗 unit も無い', async () => {
    const { code, json, out } = await run(['--json']);
    expect(code, out).toBe(0);
    expect(json).toMatchObject({
      version: 1,
      tool: 'alerts-report',
      verdict: 'ok',
      reasons: [],
      window: { days: 7 },
      systemd: { available: true, units: [] },
    });
    expect(json.environments.staging.alerts).toMatchObject({ exists: false, total: 0, inWindow: 0, invalidLines: 0 });
    expect(json.environments.staging.healthcheck).toMatchObject({ exists: false, ok: null });
    expect(json.environments.production.alerts).toMatchObject({ exists: false, total: 0 });

    const text = await run([], false);
    expect(text.code, text.out).toBe(0);
    expect(text.out).toContain('# 失敗監視ダイジェスト（読取り専用）');
    expect(text.out).toContain('失敗アラートはありません');
    expect(text.out).toContain('アラート記録: 記録なし（0 件）');
    expectNoSecrets(text.out);
  });

  it('期間内の失敗アラートを unit・結果・最終時刻で集計し、終了コード 1', async () => {
    writeAlerts(staging, [
      alertLine(isoAgo(3 * 60 * 60 * 1000), 'mirai-sf-backup.service', 'exit-code'),
      alertLine(isoAgo(2 * 60 * 60 * 1000), 'mirai-sf-backup.service', 'signal'),
      alertLine(isoAgo(60 * 60 * 1000), 'mirai-sf-worker.service', 'exit-code'),
      alertLine(isoAgo(10 * DAY), 'mirai-sf-autofollow.service', 'exit-code'),
    ]);
    const { code, json, out } = await run(['--json']);
    expect(code, out).toBe(1);
    expect(json.verdict).toBe('alert');
    expect(json.environments.staging.alerts).toMatchObject({
      exists: true,
      total: 4,
      inWindow: 3,
      outsideWindow: 1,
      invalidLines: 0,
    });
    expect(json.environments.staging.alerts.byUnit).toEqual([
      {
        unit: 'mirai-sf-backup.service',
        count: 2,
        lastAt: json.environments.staging.alerts.byUnit[0].lastAt,
        results: { 'exit-code': 1, signal: 1 },
      },
      {
        unit: 'mirai-sf-worker.service',
        count: 1,
        lastAt: json.environments.staging.alerts.byUnit[1].lastAt,
        results: { 'exit-code': 1 },
      },
    ]);
    expect(json.reasons.join('\n')).toContain('staging: 期間内の失敗アラートが 3 件あります');

    const text = await run([], false);
    expect(text.out).toContain('mirai-sf-backup.service: 2 件（exit-code 1 / signal 1');
    expect(text.out).toContain('mirai-sf-worker.service: 1 件');
    expectNoSecrets(text.out);
  });

  it('失敗中の mirai-sf 系 unit を systemctl から拾い、mirai-sf 以外は出さない', async () => {
    installSystemctl([
      '● mirai-sf-worker.service loaded failed failed Mirai SF worker',
      'other-ops.service loaded failed failed Other',
      '● mirai-sf-prod-api.service loaded failed failed Mirai SF production API',
    ]);
    const { code, json, out } = await run(['--json']);
    expect(code, out).toBe(1);
    expect(json.systemd).toMatchObject({ available: true, units: ['mirai-sf-prod-api.service', 'mirai-sf-worker.service'] });
    expect(json.reasons.join('\n')).toContain('失敗中の mirai-sf 系 unit が 2 件あります');

    const text = await run([], false);
    expect(text.out).toContain('## systemd（--user --failed）');
    expect(text.out).toContain('mirai-sf-worker.service');
    expect(text.out).not.toContain('other-ops.service');
  });

  it('systemctl を実行できないときは「異常なし」にせず終了コード 1', async () => {
    installSystemctl([], 3);
    const { code, json, out } = await run(['--json']);
    expect(code, out).toBe(1);
    expect(json.systemd).toMatchObject({ available: false, units: [] });
    expect(json.reasons.join('\n')).toContain('失敗中の unit を確認できません');

    const text = await run([], false);
    expect(text.out).toContain('確認できません');
  });

  it('--days で期間を変える（2 日前のアラートは --days 1 では数えない）', async () => {
    writeAlerts(staging, [alertLine(isoAgo(2 * DAY), 'mirai-sf-backup.service')]);
    const day = await run(['--days', '1', '--json']);
    expect(day.code, day.out).toBe(0);
    expect(day.json.window.days).toBe(1);
    expect(day.json.environments.staging.alerts).toMatchObject({ total: 1, inWindow: 0, outsideWindow: 1 });

    const week = await run(['--days', '7', '--json']);
    expect(week.code, week.out).toBe(1);
    expect(week.json.environments.staging.alerts.inWindow).toBe(1);
  });

  it('healthcheck.json の連続失敗・累計失敗・最終失敗と、OK でない状態を出す', async () => {
    writeState(production, 'healthcheck.json', {
      ok: false,
      consecutiveFailures: 3,
      totalFailures: 9,
      lastFailureAt: '2026-12-05T06:45:03.000Z',
      checkedAt: '2026-12-05T06:50:00.000Z',
      url: `http://127.0.0.1:8783/healthz?${SECRET_QUERY}`,
      lastFailureReason: SECRET_REASON,
    });
    const { code, json, out } = await run(['--json']);
    expect(code, out).toBe(1);
    expect(json.environments.production.healthcheck).toMatchObject({
      exists: true,
      ok: false,
      consecutiveFailures: 3,
      totalFailures: 9,
      lastFailureAt: '2026-12-05T06:45:03.000Z',
      checkedAt: '2026-12-05T06:50:00.000Z',
    });
    expect(json.reasons.join('\n')).toContain('production: healthcheck が NG の状態です（連続失敗 3 回）');
    expectNoSecrets(out);

    const text = await run([], false);
    expect(text.out).toContain('healthcheck : ok=false 連続失敗=3 累計失敗=9');
    expectNoSecrets(text.out);
  });

  it('secops.json の checkedAt / ok を出し、NG は終了コード 1', async () => {
    writeState(staging, 'secops.json', {
      checkedAt: '2026-12-06T21:35:00.000Z',
      ok: false,
      secretScan: { detail: SECRET_REASON },
    });
    const { code, json, out } = await run(['--json']);
    expect(code, out).toBe(1);
    expect(json.environments.staging.secops).toEqual({
      exists: true,
      unreadable: null,
      ok: false,
      checkedAt: '2026-12-06T21:35:00.000Z',
    });
    expect(json.reasons.join('\n')).toContain('staging: SecOps の定期チェックが NG です');
    expect(out).not.toContain(SECRET_REASON);
  });

  it('壊れた行・壊れた状態ファイルは黙って除外せず、内容を出さずに終了コード 1', async () => {
    writeAlerts(staging, [
      alertLine(isoAgo(60 * 60 * 1000), 'mirai-sf-backup.service'),
      `{"at":"${isoAgo(60 * 60 * 1000)}","unit":"bad unit ${SECRET_EMAIL}?${SECRET_QUERY}","result":"exit-code"}`,
      '{"at":"2026-02-31T00:00:00Z","unit":"mirai-sf-worker.service"}',
      `{"at":"${isoAgo(60 * 60 * 1000)}","unit":"mirai-sf-worker.service","result":"${SECRET_REASON}"`,
    ]);
    writeState(staging, 'healthcheck.json', { ok: true, checkedAt: 'not-a-time' });
    const { code, json, out } = await run(['--json']);
    expect(code, out).toBe(1);
    expect(json.environments.staging.alerts).toMatchObject({ total: 1, inWindow: 1, invalidLines: 3 });
    expect(json.reasons.join('\n')).toContain('staging: alerts.jsonl に解釈できない行が 3 件あります');
    expect(json.environments.staging.healthcheck).toMatchObject({ exists: true, ok: true, checkedAt: null });
    expectNoSecrets(out);

    const text = await run([], false);
    expect(text.out).toContain('不正な行 3');
    expectNoSecrets(text.out);
  });

  it('壊れた healthcheck.json は読めないとして終了コード 1（中身は出さない）', async () => {
    mkdirSync(staging, { recursive: true, mode: 0o700 });
    writeFileSync(join(staging, 'healthcheck.json'), `{"ok":false,"lastFailureReason":"${SECRET_REASON}", broken`, {
      mode: 0o600,
    });
    const { code, json, out } = await run(['--json']);
    expect(code, out).toBe(1);
    expect(json.environments.staging.healthcheck).toMatchObject({ exists: true, unreadable: 'JSON として解釈できません' });
    expectNoSecrets(out);
  });

  it('シンボリックリンクの alerts.jsonl は追跡せず終了コード 1（リンク先も出さない）', async () => {
    const target = join(home, 'outside-alerts.jsonl');
    writeFileSync(target, `${alertLine(isoAgo(60 * 60 * 1000), 'mirai-sf-backup.service')}\n`, { mode: 0o600 });
    mkdirSync(staging, { recursive: true, mode: 0o700 });
    symlinkSync(target, join(staging, 'alerts.jsonl'));
    const { code, json, out } = await run(['--json']);
    expect(code, out).toBe(1);
    expect(json.environments.staging.alerts).toMatchObject({
      exists: true,
      unreadable: '通常ファイルではありません（シンボリックリンク等は不可）',
    });
    expect(out).not.toContain(target);
    expectNoSecrets(out);
  });

  it('既定では書き込まず、--write のときだけ alerts-report.json を 0600 で書く', async () => {
    installSystemctl();
    const before = staging;
    const noWrite = await run(['--json']);
    expect(noWrite.code, noWrite.out).toBe(0);
    expect(() => statSync(join(before, 'alerts-report.json'))).toThrow();

    const written = await run(['--json', '--write']);
    expect(written.code, written.out).toBe(0);
    const file = join(staging, 'alerts-report.json');
    const stored = JSON.parse(readFileSync(file, 'utf8'));
    expect(stored).toMatchObject({ version: 1, tool: 'alerts-report', verdict: 'ok' });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(written.json.write).toMatchObject({
      requested: true,
      ok: true,
      stateDir: '~/.local/state/mirai-sf',
      file: 'alerts-report.json',
    });
    expect(statSync(staging).mode & 0o777).toBe(0o700);
  });

  it('引数不正は終了コード 2（指定値は出さない）', async () => {
    const cases: string[][] = [['--days', '0'], ['--days', 'abc'], ['--days'], ['--unknown-option']];
    for (const args of cases) {
      const { code, out } = await run(args, false);
      expect(code, `${args.join(' ')}\n${out}`).toBe(2);
      expect(out).not.toContain('abc');
      expect(out).not.toContain('unknown-option');
    }
  });
});

// --- B5-6: 直近24時間の可用性（availability/YYYY-MM.jsonl）とバックアップ鮮度（backups/*.dump） ---

const MINUTE = 60 * 1000;

/** availability の 1 行（health-snapshot が書く形）。作り物の値だけを使う。 */
function availabilityLine(at: string, overrides: Record<string, unknown> = {}) {
  return {
    at,
    env: 'staging',
    httpStatus: 200,
    ms: 100,
    appStatus: 'ok',
    commit: 'abcdef0',
    dbOk: true,
    error: null,
    ...overrides,
  };
}

function writeAvailability(dir: string, records: unknown[]) {
  const month = new Date().toISOString().slice(0, 7);
  const target = join(dir, 'availability');
  mkdirSync(target, { recursive: true, mode: 0o700 });
  writeFileSync(join(target, `${month}.jsonl`), `${records.map((record) => JSON.stringify(record)).join('\n')}\n`, {
    mode: 0o600,
  });
}

/** backup.sh と同じ命名（<db>-YYYYMMDDTHHMMSSZ.dump）で、指定の経過分の dump を作る。 */
function writeDump(dir: string, minutesAgo: number, dbName = 'mirai_sf_test') {
  const stamp = new Date(Date.now() - minutesAgo * MINUTE)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z');
  const target = join(dir, 'backups');
  mkdirSync(target, { recursive: true, mode: 0o700 });
  writeFileSync(join(target, `${dbName}-${stamp}.dump`), 'synthetic dump', { mode: 0o600 });
}

describe('alerts-report.mjs（B5-6 可用性24h・バックアップ鮮度）', () => {
  it('24時間の可用性を集計する（サンプル・成功率・連続失敗最大。24時間より古い記録は数えない）', async () => {
    writeAvailability(staging, [
      availabilityLine(isoAgo(60 * MINUTE)),
      availabilityLine(isoAgo(2 * 60 * MINUTE), { httpStatus: 500, appStatus: 'error', dbOk: null }),
      availabilityLine(isoAgo(3 * 60 * MINUTE), { dbOk: false }),
      availabilityLine(isoAgo(4 * 60 * MINUTE)),
      availabilityLine(isoAgo(5 * 60 * MINUTE)),
      availabilityLine(isoAgo(30 * 60 * MINUTE)), // 24 時間より古い
    ]);
    writeAvailability(production, [availabilityLine(isoAgo(60 * MINUTE), { env: 'production' })]);

    const { code, json, out } = await run(['--json']);
    expect(code, out).toBe(0); // 失敗アラート・失敗 unit は無い（可用性は参考情報）
    expect(json.availability24h.window).toMatchObject({ hours: 24 });
    expect(json.availability24h.staging).toMatchObject({
      samples: 5,
      successes: 3,
      failures: 2,
      successRate: 0.6,
      maxConsecutiveFailures: 2,
      outsideWindow: 1,
      invalidLines: 0,
    });
    expect(json.availability24h.production).toMatchObject({ samples: 1, successes: 1, maxConsecutiveFailures: 0 });

    const text = await run([], false);
    expect(text.out).toContain('可用性24h  : サンプル 5 件（成功 3 = 60%、連続失敗最大 2）');
    expect(text.out).toContain('可用性24h  : サンプル 1 件（成功 1 = 100%、連続失敗最大 0）');
    expectNoSecrets(text.out);
  });

  it('バックアップ鮮度は両環境の最新 dump の経過分を出す（複数 dump の最新・symlink は数えない）', async () => {
    writeDump(staging, 200);
    writeDump(staging, 90);
    writeDump(production, 10, 'mirai_sf_prod');
    // 通常ファイルでない dump は数えない
    const outside = join(home, 'outside.dump');
    writeFileSync(outside, 'x', { mode: 0o600 });
    symlinkSync(outside, join(staging, 'backups', 'mirai_sf_test-20990101T000000Z.dump'));
    // dump 以外のファイルは対象外
    writeFileSync(join(staging, 'backups', 'mirai_sf_test-20990101T000000Z.manifest.tsv'), 'x', { mode: 0o600 });

    const { code, json, out } = await run(['--json']);
    expect(code, out).toBe(0);
    expect(json.backups.staging).toMatchObject({ exists: true, dumps: 2, skipped: 1 });
    expect(json.backups.staging.ageMinutes).toBeGreaterThanOrEqual(89);
    expect(json.backups.staging.ageMinutes).toBeLessThanOrEqual(91);
    expect(json.backups.production.ageMinutes).toBeGreaterThanOrEqual(9);
    expect(json.backups.production.ageMinutes).toBeLessThanOrEqual(11);

    const text = await run([], false);
    expect(text.out).toContain('バックアップ: 最新 ');
    expect(text.out).toContain('分前、dump 2 件');
    expectNoSecrets(text.out);
  });

  it('可用性・バックアップが無くても従来どおり exit 0（記録なしを失敗にしない）', async () => {
    const { code, json, out } = await run(['--json']);
    expect(code, out).toBe(0);
    for (const name of ['staging', 'production']) {
      expect(json.availability24h[name]).toMatchObject({ samples: 0, successRate: null, maxConsecutiveFailures: 0 });
      expect(json.backups[name]).toMatchObject({ exists: false, latestAt: null, ageMinutes: null });
    }
    const text = await run([], false);
    expect(text.out).toContain('可用性24h  : サンプルなし');
    expect(text.out).toContain('バックアップ: 記録なし');
  });

  it('既存の --json キーと終了コードを保ったまま availability24h / backups を追加する', async () => {
    writeAlerts(staging, [alertLine(isoAgo(60 * MINUTE), 'mirai-sf-backup.service')]);
    const { code, json, out } = await run(['--json']);
    expect(code, out).toBe(1); // 既存どおり: 期間内の失敗アラートあり
    for (const key of [
      'version',
      'tool',
      'generatedAt',
      'note',
      'window',
      'systemd',
      'environments',
      'verdict',
      'reasons',
      'warnings',
    ]) {
      expect(json, key).toHaveProperty(key);
    }
    expect(json.version).toBe(1);
    expect(json.environments.staging.alerts.inWindow).toBe(1);
    expect(json).toHaveProperty('availability24h.staging.samples');
    expect(json).toHaveProperty('backups.production.ageMinutes');
    expect(json.reasons.join('\n')).toContain('期間内の失敗アラートが 1 件あります');
  });

  it('壊れた可用性の行は参考情報（警告）に留め、既存の終了コードを変えない', async () => {
    const month = new Date().toISOString().slice(0, 7);
    const target = join(staging, 'availability');
    mkdirSync(target, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(target, `${month}.jsonl`),
      `{"at":"not-a-time","env":"staging"}\n${JSON.stringify(availabilityLine(isoAgo(60 * MINUTE)))}\n`,
      { mode: 0o600 },
    );
    const { code, json, out } = await run(['--json']);
    expect(code, out).toBe(0);
    expect(json.availability24h.staging).toMatchObject({ samples: 1, invalidLines: 1 });
    expect(json.warnings.join('\n')).toContain('24時間可用性に解釈できない行が 1 件');
    const text = await run([], false);
    expect(text.out).toContain('参考: staging: 24時間可用性に解釈できない行が 1 件');
  });

  it('availability のシンボリックリンクは追跡せず、警告に留める（終了コードは変えない）', async () => {
    const outside = join(home, 'outside-availability.jsonl');
    writeFileSync(outside, `${JSON.stringify(availabilityLine(isoAgo(60 * MINUTE)))}\n`, { mode: 0o600 });
    const dir = join(staging, 'availability');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    symlinkSync(outside, join(dir, `${new Date().toISOString().slice(0, 7)}.jsonl`));
    const { code, json, out } = await run(['--json']);
    expect(code, out).toBe(0);
    expect(json.availability24h.staging.unreadable.join('\n')).toContain('通常ファイルではありません');
    expect(out).not.toContain(outside);
    expectNoSecrets(out);
  });

  it('バックアップディレクトリが通常のディレクトリでないときは警告に留める（終了コードは変えない）', async () => {
    mkdirSync(staging, { recursive: true, mode: 0o700 });
    writeFileSync(join(staging, 'backups'), 'not a directory', { mode: 0o600 });
    const { code, json } = await run(['--json']);
    expect(code).toBe(0);
    expect(json.backups.staging.unreadable).toContain('通常のディレクトリではありません');
  });
});
