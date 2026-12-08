import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

// scripts/ops/health-snapshot.mjs の追記・集計テスト。
// HOME を一時ディレクトリへ向け、ローカルに立てた HTTP サーバ（127.0.0.1 の動的ポート）だけを叩く。
// 実機の Staging / 本番・systemd・DB には触らない。

const SCRIPT = resolve('scripts/ops/health-snapshot.mjs');
const COMMIT_A = 'a'.repeat(40);
const COMMIT_B = 'b'.repeat(40);
const DAY = 24 * 60 * 60 * 1000;

type Mode = 'ok' | 'error503' | 'invalid' | 'weird';
let server: Server;
let port = 0;
let mode: Mode = 'ok';
let root = '';
let home = '';
let base = '';

type RunResult = { code: number; out: string; json: any };

function run(args: string[]): Promise<RunResult> {
  return new Promise((resolvePromise) => {
    execFile(
      process.execPath,
      [SCRIPT, ...args],
      { env: { HOME: home, PATH: process.env.PATH }, timeout: 30_000 },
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

function availabilityDir(environment: 'staging' | 'production') {
  const state = environment === 'staging' ? 'mirai-sf' : 'mirai-sf-prod';
  return join(home, '.local/state', state, 'availability');
}

function currentMonth() {
  return new Date().toISOString().slice(0, 7);
}

function readLines(file: string) {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line !== '');
}

function recordAt(at: string, overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    at,
    env: 'staging',
    httpStatus: 200,
    ms: 5,
    appStatus: 'ok',
    commit: COMMIT_A,
    dbOk: true,
    error: null,
    ...overrides,
  });
}

function writeRecords(environment: 'staging' | 'production', lines: string[]) {
  const dir = availabilityDir(environment);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // 記録の at（UTC）の月ごとにファイルを書く（30 日分は月をまたぐため）。
  // 実在する ISO 8601（toISOString と往復一致）だけを月分けに使い、不正な行は当月へ置く
  // （当月へ置けば集計で不正行として数えられる）。
  const monthOf = (line: string): string | null => {
    try {
      const parsed = JSON.parse(line);
      if (parsed === null || typeof parsed !== 'object' || typeof parsed.at !== 'string') return null;
      const ms = Date.parse(parsed.at);
      if (Number.isNaN(ms)) return null;
      if (new Date(ms).toISOString() !== parsed.at) return null;
      return parsed.at.slice(0, 7);
    } catch {
      return null;
    }
  };
  const byMonth = new Map<string, string[]>();
  for (const line of lines) {
    const month = monthOf(line) ?? currentMonth();
    const group = byMonth.get(month) ?? [];
    group.push(line);
    byMonth.set(month, group);
  }
  for (const [month, group] of byMonth) {
    writeFileSync(join(dir, `${month}.jsonl`), `${group.join('\n')}\n`, { mode: 0o600 });
  }
}

/** 一時的に listen して閉じたポート（接続拒否の再現用）。 */
async function closedPort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, '127.0.0.1', () => done()));
  const closed = (probe.address() as AddressInfo).port;
  await new Promise<void>((done) => probe.close(() => done()));
  return closed;
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'mirai-sf-health-snapshot-'));
  server = createServer((request, response) => {
    void request;
    if (mode === 'ok') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ status: 'ok', environment: 'staging', db: { ok: true }, commit: COMMIT_A }));
      return;
    }
    if (mode === 'error503') {
      response.writeHead(503, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ status: 'error', db: { ok: false }, commit: COMMIT_A }));
      return;
    }
    if (mode === 'invalid') {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end('not json');
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ status: 'ok\nINJECTED', commit: 'ZZZ', db: { ok: 'yes' } }));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
  port = (server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  await new Promise<void>((done) => server.close(() => done()));
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  mode = 'ok';
  home = mkdtempSync(join(root, 'home-'));
});

describe('health-snapshot.mjs', () => {
  it('成功を 2 環境ぶん追記する（0600 / 0700・検証済みの項目だけ）', async () => {
    const { code, json, out } = await run(['--json', '--url', `staging=${base}/healthz`, '--url', `production=${base}/healthz`]);
    expect(code, out).toBe(0);
    expect(json).toMatchObject({ version: 1, tool: 'health-snapshot', mode: 'once', dryRun: false, writeFailures: 0 });
    expect(json.records).toHaveLength(2);
    const month = currentMonth();
    for (const environment of ['staging', 'production'] as const) {
      const entry = json.records.find((item: { env: string }) => item.env === environment);
      expect(entry).toMatchObject({ success: true, written: true, error: null });
      expect(entry.record).toMatchObject({
        env: environment,
        httpStatus: 200,
        appStatus: 'ok',
        commit: COMMIT_A,
        dbOk: true,
        error: null,
      });
      expect(entry.file).toBe(
        `~/.local/state/${environment === 'staging' ? 'mirai-sf' : 'mirai-sf-prod'}/availability/${month}.jsonl`,
      );

      const dir = availabilityDir(environment);
      const file = join(dir, `${month}.jsonl`);
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      const lines = readLines(file);
      expect(lines).toHaveLength(1);
      const stored = JSON.parse(lines[0] ?? '');
      expect(Object.keys(stored)).toEqual(['at', 'env', 'httpStatus', 'ms', 'appStatus', 'commit', 'dbOk', 'error']);
      expect(stored).toMatchObject({ env: environment, httpStatus: 200, appStatus: 'ok', dbOk: true, error: null });
      expect(Number.isInteger(stored.ms)).toBe(true);
    }
  });

  it('失敗（HTTP 5xx・JSON でない・接続拒否）も 1 行として記録し、終了コードは 0', async () => {
    mode = 'error503';
    const first = await run(['--json', '--url', `staging=${base}/healthz`]);
    expect(first.code, first.out).toBe(0);
    expect(first.json.records[0]).toMatchObject({ success: false, written: true });
    expect(first.json.records[0].record).toMatchObject({ httpStatus: 503, appStatus: 'error', dbOk: false, error: null });

    mode = 'invalid';
    const second = await run(['--json', '--url', `staging=${base}/healthz`]);
    expect(second.json.records[0].record).toMatchObject({ httpStatus: 200, appStatus: null, dbOk: null, error: 'invalid-json' });

    const refused = await closedPort();
    const third = await run(['--json', '--url', `staging=http://127.0.0.1:${refused}/healthz`]);
    expect(third.code, third.out).toBe(0);
    expect(third.json.records[0]).toMatchObject({ success: false, written: true });
    expect(third.json.records[0].record).toMatchObject({ httpStatus: null, error: 'ECONNREFUSED' });

    const lines = readLines(join(availabilityDir('staging'), `${currentMonth()}.jsonl`));
    expect(lines).toHaveLength(3);
    expect(JSON.parse(lines[2] ?? '')).toMatchObject({ httpStatus: null, error: 'ECONNREFUSED' });
  });

  it('値を検証してから書く（本文の改行・不正な commit を記録へ入れない）', async () => {
    mode = 'weird';
    const { json } = await run(['--json', '--url', `staging=${base}/healthz`]);
    expect(json).toMatchObject({ writeFailures: 0 });
    expect(json.records[0].record).toMatchObject({ httpStatus: 200, appStatus: null, commit: null, dbOk: null, error: null });
    const lines = readLines(join(availabilityDir('staging'), `${currentMonth()}.jsonl`));
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('INJECTED');
  });

  it('--dry-run は取得するが追記しない', async () => {
    const { code, json } = await run(['--json', '--dry-run', '--url', `staging=${base}/healthz`]);
    expect(code).toBe(0);
    expect(json).toMatchObject({ dryRun: true, writeFailures: 0 });
    expect(json.records[0]).toMatchObject({ written: false, file: '（--dry-run のため書き込みません）' });
    expect(existsSync(availabilityDir('staging'))).toBe(false);
  });

  it('--report は環境別にサンプル数・成功率・連続失敗の最大・最終成功・commit の種類数を出す（判定しない）', async () => {
    const now = Date.now();
    const at = (agoMs: number) => new Date(now - agoMs).toISOString();
    const lines = [
      recordAt(at(5 * 60 * 60 * 1000)),
      recordAt(at(4 * 60 * 60 * 1000), { httpStatus: 500, appStatus: 'error', dbOk: false }),
      recordAt(at(3 * 60 * 60 * 1000), { httpStatus: null, appStatus: null, dbOk: null, commit: null, error: 'ECONNREFUSED' }),
      recordAt(at(2 * 60 * 60 * 1000), { commit: COMMIT_B }),
      recordAt(at(60 * 60 * 1000), { commit: COMMIT_B }),
    ];
    writeRecords('staging', lines);
    writeRecords(
      'production',
      lines.map((line) => line.replace('"env":"staging"', '"env":"production"')),
    );
    const { code, json, out } = await run(['--report', '--days', '30', '--json']);
    expect(code, out).toBe(0);
    expect(json).toMatchObject({
      version: 1,
      tool: 'health-snapshot',
      mode: 'report',
      window: { days: 30 },
      targetSuccessRate: 0.995,
      judgement: 'not-made',
      dataStatus: 'ok',
    });
    expect(json).not.toHaveProperty('verdict');
    for (const environment of ['staging', 'production'] as const) {
      expect(json.environments[environment]).toMatchObject({
        samples: 5,
        successes: 3,
        successRatePercent: 60,
        differencePoints: -39.5,
        maxConsecutiveFailures: 2,
        distinctCommits: 2,
        judgement: 'not-made',
        invalidLines: 0,
        files: { read: 1, missing: 1, unreadable: 0 },
      });
      expect(json.environments[environment].lastSuccessAt).toBe(new Date(now - 60 * 60 * 1000).toISOString());
      expect(json.environments[environment].commits).toEqual([
        { commit: COMMIT_A, count: 2 },
        { commit: COMMIT_B, count: 2 },
      ]);
    }

    const textMode = await run(['--report', '--days', '30']);
    expect(textMode.code, textMode.out).toBe(0);
    expect(textMode.out).toContain('成功の定義  : HTTP 200 かつ appStatus=ok かつ db.ok≠false');
    expect(textMode.out).toContain('サンプル    : 5 件');
    expect(textMode.out).toContain('成功        : 3 件（60%）');
    expect(textMode.out).toContain('目標との差  : -39.5 ポイント');
    expect(textMode.out).toContain('合否は判定しない');
    expect(textMode.out).toContain('連続失敗の最大: 2 回');
    expect(textMode.out).toContain('commit      : 2 種類');
  });

  it('--report は不正な行を数え、サンプルから除外して終了コード 1', async () => {
    const now = new Date().toISOString();
    writeRecords('staging', [recordAt(now), '{"at":"2026-02-31T00:00:00Z","env":"staging"}', 'not json']);
    writeRecords('production', [recordAt(now)]);
    const { code, json, out } = await run(['--report', '--days', '30', '--json']);
    expect(code, out).toBe(1);
    expect(json.environments.staging).toMatchObject({ samples: 1, invalidLines: 2 });
    expect(json.reasons.join('\n')).toContain('staging: 解釈できない行が 2 件あります');
    expect(json.dataStatus).toBe('incomplete');
  });

  it('--report はサンプルが無いときに 0 件として終了コード 1（データ不足を隠さない）', async () => {
    const { code, json, out } = await run(['--report', '--days', '30', '--json']);
    expect(code, out).toBe(1);
    expect(json.dataStatus).toBe('incomplete');
    expect(json.environments.staging.samples).toBe(0);
    expect(json.environments.staging.successRate).toBeNull();
    expect(json.reasons.join('\n')).toContain('staging: 期間内のサンプルがありません');
    expect(json.reasons.join('\n')).toContain('production: 期間内のサンプルがありません');

    const text = await run(['--report', '--days', '30']);
    expect(text.out).toContain('サンプル    : 0 件（記録がありません）');
  });

  it('availability がシンボリックリンクなら書かずに終了コード 1（リンク先へ書かない）', async () => {
    const outside = join(home, 'outside-availability');
    mkdirSync(outside, { recursive: true, mode: 0o700 });
    mkdirSync(join(home, '.local/state/mirai-sf'), { recursive: true, mode: 0o700 });
    symlinkSync(outside, join(home, '.local/state/mirai-sf', 'availability'));
    const { code, json, out } = await run(['--json', '--url', `staging=${base}/healthz`]);
    expect(code, out).toBe(1);
    expect(json).toMatchObject({ writeFailures: 1 });
    expect(json.records[0].written).toBe(false);
    expect(json.records[0].error).toContain('記録に失敗しました');
    expect(existsSync(join(outside, `${currentMonth()}.jsonl`))).toBe(false);
  });

  it('引数不正は終了コード 2（指定値は出さない）', async () => {
    const cases: string[][] = [
      ['--days', '0'],
      ['--days', 'abc'],
      ['--report', '--dry-run'],
      ['--report', '--url', `staging=${base}/healthz`],
      ['--url', 'ftp://127.0.0.1/healthz'],
      ['--url', 'http://user:pass@127.0.0.1/healthz'],
      ['--url', 'staging=http://127.0.0.1/healthz?token=should-not-appear'],
      ['--url', 'staging=http://127.0.0.1/a', '--url', 'staging=http://127.0.0.1/b'],
      ['--unknown-option'],
    ];
    for (const args of cases) {
      const { code, out } = await run(args);
      expect(code, `${args.join(' ')}\n${out}`).toBe(2);
      expect(out).not.toContain('abc');
      expect(out).not.toContain('user:pass');
      expect(out).not.toContain('should-not-appear');
      expect(out).not.toContain('unknown-option');
    }
  });
});

// --- B6-5: --report --judge（30日カバレッジの判定） ---

/** 直近 days 日ぶんの 1 日 1 サンプル（UTC 日付が 30 日以上あるデータを作る）。failures 件だけ失敗にする。 */
function dailyRecords(days: number, env: 'staging' | 'production', failures = 0): string[] {
  const now = Date.now();
  return Array.from({ length: days }, (_, index) => {
    const at = new Date(now - index * DAY).toISOString();
    if (index > 0 && index <= failures) {
      return recordAt(at, { env, httpStatus: 500, appStatus: 'error', dbOk: false });
    }
    return recordAt(at, { env });
  });
}

describe('health-snapshot.mjs --report --judge（B6-5）', () => {
  it('--judge なしは従来どおり判定しない（judgement=not-made・judge キーなし）', async () => {
    writeRecords('staging', dailyRecords(31, 'staging'));
    writeRecords('production', dailyRecords(31, 'production'));
    const { code, json, out } = await run(['--report', '--days', '31', '--json']);
    expect(code, out).toBe(0);
    expect(json.judgement).toBe('not-made');
    expect(json).not.toHaveProperty('judge');
    for (const environment of ['staging', 'production'] as const) {
      expect(json.environments[environment].judgement).toBe('not-made');
      expect(json.environments[environment]).not.toHaveProperty('judgeReason');
      expect(json.environments[environment]).not.toHaveProperty('coverage');
    }
    const text = await run(['--report', '--days', '31']);
    expect(text.out).toContain('合否は判定しない');
    expect(text.out).not.toContain('判定モード');
  });

  it('30日未満は insufficient・exit 0（データ不足を失敗にしない）', async () => {
    writeRecords('staging', dailyRecords(11, 'staging'));
    writeRecords('production', dailyRecords(5, 'production'));
    const { code, json, out } = await run(['--report', '--days', '30', '--judge', '--json']);
    expect(code, out).toBe(0);
    expect(json.judgement).toBe('insufficient');
    expect(json.judge).toMatchObject({
      requested: true,
      judgement: 'insufficient',
      exitCode: 0,
      criteria: { minDays: 30, minDistinctDates: 30, minSpanDays: 29, minSamples: 30, targetSuccessRate: 0.995 },
    });
    expect(json.judge.environments.staging.judgement).toBe('insufficient');
    expect(json.environments.staging.judgement).toBe('insufficient');
    expect(json.environments.staging.judgeReason).toContain('30日分のデータがありません');
    // サンプルはある（データ状態は ok）。30 日分に満たないだけなので --judge は失敗にしない
    expect(json.dataStatus).toBe('ok');
    const text = await run(['--report', '--days', '30', '--judge']);
    expect(text.code, text.out).toBe(0);
    expect(text.out).toContain('判定モード  : --judge');
    expect(text.out).toContain('判定        : insufficient（終了コード 0）');
  });

  it('30日分（30日付）が揃い成功率 99.5% 以上なら pass・exit 0', async () => {
    writeRecords('staging', dailyRecords(30, 'staging'));
    writeRecords('production', dailyRecords(30, 'production'));
    const { code, json, out } = await run(['--report', '--days', '30', '--judge', '--json']);
    expect(code, out).toBe(0);
    expect(json.judgement).toBe('pass');
    expect(json.judge.judgement).toBe('pass');
    expect(json.judge.exitCode).toBe(0);
    expect(json.judge.environments.staging).toMatchObject({ judgement: 'pass', samples: 30, distinctDates: 30 });
    expect(json.judge.environments.staging.spanDays).toBeGreaterThanOrEqual(29);
    expect(json.environments.staging.judgement).toBe('pass');
    const text = await run(['--report', '--days', '30', '--judge']);
    expect(text.out).toContain('判定        : pass（終了コード 0）');
    expect(text.out).toContain('成功率 100% は目標 99.5% 以上');
  });

  it('成功率が目標未満なら fail・exit 1（--judge 指定時だけ）', async () => {
    // staging は 30 日中 2 回失敗（28/30 = 93.33% < 99.5）。production は 100%。
    writeRecords('staging', dailyRecords(30, 'staging', 2));
    writeRecords('production', dailyRecords(30, 'production'));
    const { code, json, out } = await run(['--report', '--days', '30', '--judge', '--json']);
    expect(code, out).toBe(1);
    expect(json.judgement).toBe('fail');
    expect(json.judge.judgement).toBe('fail');
    expect(json.judge.exitCode).toBe(1);
    expect(json.judge.environments.staging.judgement).toBe('fail');
    expect(json.judge.environments.production.judgement).toBe('pass');
    expect(json.reasons).toEqual([]); // fail は --judge の判定であり、既存の reasons ではない
    const text = await run(['--report', '--days', '30', '--judge']);
    expect(text.code, text.out).toBe(1);
    expect(text.out).toContain('判定        : fail（終了コード 1）');
    expect(text.out).toContain('成功率 93.33% は目標 99.5% 未満');
  });

  it('30日分あっても不正な行があれば insufficient（判定しない・exit 0）', async () => {
    writeRecords('staging', [...dailyRecords(30, 'staging'), 'not json']);
    writeRecords('production', dailyRecords(30, 'production'));
    const { code, json } = await run(['--report', '--days', '30', '--judge', '--json']);
    expect(code).toBe(0);
    expect(json.judgement).toBe('insufficient');
    expect(json.judge.environments.staging.judgement).toBe('insufficient');
    expect(json.environments.staging.judgeReason).toContain('検証できないデータ');
    expect(json.dataStatus).toBe('incomplete');
  });

  it('--judge は --report と一緒にだけ使える（単独は exit 2）', async () => {
    const { code, out } = await run(['--judge']);
    expect(code, out).toBe(2);
    expect(out).toContain('--judge は --report と一緒に使います');
  });
});
