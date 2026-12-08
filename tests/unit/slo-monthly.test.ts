import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

// scripts/ops/slo-monthly.mjs（前月の可用性集計・月間 SLO 判定。B7-4）のテスト。
// HOME を一時ディレクトリへ向け、合成した availability/YYYY-MM.jsonl（UTC 月）だけを読ませる。
// 実機の状態ディレクトリ・DB・systemd・ネットワークには触らない。

const SCRIPT = resolve('scripts/ops/slo-monthly.mjs');
const COMMIT = 'a'.repeat(40);
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

let root = '';
let home = '';

type RunResult = { code: number; out: string; json: any };

function run(args: string[]): Promise<RunResult> {
  return new Promise((resolvePromise) => {
    execFile(
      process.execPath,
      [SCRIPT, ...args],
      { env: { HOME: home, PATH: process.env.PATH }, timeout: 20_000 },
      (error, stdout, stderr) => {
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
      },
    );
  });
}

function availabilityDir(environment: 'staging' | 'production'): string {
  const state = environment === 'staging' ? 'mirai-sf' : 'mirai-sf-prod';
  return join(home, '.local/state', state, 'availability');
}

function record(environment: 'staging' | 'production', at: string, overrides: Record<string, unknown> = {}) {
  return { at, env: environment, httpStatus: 200, ms: 5, appStatus: 'ok', commit: COMMIT, dbOk: true, error: null, ...overrides };
}

/** 記録を UTC の月ファイルへ書く（health-snapshot と同じ YYYY-MM.jsonl）。 */
function writeRecords(environment: 'staging' | 'production', records: unknown[]): void {
  const dir = availabilityDir(environment);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const byMonth = new Map<string, string[]>();
  for (const item of records) {
    const at = (item as { at: string }).at;
    const month = new Date(at).toISOString().slice(0, 7);
    const group = byMonth.get(month) ?? [];
    group.push(JSON.stringify(item));
    byMonth.set(month, group);
  }
  for (const [month, lines] of byMonth) {
    writeFileSync(join(dir, `${month}.jsonl`), `${lines.join('\n')}\n`, { mode: 0o600 });
  }
}

/** YYYY-MM を数値へ（noUncheckedIndexedAccess でも安全に）。 */
function monthParts(month: string): { year: number; monthNumber: number } {
  const [year, monthNumber] = month.split('-');
  return { year: Number(year), monthNumber: Number(monthNumber) };
}

/** JST の YYYY-MM の day 日目 12:00 JST を UTC ISO で返す（03:00Z。UTC 月ファイルと同じ月に入る）。 */
function jstNoonUtc(month: string, day: number): string {
  const { year, monthNumber } = monthParts(month);
  return new Date(Date.UTC(year, monthNumber - 1, day, 3, 0, 0)).toISOString();
}

/** 対象月の day 1..days を 1 日 1 サンプルで作る（failures 件だけ先頭から失敗にする）。 */
function dailyRecords(environment: 'staging' | 'production', month: string, days: number, failures = 0): unknown[] {
  const records: unknown[] = [];
  for (let day = 1; day <= days; day += 1) {
    const overrides = day <= failures ? { httpStatus: 500, appStatus: 'error', dbOk: false } : {};
    records.push(record(environment, jstNoonUtc(month, day), overrides));
  }
  return records;
}

/** 前月（JST の暦月）を YYYY-MM で返す（スクリプトと同じ計算）。 */
function previousJstMonth(nowMs = Date.now()): string {
  const date = new Date(nowMs + JST_OFFSET_MS);
  const year = date.getUTCFullYear();
  const monthIndex = date.getUTCMonth();
  const previousMonthIndex = monthIndex === 0 ? 11 : monthIndex - 1;
  const previousYear = monthIndex === 0 ? year - 1 : year;
  return `${previousYear}-${String(previousMonthIndex + 1).padStart(2, '0')}`;
}

function daysInMonth(month: string): number {
  const { year, monthNumber } = monthParts(month);
  return new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'mirai-sf-slo-monthly-'));
});

afterEach(() => {
  if (home !== '') rmSync(home, { recursive: true, force: true });
  home = '';
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('slo-monthly.mjs（月間 SLO 評価）', () => {
  it('UTC の月ファイルを JST の暦月で切る（境界の記録だけを数える）', async () => {
    home = mkdtempSync(join(root, 'home-'));
    const boundary = [
      record('staging', '2025-12-31T14:59:59.000Z'), // JST 2025-12-31 23:59:59 → 対象外
      record('staging', '2025-12-31T15:00:00.000Z'), // JST 2026-01-01 00:00:00 → 対象
      record('staging', '2026-01-31T14:59:59.000Z'), // JST 2026-01-31 23:59:59 → 対象
      record('staging', '2026-01-31T15:00:00.000Z'), // JST 2026-02-01 00:00:00 → 対象外
    ];
    writeRecords('staging', boundary);
    writeRecords('production', [record('production', '2026-01-15T03:00:00.000Z')]);

    const { code, json, out } = await run(['--month', '2026-01', '--json']);
    expect(code, out).toBe(0);
    expect(json.month).toBe('2026-01');
    expect(json.window.days).toBe(31);
    expect(json.environments.staging).toMatchObject({
      samples: 2,
      outsideWindow: 2,
      daysWithSamples: 2,
      firstAt: '2025-12-31T15:00:00.000Z',
      lastAt: '2026-01-31T14:59:59.000Z',
      files: { read: 2, missing: 0, unreadable: 0 },
    });
    expect(json.environments.production).toMatchObject({ samples: 1, outsideWindow: 0 });
    // 2 日分しかないので insufficient（データ不足を失敗にしない）
    expect(json.judgement).toBe('insufficient');
    expect(json.environments.staging.judgement).toBe('insufficient');
  });

  it('引数なしは前月（JST）を集計し、30 日分揃えば pass・exit 0', async () => {
    home = mkdtempSync(join(root, 'home-'));
    const month = previousJstMonth();
    const requiredDays = Math.min(30, daysInMonth(month));
    writeRecords('staging', dailyRecords('staging', month, requiredDays));
    writeRecords('production', dailyRecords('production', month, requiredDays));

    const { code, json, out } = await run(['--json']);
    expect(code, out).toBe(0);
    expect(json.month).toBe(month);
    expect(json.criteria.requiredDays).toBe(requiredDays);
    expect(json.judgement).toBe('pass');
    for (const environment of ['staging', 'production'] as const) {
      expect(json.environments[environment]).toMatchObject({
        samples: requiredDays,
        successes: requiredDays,
        successRatePercent: 100,
        daysWithSamples: requiredDays,
        judgement: 'pass',
      });
    }
  });

  it('30 日分に満たない月は insufficient・exit 0', async () => {
    home = mkdtempSync(join(root, 'home-'));
    writeRecords('staging', dailyRecords('staging', '2026-01', 10));
    writeRecords('production', dailyRecords('production', '2026-01', 10));

    const { code, json, out } = await run(['--month', '2026-01', '--json']);
    expect(code, out).toBe(0);
    expect(json.judgement).toBe('insufficient');
    expect(json.environments.staging).toMatchObject({ daysWithSamples: 10, samples: 10, requiredDays: 30 });
    expect(json.environments.staging.reason).toContain('対象日数 10 / 必要 30 日');

    const text = await run(['--month', '2026-01']);
    expect(text.code, text.out).toBe(0);
    expect(text.out).toContain('# SLO 月間評価（JST の暦月・読取り専用）');
    expect(text.out).toContain('対象月      : 2026-01');
    expect(text.out).toContain('判定        : insufficient（終了コード 0）');
    expect(text.out).toContain('対象日数    : 10 / 30 日');
  });

  it('成功率 99.5% 以上なら pass、未満なら fail・exit 1', async () => {
    home = mkdtempSync(join(root, 'home-'));
    writeRecords('staging', dailyRecords('staging', '2026-01', 30));
    writeRecords('production', dailyRecords('production', '2026-01', 30));
    const pass = await run(['--month', '2026-01', '--json']);
    expect(pass.code, pass.out).toBe(0);
    expect(pass.json.judgement).toBe('pass');
    expect(pass.json.environments.staging.successRatePercent).toBe(100);

    rmSync(home, { recursive: true, force: true });
    home = mkdtempSync(join(root, 'home-'));
    writeRecords('staging', dailyRecords('staging', '2026-01', 30, 2)); // 28/30 = 93.33%
    writeRecords('production', dailyRecords('production', '2026-01', 30));

    const fail = await run(['--month', '2026-01', '--json']);
    expect(fail.code, fail.out).toBe(1);
    expect(fail.json.judgement).toBe('fail');
    expect(fail.json.environments.staging).toMatchObject({ successes: 28, samples: 30, successRatePercent: 93.33 });
    expect(fail.json.environments.staging.reason).toContain('成功率 93.33% は目標 99.5% 未満');
    expect(fail.json.environments.production.judgement).toBe('pass');

    const text = await run(['--month', '2026-01']);
    expect(text.code, text.out).toBe(1);
    expect(text.out).toContain('判定        : fail（終了コード 1）');
  });

  it('--write は slo/monthly-YYYY-MM.json を 0600（ディレクトリ 0700）で保存する。指定なしでは書かない', async () => {
    home = mkdtempSync(join(root, 'home-'));
    writeRecords('staging', dailyRecords('staging', '2026-01', 30));
    writeRecords('production', dailyRecords('production', '2026-01', 30));
    const reportPath = join(home, '.local/state/mirai-sf/slo/monthly-2026-01.json');
    const without = await run(['--month', '2026-01', '--json']);
    expect(without.code, without.out).toBe(0);
    expect(existsSync(reportPath)).toBe(false);

    const written = await run(['--month', '2026-01', '--write', '--json']);
    expect(written.code, written.out).toBe(0);
    expect(written.json.write).toMatchObject({
      requested: true,
      ok: true,
      stateDir: '~/.local/state/mirai-sf/slo',
      file: 'monthly-2026-01.json',
    });
    expect(existsSync(reportPath)).toBe(true);
    expect(statSync(reportPath).mode & 0o777).toBe(0o600);
    expect(statSync(join(home, '.local/state/mirai-sf/slo')).mode & 0o777).toBe(0o700);
    const stored = JSON.parse(readFileSync(reportPath, 'utf8'));
    expect(stored).toMatchObject({ tool: 'slo-monthly', month: '2026-01', judgement: 'pass', targetSuccessRate: 0.995 });
  });

  it('不正な行・読めないファイルがあれば insufficient（fail にしない）', async () => {
    home = mkdtempSync(join(root, 'home-'));
    const records = dailyRecords('staging', '2026-01', 30);
    writeRecords('staging', records);
    // 同じ UTC 月ファイルへ解釈できない行を 1 行足す
    writeFileSync(
      join(availabilityDir('staging'), '2026-01.jsonl'),
      `${readFileSync(join(availabilityDir('staging'), '2026-01.jsonl'), 'utf8')}not json\n`,
      { mode: 0o600 },
    );
    writeRecords('production', dailyRecords('production', '2026-01', 30));

    const { code, json } = await run(['--month', '2026-01', '--json']);
    expect(code).toBe(0);
    expect(json.judgement).toBe('insufficient');
    expect(json.environments.staging).toMatchObject({ invalidLines: 1, judgement: 'insufficient' });
    expect(json.environments.staging.reason).toContain('検証できないデータ');
    expect(json.reasons.join('\n')).toContain('staging: 解釈できない行が 1 件あります');
  });

  it('引数不正は exit 2（値を出さない）・--help は exit 0', async () => {
    home = mkdtempSync(join(root, 'home-'));
    for (const args of [['--month', '2026-13'], ['--month', 'foo'], ['--month'], ['--bogus']]) {
      const { code, out } = await run(args);
      expect(code, `${args.join(' ')}\n${out}`).toBe(2);
      expect(out).not.toContain('2026-13');
      expect(out).not.toContain('foo');
    }
    const help = await run(['--help']);
    expect(help.code, help.out).toBe(0);
    expect(help.out).toContain('使い方: node scripts/ops/slo-monthly.mjs');
  });
});
