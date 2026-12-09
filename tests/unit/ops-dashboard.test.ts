import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  HEALTHZ_URLS,
  MAJOR_UNITS,
  SLO_REQUIRED_DAYS,
  buildDashboard,
  dashboardDirectory,
  defaultFetchHealthz,
  formatBytes,
  formatDashboard,
  maintainDashboard,
  parseArgs,
  parseJournalDiskUsage,
  pruneDashboardReports,
  writeDashboardReport,
  type CommandRunner,
  type HealthzFetcher,
  type HealthzResult,
} from '../../scripts/ops/ops-dashboard.mjs';

// scripts/ops/ops-dashboard.mjs（B8-2 運用ダッシュボード）のテスト。
// コマンド実行（systemctl・alerts-report・health-snapshot）と /healthz の取得は注入し、
// 実機の systemd・サービス・ネットワークには触らない。HOME も一時ディレクトリへ差し替える。

const SCRIPT = resolve('scripts/ops/ops-dashboard.mjs');
const NOW = Date.parse('2026-12-09T01:00:00.000Z'); // 水曜 10:00 JST
const SHA_STAGING = 'a'.repeat(40);
const SHA_PROD = 'b'.repeat(40);
const MINUTE = 60 * 1000;

let root = '';
let home = '';

type RunCall = { file: string; args: string[] };

function healthyHealthz(environment: 'staging' | 'production', commit: string, usersActive: number): HealthzResult {
  return {
    reachable: true,
    httpStatus: 200,
    status: 'ok',
    environment,
    commit,
    dbOk: true,
    authStatus: 'ready',
    usersActive,
    error: null,
  };
}

const unreachableHealthz: HealthzResult = {
  reachable: false,
  httpStatus: 0,
  status: null,
  environment: null,
  commit: null,
  dbOk: null,
  authStatus: null,
  usersActive: null,
  error: '接続できません',
};

/** alerts-report --json の出力（可用性24h・バックアップ・失敗 unit。定義を共有する）。 */
function alertsFixture(overrides: Record<string, unknown> = {}) {
  return {
    systemd: { available: true, units: [], invalidLines: 0, error: null },
    availability24h: {
      window: { hours: 24 },
      successDefinition: 'HTTP 200 かつ appStatus=ok かつ dbOk≠false',
      staging: { samples: 288, successes: 288, successRate: 1, maxConsecutiveFailures: 0, invalidLines: 0 },
      production: { samples: 288, successes: 286, successRate: 286 / 288, maxConsecutiveFailures: 2, invalidLines: 0 },
    },
    backups: {
      staging: { exists: true, latestAt: '2026-12-08T23:10:47.000Z', ageMinutes: 109, unreadable: null },
      production: { exists: false, latestAt: null, ageMinutes: null, unreadable: null },
    },
    ...overrides,
  };
}

/** health-snapshot --report --days 30 --judge --json の出力（SLO 30 日進捗）。 */
function snapshotFixture(overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    judge: {
      criteria: { minDays: 30, minDistinctDates: 30, minSpanDays: 29, minSamples: 30, targetSuccessRate: 0.995 },
      judgement: 'insufficient',
      environments: {
        staging: {
          judgement: 'insufficient',
          reason: '30日分のデータがありません',
          distinctDates: 3,
          spanDays: 2.1,
          samples: 288,
        },
        production: {
          judgement: 'insufficient',
          reason: '30日分のデータがありません',
          distinctDates: 3,
          spanDays: 2.1,
          samples: 288,
        },
      },
    },
    environments: {
      staging: { samples: 288, successRatePercent: 100 },
      production: { samples: 288, successRatePercent: 99.31 },
    },
    ...overrides,
  };
}

/** systemctl --user list-timers --all --output=json の出力（usec タイムスタンプ）。 */
function timersFixture() {
  const usec = (iso: string) => Date.parse(iso) * 1000;
  return [
    {
      next: usec('2026-12-09T01:40:00.000Z'),
      last: usec('2026-12-09T00:35:00.000Z'),
      unit: 'mirai-sf-healthcheck.timer',
      activates: 'mirai-sf-healthcheck.service',
    },
    {
      next: usec('2026-12-09T18:40:00.000Z'),
      last: 0,
      unit: 'mirai-sf-audit-archive.timer',
      activates: 'mirai-sf-audit-archive.service',
    },
    {
      next: usec('2026-12-09T18:50:00.000Z'),
      last: 0,
      unit: 'mirai-sf-prod-audit-archive.timer',
      activates: 'mirai-sf-prod-audit-archive.service',
    },
    {
      next: usec('2026-12-12T18:30:00.000Z'),
      last: usec('2026-12-05T18:30:00.000Z'),
      unit: 'mirai-sf-restore-drill.timer',
      activates: 'mirai-sf-restore-drill.service',
    },
    {
      next: usec('2026-12-12T20:30:00.000Z'),
      last: 0,
      unit: 'mirai-sf-prod-rto-drill.timer',
      activates: 'mirai-sf-prod-rto-drill.service',
    },
    // mirai-sf 以外は出さない
    { next: usec('2026-12-09T02:00:00.000Z'), last: 0, unit: 'other.timer', activates: 'other.service' },
  ];
}

const majorUnitsShow = [
  'Id=mirai-sf-healthcheck.service',
  'Result=success',
  'ExecMainStatus=0',
  'ExecMainExitTimestamp=Wed 2026-12-09 10:35:00 JST',
  '',
  'Id=mirai-sf-prod-healthcheck.service',
  'Result=success',
  'ExecMainStatus=0',
  'ExecMainExitTimestamp=Wed 2026-12-09 10:35:00 JST',
  '',
  'Id=mirai-sf-autofollow.service',
  'Result=success',
  'ExecMainStatus=0',
  'ExecMainExitTimestamp=Wed 2026-12-09 10:30:21 JST',
].join('\n');

type StubOptions = {
  alerts?: unknown | null;
  snapshot?: unknown | null;
  timers?: unknown;
  majorUnits?: string;
  journald?: { system?: string; user?: string };
  failAlerts?: boolean;
  failTimers?: boolean;
};

function makeStubs(options: StubOptions = {}) {
  const calls: RunCall[] = [];
  const alerts = options.alerts === undefined ? alertsFixture() : options.alerts;
  const snapshot = options.snapshot === undefined ? snapshotFixture() : options.snapshot;
  const timers = options.timers === undefined ? timersFixture() : options.timers;
  const show = options.majorUnits ?? majorUnitsShow;
  const runCommand: CommandRunner = async (file, args) => {
    calls.push({ file, args });
    if (args.some((arg) => arg.endsWith('alerts-report.mjs'))) {
      if (options.failAlerts === true) return { ok: false, stdout: '' };
      return { ok: false, stdout: alerts === null ? 'not json' : JSON.stringify(alerts) };
    }
    if (args.some((arg) => arg.endsWith('health-snapshot.mjs'))) {
      return { ok: false, stdout: snapshot === null ? '' : JSON.stringify(snapshot) };
    }
    if (args.includes('list-timers')) {
      if (options.failTimers === true) return { ok: false, stdout: '' };
      return { ok: true, stdout: JSON.stringify(timers) };
    }
    if (args.includes('show')) return { ok: true, stdout: show };
    if (file === 'journalctl' && args.includes('--disk-usage')) {
      if (args.includes('--user')) {
        return { ok: true, stdout: options.journald?.user ?? 'Archived and active journals take up 2.2G in the file system.\n' };
      }
      return {
        ok: true,
        stdout: options.journald?.system ?? 'Archived and active journals take up 453.5M in the file system.\n',
      };
    }
    return { ok: false, stdout: '' };
  };
  const fetchHealthz: HealthzFetcher = async (url) => {
    if (url === HEALTHZ_URLS.staging) return healthyHealthz('staging', SHA_STAGING, 2);
    return healthyHealthz('production', SHA_PROD, 5);
  };
  return { runCommand, fetchHealthz, calls };
}

function writeHealthcheck(stateDirName: string, value: unknown): void {
  const dir = join(home, '.local/state', stateDirName);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, 'healthcheck.json'), JSON.stringify(value), { mode: 0o600 });
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'mirai-sf-ops-dashboard-'));
});

afterEach(() => {
  if (home !== '') rmSync(home, { recursive: true, force: true });
  home = '';
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function setupHome(): void {
  home = mkdtempSync(join(root, 'home-'));
  writeHealthcheck('mirai-sf', {
    ok: true,
    consecutiveFailures: 0,
    healthCommit: SHA_STAGING,
    checkedAt: new Date(NOW - 3 * MINUTE).toISOString(),
  });
  writeHealthcheck('mirai-sf-prod', {
    ok: true,
    consecutiveFailures: 1,
    healthCommit: SHA_PROD,
    checkedAt: new Date(NOW - 2.5 * MINUTE).toISOString(),
  });
}

describe('ops-dashboard.mjs（運用ダッシュボード）', () => {
  it('正常系: healthz・healthcheck・可用性24h・SLO進捗・バックアップ・timer・主要 unit・次回予定をまとめる', async () => {
    setupHome();
    const { runCommand, fetchHealthz, calls } = makeStubs();
    const report = await buildDashboard({ now: NOW, homeDir: home, runCommand, fetchHealthz });

    expect(report.tool).toBe('ops-dashboard');
    expect(report.generatedAt).toBe(new Date(NOW).toISOString());
    expect(report.healthz.staging).toMatchObject({
      reachable: true,
      status: 'ok',
      commit: SHA_STAGING,
      dbOk: true,
      authStatus: 'ready',
      usersActive: 2,
    });
    expect(report.healthz.production).toMatchObject({ commit: SHA_PROD, usersActive: 5 });
    expect(report.healthcheck.staging).toMatchObject({
      exists: true,
      ok: true,
      consecutiveFailures: 0,
      healthCommit: SHA_STAGING,
      ageMinutes: 3,
    });
    expect(report.healthcheck.production).toMatchObject({ consecutiveFailures: 1, ageMinutes: 2.5 });
    expect(report.availability24h.staging).toEqual({
      samples: 288,
      successes: 288,
      successRatePercent: 100,
      maxConsecutiveFailures: 0,
      invalidLines: 0,
    });
    expect(report.availability24h.production?.successRatePercent).toBe(99.31);
    expect(report.sloProgress).toMatchObject({
      available: true,
      requiredDays: SLO_REQUIRED_DAYS,
      staging: { daysWithSamples: 3, requiredDays: 30, remainingDays: 27, judgement: 'insufficient' },
    });
    expect(report.backups.staging).toMatchObject({ exists: true, latestAt: '2026-12-08T23:10:47.000Z', ageMinutes: 109 });
    expect(report.backups.production).toMatchObject({ exists: false, latestAt: null, ageMinutes: null });
    expect(report.journald).toEqual({
      available: true,
      scope: 'system',
      bytes: 453.5 * 1024 * 1024,
      human: '453.5 MiB',
      error: null,
    });
    expect(report.appLogs).toEqual({
      staging: { bytes: 0, human: '0 B', files: 0, error: null },
      production: { bytes: 0, human: '0 B', files: 0, error: null },
      totalBytes: 0,
      totalHuman: '0 B',
    });
    expect(report.timers).toMatchObject({ available: true, count: 5, error: null });
    expect(report.timers.items.map((item) => item.unit)).toEqual([
      'mirai-sf-audit-archive.timer',
      'mirai-sf-healthcheck.timer',
      'mirai-sf-prod-audit-archive.timer',
      'mirai-sf-prod-rto-drill.timer',
      'mirai-sf-restore-drill.timer',
    ]);
    expect(report.timers.items.find((item) => item.unit === 'mirai-sf-audit-archive.timer')?.nextAt).toBe(
      '2026-12-09T18:40:00.000Z',
    );
    expect(report.failedUnits).toEqual({ available: true, count: 0, units: [] });
    expect(report.majorUnits.items).toHaveLength(MAJOR_UNITS.length);
    expect(report.majorUnits.items.find((item) => item.unit === 'mirai-sf-healthcheck.service')).toMatchObject({
      result: 'success',
      execMainStatus: '0',
      lastRun: 'Wed 2026-12-09 10:35:00 JST',
    });
    expect(report.upcoming.auditArchive.map((entry) => entry.unit)).toEqual([
      'mirai-sf-audit-archive.timer',
      'mirai-sf-prod-audit-archive.timer',
    ]);
    expect(report.upcoming.restoreDrill.map((entry) => entry.unit)).toEqual([
      'mirai-sf-prod-rto-drill.timer',
      'mirai-sf-restore-drill.timer',
    ]);
    // security-audit は workflow の cron（0 21 * * 0）から次回 UTC を計算する
    expect(report.upcoming.securityAudit.nextAt).toBe('2026-12-13T21:00:00.000Z');
    expect(report.warnings).toEqual([]);

    // コマンド実行は注入した runner だけ（systemctl は実行されない）
    expect(calls.some((call) => call.file === 'systemctl' && call.args.includes('list-timers'))).toBe(true);
    expect(calls.some((call) => call.args.some((arg) => arg.endsWith('alerts-report.mjs')))).toBe(true);
    expect(calls.some((call) => call.args.some((arg) => arg.endsWith('health-snapshot.mjs')))).toBe(true);

    const text = formatDashboard(report);
    expect(text).toContain('# Mirai SF 運用ダッシュボード（読取り専用）');
    expect(text).toContain('status=ok');
    expect(text).toContain(`commit=${SHA_STAGING.slice(0, 8)}`);
    expect(text).toContain('healthCommit=');
    expect(text).toContain('## ログ使用量');
    expect(text).toContain('journald    : 453.5 MiB（システム journal）');
    expect(text).toContain('アプリログ  : staging 0 B（0 件）/ 本番 0 B（0 件）合計 0 B');
    expect(text).toContain('サンプル 288 / 成功 288（100%）');
    expect(text).toContain('3/30 日・残り 27 日');
    expect(text).toContain('最新 2026-12-08T23:10:47.000Z（109 分前）');
    expect(text).toContain('mirai-sf 系 timer: 5 件');
    expect(text).toContain('失敗 unit: 0 件');
    expect(text).toContain('次回の予定');
    expect(text).toContain('security-audit');
  });

  it('healthz 不達でも表示を続け、参考に理由を出す（URL は出さない）', async () => {
    setupHome();
    const { runCommand } = makeStubs();
    const fetchHealthz: HealthzFetcher = async (url) =>
      url === HEALTHZ_URLS.staging ? unreachableHealthz : healthyHealthz('production', SHA_PROD, 5);
    const report = await buildDashboard({ now: NOW, homeDir: home, runCommand, fetchHealthz });
    expect(report.healthz.staging).toMatchObject({ reachable: false, commit: null, error: '接続できません' });
    expect(report.warnings.join('\n')).toContain('staging: /healthz を取得できません');
    expect(report.healthz.production.reachable).toBe(true);
    const text = formatDashboard(report);
    expect(text).toContain('取得できません（接続できません）');
    expect(text).not.toMatch(/https?:\/\//);
  });

  it('バックアップが無い環境は「記録なし」と表示する', async () => {
    setupHome();
    const alerts = alertsFixture();
    (alerts as any).backups.staging = {
      exists: false,
      latestAt: null,
      ageMinutes: null,
      unreadable: null,
    };
    const { runCommand, fetchHealthz } = makeStubs({ alerts });
    const report = await buildDashboard({ now: NOW, homeDir: home, runCommand, fetchHealthz });
    expect(report.backups.staging).toMatchObject({ exists: false, latestAt: null, ageMinutes: null });
    expect(formatDashboard(report)).toContain('記録なし');
  });

  it('timer が 0 件でも表示でき、次回予定は「取得できません」になる', async () => {
    setupHome();
    const { runCommand, fetchHealthz } = makeStubs({ timers: [] });
    const report = await buildDashboard({ now: NOW, homeDir: home, runCommand, fetchHealthz });
    expect(report.timers).toMatchObject({ available: true, count: 0, items: [] });
    expect(report.upcoming.auditArchive).toEqual([]);
    expect(report.upcoming.restoreDrill).toEqual([]);
    const text = formatDashboard(report);
    expect(text).toContain('mirai-sf 系 timer: 0 件');
    expect(text).toContain('次回時刻を取得できません');
    // security-audit は timer ではないので cron から計算できる
    expect(report.upcoming.securityAudit.nextAt).toBe('2026-12-13T21:00:00.000Z');
  });

  it('--json のキーを固定する（runbook のスキーマ）', async () => {
    setupHome();
    const { runCommand, fetchHealthz } = makeStubs();
    const report = await buildDashboard({ now: NOW, homeDir: home, runCommand, fetchHealthz });
    expect(Object.keys(report)).toEqual([
      'version',
      'tool',
      'generatedAt',
      'healthz',
      'healthcheck',
      'availability24h',
      'sloProgress',
      'backups',
      'timers',
      'failedUnits',
      'majorUnits',
      'upcoming',
      'journald',
      'appLogs',
      'warnings',
    ]);
    expect(Object.keys(report.journald)).toEqual(['available', 'scope', 'bytes', 'human', 'error']);
    expect(Object.keys(report.appLogs)).toEqual(['staging', 'production', 'totalBytes', 'totalHuman']);
    expect(Object.keys(report.appLogs.staging)).toEqual(['bytes', 'human', 'files', 'error']);
    expect(Object.keys(report.availability24h)).toEqual(['available', 'staging', 'production']);
    expect(Object.keys(report.timers)).toEqual(['available', 'count', 'items', 'error']);
    expect(Object.keys(report.upcoming)).toEqual(['auditArchive', 'restoreDrill', 'securityAudit']);
    expect(Object.keys(report.healthz.staging)).toEqual([
      'reachable',
      'httpStatus',
      'status',
      'environment',
      'commit',
      'dbOk',
      'authStatus',
      'usersActive',
      'error',
    ]);
    const serialized = JSON.stringify(report);
    const text = formatDashboard(report);
    for (const output of [serialized, text]) {
      expect(output).not.toMatch(/https?:\/\//);
      expect(output).not.toContain('@');
      expect(output).not.toContain('token=');
      expect(output).not.toContain('password');
      expect(output).not.toContain('postgres');
    }
  });

  it('alerts-report が実行できないときは警告を出し、他の表示は続ける', async () => {
    setupHome();
    const { runCommand, fetchHealthz } = makeStubs({ failAlerts: true });
    const report = await buildDashboard({ now: NOW, homeDir: home, runCommand, fetchHealthz });
    expect(report.availability24h).toMatchObject({ available: false, staging: null, production: null });
    expect(report.backups).toMatchObject({ available: false, staging: null });
    expect(report.failedUnits.available).toBe(false);
    expect(report.warnings.join('\n')).toContain('alerts-report を実行できないため');
    expect(report.timers.available).toBe(true);
    const text = formatDashboard(report);
    expect(text).toContain('## 可用性（直近24時間）');
    expect(text).toContain('取得できません');
  });

  it('healthcheck.json が無い・壊れている場合は警告に留める', async () => {
    home = mkdtempSync(join(root, 'home-'));
    const { runCommand, fetchHealthz } = makeStubs();
    // staging は無し、production は不正 JSON
    const prodDir = join(home, '.local/state/mirai-sf-prod');
    mkdirSync(prodDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(prodDir, 'healthcheck.json'), '{not json', { mode: 0o600 });
    const report = await buildDashboard({ now: NOW, homeDir: home, runCommand, fetchHealthz });
    expect(report.healthcheck.staging).toMatchObject({ exists: false, unreadable: null });
    expect(report.healthcheck.production).toMatchObject({ exists: true, unreadable: 'JSON として解釈できません' });
    expect(report.warnings.join('\n')).toContain('production: healthcheck.json を読めません');
    const text = formatDashboard(report);
    expect(text).toContain('状態ファイルなし');
    expect(text).toContain('読めません');
  });

  it('SLO 30 日到達（pass）は参考表示する', async () => {
    setupHome();
    const snapshot = snapshotFixture({
      judge: {
        criteria: { minDays: 30, minDistinctDates: 30, minSpanDays: 29, minSamples: 30, targetSuccessRate: 0.995 },
        judgement: 'pass',
        environments: {
          staging: {
            judgement: 'pass',
            reason: '成功率 99.72% は目標 99.5% 以上',
            distinctDates: 30,
            spanDays: 29.2,
            samples: 288,
          },
          production: {
            judgement: 'pass',
            reason: '成功率 99.72% は目標 99.5% 以上',
            distinctDates: 30,
            spanDays: 29.2,
            samples: 288,
          },
        },
      },
      environments: {
        staging: { samples: 8640, successRatePercent: 99.72 },
        production: { samples: 8640, successRatePercent: 99.72 },
      },
    });
    const { runCommand, fetchHealthz } = makeStubs({ snapshot });
    const report = await buildDashboard({ now: NOW, homeDir: home, runCommand, fetchHealthz });
    expect(report.sloProgress.staging).toMatchObject({ daysWithSamples: 30, remainingDays: 0, judgement: 'pass' });
    const text = formatDashboard(report);
    expect(text).toContain('30/30 日・残り 0 日（参考: pass');
  });

  it('timer 一覧が取得できないときは警告を出し、表示は続ける', async () => {
    setupHome();
    const { runCommand, fetchHealthz } = makeStubs({ failTimers: true });
    const report = await buildDashboard({ now: NOW, homeDir: home, runCommand, fetchHealthz });
    expect(report.timers).toMatchObject({ available: false, count: 0, items: [] });
    expect(report.warnings.join('\n')).toContain('timer 一覧を取得できません');
    expect(formatDashboard(report)).toContain('取得できません');
  });

  it('defaultFetchHealthz は失敗時に URL を含めない固定の理由を返す', async () => {
    const result = await defaultFetchHealthz('http://127.0.0.1:9/healthz?token=should-not-appear', 800);
    expect(result.reachable).toBe(false);
    expect(result.error).toBe('接続できません');
    expect(JSON.stringify(result)).not.toContain('127.0.0.1');
    expect(JSON.stringify(result)).not.toContain('should-not-appear');
  });

  it('parseArgs: --json / --write / --prune-days / --help / 不明オプション', () => {
    expect(parseArgs([])).toEqual({ options: { json: false, write: false, pruneDays: 0 } });
    expect(parseArgs(['--json'])).toEqual({ options: { json: true, write: false, pruneDays: 0 } });
    expect(parseArgs(['--write'])).toEqual({ options: { json: false, write: true, pruneDays: 0 } });
    expect(parseArgs(['--prune-days', '90'])).toEqual({ options: { json: false, write: false, pruneDays: 90 } });
    expect(parseArgs(['--prune-days', '0'])).toEqual({ options: { json: false, write: false, pruneDays: 0 } });
    expect(parseArgs(['--help'])).toEqual({ help: true });
    expect(parseArgs(['--bogus'])).toHaveProperty('error');
    for (const argv of [['--prune-days'], ['--prune-days', 'abc'], ['--prune-days', '-1'], ['--prune-days', '3651']]) {
      expect(parseArgs(argv), argv.join(' ')).toHaveProperty('error');
    }
  });

  it('CLI: --help は exit 0、不明オプションは exit 2（コマンドは実行しない）', async () => {
    const run = (args: string[]) =>
      new Promise<{ status: number; stdout: string }>((resolvePromise) => {
        execFile(process.execPath, [SCRIPT, ...args], { timeout: 20_000 }, (error, stdout) => {
          const status = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
          resolvePromise({ status, stdout });
        });
      });
    const help = await run(['--help']);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('使い方: node scripts/ops/ops-dashboard.mjs');
    expect(help.stdout).toContain('--write');
    expect(help.stdout).toContain('--prune-days');
    const invalid = await run(['--bogus']);
    expect(invalid.status).toBe(2);
  });
});

describe('保存と保持（B9-2）', () => {
  it('--write は dashboard/YYYY-MM-DD.json を 0600（ディレクトリ 0700）で保存し、同じ日は上書きする', async () => {
    setupHome();
    const dir = join(root, 'dashboard-save');
    const { runCommand, fetchHealthz } = makeStubs();
    const report = await buildDashboard({ now: NOW, homeDir: home, runCommand, fetchHealthz });

    const first = maintainDashboard(report, { now: NOW, dir, write: true });
    expect(first).toMatchObject({ ok: true, file: '2026-12-09.json', deleted: 0, errors: [] });
    const file = join(dir, '2026-12-09.json');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ version: 1, tool: 'ops-dashboard' });

    const overwrite = { ...report, generatedAt: '2026-12-09T02:00:00.000Z' };
    const second = maintainDashboard(overwrite, { now: NOW, dir, write: true });
    expect(second).toMatchObject({ ok: true, file: '2026-12-09.json' });
    expect(JSON.parse(readFileSync(file, 'utf8')).generatedAt).toBe('2026-12-09T02:00:00.000Z');
  });

  it('保存先は MIRAI_SF_DASHBOARD_DIR で上書きでき、既定は ~/.local/state/mirai-sf/dashboard', () => {
    const dir = join(root, 'override-dashboard');
    expect(dashboardDirectory({ env: { MIRAI_SF_DASHBOARD_DIR: dir } })).toBe(dir);
    expect(dashboardDirectory({ env: {}, homeDir: '/tmp/example-home' })).toBe(
      join('/tmp/example-home', '.local/state/mirai-sf/dashboard'),
    );
  });

  it('保存に失敗したら ok=false（例外にしない・ファイルを作らない）', async () => {
    setupHome();
    const { runCommand, fetchHealthz } = makeStubs();
    const report = await buildDashboard({ now: NOW, homeDir: home, runCommand, fetchHealthz });
    const parent = join(root, 'save-failure');
    mkdirSync(parent, { recursive: true });
    const notADirectory = join(parent, 'not-a-directory');
    writeFileSync(notADirectory, 'x', { mode: 0o600 });

    const result = maintainDashboard(report, { now: NOW, dir: notADirectory, write: true });
    expect(result.ok).toBe(false);
    expect(result.file).toBeNull();
    expect(result.errors).toContain('save');
    expect(() => writeDashboardReport(report, notADirectory, NOW)).toThrow();
  });

  it('--prune-days は N 日より古い YYYY-MM-DD.json の通常ファイルだけを削除する（境界・symlink・別名・ディレクトリ除外）', () => {
    const dir = join(root, 'dashboard-prune');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const put = (name: string, content = '{}') => writeFileSync(join(dir, name), content, { mode: 0o600 });
    put('2026-12-09.json'); // 今日（0 日前）→ 残す
    put('2026-12-08.json'); // 1 日前 → pruneDays=1 の境界では残す
    put('2026-12-07.json'); // 2 日前 → 削除
    put('2026-11-02.json'); // 37 日前 → 削除
    put('2026-12-01.json.bak'); // 別名 → 対象外
    put('README.txt');
    put('2026-02-31.json'); // 実在しない日付 → 対象外
    mkdirSync(join(dir, '2026-11-01.json')); // ディレクトリ → 対象外
    const outside = join(root, 'outside-dashboard.json');
    writeFileSync(outside, 'keep', { mode: 0o600 });
    symlinkSync(outside, join(dir, '2026-11-03.json')); // symlink → 対象外

    const result = pruneDashboardReports(dir, 1, NOW);
    expect(result).toMatchObject({ deleted: 2, errors: 0 });
    expect(existsSync(join(dir, '2026-12-09.json'))).toBe(true);
    expect(existsSync(join(dir, '2026-12-08.json'))).toBe(true);
    expect(existsSync(join(dir, '2026-12-07.json'))).toBe(false);
    expect(existsSync(join(dir, '2026-11-02.json'))).toBe(false);
    expect(existsSync(join(dir, '2026-12-01.json.bak'))).toBe(true);
    expect(existsSync(join(dir, '2026-02-31.json'))).toBe(true);
    expect(existsSync(join(dir, '2026-11-01.json'))).toBe(true);
    expect(existsSync(join(dir, '2026-11-03.json'))).toBe(true);
    expect(readFileSync(outside, 'utf8')).toBe('keep');
  });

  it('--prune-days 0（既定）では削除しない', () => {
    const dir = join(root, 'dashboard-prune-zero');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, '2020-01-01.json'), '{}', { mode: 0o600 });
    expect(pruneDashboardReports(dir, 0, NOW)).toEqual({ scanned: 0, deleted: 0, errors: 0 });
    const result = maintainDashboard({} as any, { now: NOW, dir, pruneDays: 0 });
    expect(result).toMatchObject({ ok: true, file: null, deleted: 0, errors: [] });
    expect(existsSync(join(dir, '2020-01-01.json'))).toBe(true);
  });

  it('保存先が symlink ディレクトリなら削除しない（安全側・exit 1 相当）', () => {
    const real = join(root, 'real-dashboard');
    mkdirSync(real, { recursive: true, mode: 0o700 });
    const file = join(real, '2026-12-01.json');
    writeFileSync(file, '{}', { mode: 0o600 });
    const link = join(root, 'link-dashboard');
    symlinkSync(real, link);

    const result = maintainDashboard({} as any, { now: NOW, dir: link, pruneDays: 1 });
    expect(result.ok).toBe(false);
    expect(result.deleted).toBe(0);
    expect(result.errors).toContain('prune');
    expect(existsSync(file)).toBe(true);
  });

  it('削除に失敗したら ok=false（隠さない・ファイルは残る）', () => {
    const dir = join(root, 'dashboard-prune-fail');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, '2026-12-01.json');
    writeFileSync(file, '{}', { mode: 0o600 });
    const result = maintainDashboard({} as any, {
      now: NOW,
      dir,
      pruneDays: 1,
      unlink: () => {
        throw new Error('denied');
      },
    });
    expect(result.ok).toBe(false);
    expect(result.errors).toContain('prune');
    expect(result.deleted).toBe(0);
    expect(existsSync(file)).toBe(true);
  });
});

describe('ログ使用量（B10-3）', () => {
  it('journald は system → user の順に試し、システムが読めなければユーザー journal を使う', async () => {
    setupHome();
    const { runCommand, fetchHealthz } = makeStubs({
      journald: {
        system: 'Hint: You are currently not seeing messages from other users and the system.\n',
        user: 'Archived and active journals take up 2.2G in the file system.\n',
      },
    });
    const report = await buildDashboard({ now: NOW, homeDir: home, runCommand, fetchHealthz });
    expect(report.journald).toEqual({
      available: true,
      scope: 'user',
      bytes: Math.round(2.2 * 1024 ** 3),
      human: '2.2 GiB',
      error: null,
    });
    expect(report.warnings).toEqual([]);
    expect(formatDashboard(report)).toContain('journald    : 2.2 GiB（ユーザー journal）');
  });

  it('journald の使用量を取得できないときは warnings に留め、表示は続ける', async () => {
    setupHome();
    const { runCommand, fetchHealthz } = makeStubs({ journald: { system: 'Hint only\n', user: 'no size here\n' } });
    const report = await buildDashboard({ now: NOW, homeDir: home, runCommand, fetchHealthz });
    expect(report.journald).toEqual({ available: false, scope: null, bytes: null, human: null, error: '取得できません' });
    expect(report.warnings.join('\n')).toContain('journald の使用量を取得できません');
    expect(formatDashboard(report)).toContain('journald    : 取得できません');
  });

  it('アプリのログサイズは状態ディレクトリ配下の *.log の通常ファイルだけを合計する', async () => {
    setupHome();
    const stagingDir = join(home, '.local/state/mirai-sf');
    const prodDir = join(home, '.local/state/mirai-sf-prod');
    mkdirSync(join(stagingDir, 'evidence'), { recursive: true, mode: 0o700 });
    writeFileSync(join(stagingDir, 'evidence/a.log'), Buffer.alloc(100), { mode: 0o600 });
    writeFileSync(join(stagingDir, 'evidence/b.log'), Buffer.alloc(50), { mode: 0o600 });
    writeFileSync(join(stagingDir, 'ignore.txt'), Buffer.alloc(5), { mode: 0o600 });
    writeFileSync(join(stagingDir, 'old.log.gz'), Buffer.alloc(7), { mode: 0o600 });
    writeFileSync(join(prodDir, 'c.log'), Buffer.alloc(10), { mode: 0o600 });
    // symlink は追わない（リンク先も数えない）
    const outside = join(home, 'outside.log');
    writeFileSync(outside, Buffer.alloc(999), { mode: 0o600 });
    symlinkSync(outside, join(stagingDir, 'link.log'));

    const { runCommand, fetchHealthz } = makeStubs();
    const report = await buildDashboard({ now: NOW, homeDir: home, runCommand, fetchHealthz });
    expect(report.appLogs).toEqual({
      staging: { bytes: 150, human: '150 B', files: 2, error: null },
      production: { bytes: 10, human: '10 B', files: 1, error: null },
      totalBytes: 160,
      totalHuman: '160 B',
    });
    expect(formatDashboard(report)).toContain('アプリログ  : staging 150 B（2 件）/ 本番 10 B（1 件）合計 160 B');
  });

  it('状態ディレクトリが読めないときは warnings に留める', async () => {
    home = mkdtempSync(join(root, 'home-'));
    mkdirSync(join(home, '.local/state'), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, '.local/state/mirai-sf'), 'not a directory', { mode: 0o600 });
    mkdirSync(join(home, '.local/state/mirai-sf-prod'), { recursive: true, mode: 0o700 });

    const { runCommand, fetchHealthz } = makeStubs();
    const report = await buildDashboard({ now: NOW, homeDir: home, runCommand, fetchHealthz });
    expect(report.appLogs.staging.error).toBe('一部を読めません');
    expect(report.warnings.join('\n')).toContain('staging: アプリログの一部を読めません');
    expect(report.appLogs.production).toMatchObject({ bytes: 0, files: 0, error: null });
  });

  it('parseJournalDiskUsage / formatBytes: 数値だけを取り出し、1024 進で表示する', () => {
    expect(parseJournalDiskUsage('Archived and active journals take up 453.5M in the file system.')).toBe(453.5 * 1024 * 1024);
    expect(parseJournalDiskUsage('Archived and active journals take up 2.2G in the file system.')).toBe(
      Math.round(2.2 * 1024 ** 3),
    );
    expect(parseJournalDiskUsage('Hint: You are currently not seeing messages from other users and the system.')).toBeNull();
    expect(parseJournalDiskUsage('')).toBeNull();
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(1536)).toBe('1.5 KiB');
    expect(formatBytes(2.2 * 1024 ** 3)).toBe('2.2 GiB');
  });
});
