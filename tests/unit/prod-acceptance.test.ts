/**
 * 本番受入チェッカー（scripts/ops/prod-acceptance.ts）の単体テスト。
 * 判定は純関数 evaluateAcceptance に集約しているので、事実の組合せで固定する。
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  evaluateAcceptance,
  formatChecks,
  parseArgs,
  waitForHealthCommit,
  type AcceptanceFacts,
} from '../../scripts/ops/prod-acceptance.js';

const SHA = 'a'.repeat(40);

function goodFacts(overrides: Partial<AcceptanceFacts> = {}): AcceptanceFacts {
  return {
    expectedSha: SHA,
    expectedEnvironment: 'production',
    skipOffsite: false,
    healthz: { httpStatus: 200, body: { status: 'ok', environment: 'production', commit: SHA, db: { ok: true } } },
    readyz: { httpStatus: 200, body: { status: 'ready' } },
    unit: { activeState: 'active', result: 'success', nRestarts: '0' },
    fiveXxCount: 0,
    db: { appUser: 2, auditLog: 9, request: 0, session: 0, migration: '0016_x' },
    healthcheck: {
      ok: true,
      environment: 'production',
      healthCommit: SHA,
      authStatus: 'ready',
      warnings: [],
      checkedAt: new Date().toISOString(),
    },
    offsite: { ok: true, newestAgeMinutes: 12.3, problems: [] },
    ...overrides,
  };
}

describe('evaluateAcceptance', () => {
  it('すべて揃えば ok', () => {
    const report = evaluateAcceptance(goodFacts());
    expect(report.ok).toBe(true);
    expect(report.checks.every((c) => c.ok)).toBe(true);
    expect(report.checks.length).toBeGreaterThanOrEqual(10);
  });

  it('commit が一致しなければ FAIL', () => {
    const facts = goodFacts();
    facts.healthz.body = { ...facts.healthz.body, commit: 'b'.repeat(40) };
    const report = evaluateAcceptance(facts);
    expect(report.ok).toBe(false);
    expect(report.checks.find((c) => c.name.includes('commit が対象 SHA'))?.ok).toBe(false);
  });

  it('environment が production でなければ FAIL', () => {
    const facts = goodFacts();
    facts.healthz.body = { ...facts.healthz.body, environment: 'staging' };
    expect(evaluateAcceptance(facts).ok).toBe(false);
  });

  it('db.ok が false なら FAIL', () => {
    const facts = goodFacts();
    facts.healthz.body = { ...facts.healthz.body, db: { ok: false } };
    expect(evaluateAcceptance(facts).ok).toBe(false);
  });

  it('readyz が ready でなければ FAIL', () => {
    const facts = goodFacts();
    facts.readyz = { httpStatus: 200, body: { status: 'starting' } };
    expect(evaluateAcceptance(facts).ok).toBe(false);
  });

  it('unit が active でなければ FAIL', () => {
    const facts = goodFacts();
    facts.unit = { activeState: 'failed', result: 'exit-code', nRestarts: '2' };
    expect(evaluateAcceptance(facts).ok).toBe(false);
  });

  it('5xx があれば FAIL、取得できなければ FAIL', () => {
    expect(evaluateAcceptance(goodFacts({ fiveXxCount: 2 })).ok).toBe(false);
    expect(evaluateAcceptance(goodFacts({ fiveXxCount: null })).ok).toBe(false);
  });

  it('healthcheck の状態ファイルが無ければ FAIL', () => {
    expect(evaluateAcceptance(goodFacts({ healthcheck: null })).ok).toBe(false);
  });

  it('healthcheck の commit が古ければ FAIL', () => {
    const facts = goodFacts();
    facts.healthcheck = {
      ok: true,
      environment: 'production',
      healthCommit: 'c'.repeat(40),
      authStatus: 'ready',
      warnings: [],
      checkedAt: new Date().toISOString(),
    };
    const report = evaluateAcceptance(facts);
    expect(report.ok).toBe(false);
    expect(report.checks.find((c) => c.name.includes('healthCommit'))?.ok).toBe(false);
  });

  it('auth.status が misconfigured なら FAIL', () => {
    const facts = goodFacts();
    facts.healthcheck = {
      ok: true,
      environment: 'production',
      healthCommit: SHA,
      authStatus: 'misconfigured',
      warnings: [],
      checkedAt: new Date().toISOString(),
    };
    const report = evaluateAcceptance(facts);
    expect(report.ok).toBe(false);
    expect(report.checks.find((c) => c.name.includes('auth.status'))?.ok).toBe(false);
  });

  it('オフサイトが NG なら FAIL', () => {
    const facts = goodFacts();
    facts.offsite = { ok: false, newestAgeMinutes: 300, problems: ['最新の記録が古すぎます'] };
    const report = evaluateAcceptance(facts);
    expect(report.ok).toBe(false);
    expect(report.checks.find((c) => c.name.startsWith('R2:'))?.ok).toBe(false);
  });

  it('auth 状態が未取得（null）なら FAIL（誤って PASS にしない）', () => {
    const facts = goodFacts();
    facts.healthcheck = {
      ok: true,
      environment: 'production',
      healthCommit: SHA,
      authStatus: null,
      warnings: [],
      checkedAt: new Date().toISOString(),
    };
    const report = evaluateAcceptance(facts);
    expect(report.ok).toBe(false);
    expect(report.checks.find((c) => c.name.includes('auth.status が ready'))?.ok).toBe(false);
  });

  it('auth 関連の警告があれば FAIL', () => {
    const facts = goodFacts();
    facts.healthcheck = {
      ok: true,
      environment: 'production',
      healthCommit: SHA,
      authStatus: 'ready',
      warnings: ['auth が healthz にありません（API と監視の版ずれ）'],
      checkedAt: new Date().toISOString(),
    };
    const report = evaluateAcceptance(facts);
    expect(report.ok).toBe(false);
    expect(report.checks.find((c) => c.name.includes('auth 関連の警告'))?.ok).toBe(false);
  });

  it('healthcheck の状態が古ければ FAIL', () => {
    const facts = goodFacts();
    facts.healthcheck = {
      ok: true,
      environment: 'production',
      healthCommit: SHA,
      authStatus: 'ready',
      warnings: [],
      checkedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    };
    const report = evaluateAcceptance(facts);
    expect(report.ok).toBe(false);
    expect(report.checks.find((c) => c.name.includes('状態が新しい'))?.ok).toBe(false);
  });

  it('DB を読めなければ FAIL', () => {
    const facts = goodFacts({ db: null, dbError: 'connection refused' });
    const report = evaluateAcceptance(facts);
    expect(report.ok).toBe(false);
    expect(report.checks.find((c) => c.name.startsWith('DB:'))?.ok).toBe(false);
  });

  it('http エラーでも例外にせず FAIL にする', () => {
    const facts = goodFacts();
    facts.healthz = { httpStatus: 0, body: null, error: 'connection refused' };
    const report = evaluateAcceptance(facts);
    expect(report.ok).toBe(false);
    expect(report.checks[0]?.detail).toContain('connection refused');
  });
});

describe('parseArgs', () => {
  it('SHA だけなら既定値', () => {
    expect(parseArgs([SHA])).toEqual({
      sha: SHA,
      json: false,
      baseUrl: undefined,
      db: undefined,
      unit: undefined,
      stateDir: undefined,
      expectedEnvironment: 'production',
      skipOffsite: false,
      waitHealthcheckSeconds: 0,
    });
  });

  it('Staging 向けのフラグを解釈する', () => {
    const args = parseArgs([
      SHA,
      '--base-url',
      'http://127.0.0.1:8782',
      '--db',
      'mirai_sf',
      '--unit',
      'mirai-sf-api.service',
      '--state-dir',
      '/tmp/state',
      '--expect-environment',
      'staging',
      '--skip-offsite',
      '--json',
    ]);
    expect(args).toMatchObject({
      baseUrl: 'http://127.0.0.1:8782',
      db: 'mirai_sf',
      unit: 'mirai-sf-api.service',
      stateDir: '/tmp/state',
      expectedEnvironment: 'staging',
      skipOffsite: true,
      json: true,
    });
  });

  it('--help は help', () => {
    expect(parseArgs(['--help'])).toEqual({ help: true });
  });

  it('不正・不足は例外', () => {
    expect(() => parseArgs([])).toThrow(/SHA/);
    expect(() => parseArgs(['--bogus', SHA])).toThrow(/不明なオプション/);
    expect(() => parseArgs([SHA, '--db'])).toThrow(/値がありません/);
    expect(() => parseArgs([SHA, '--expect-environment', 'Bad Name'])).toThrow(/いずれか/);
    expect(() => parseArgs([SHA, 'extra'])).toThrow(/位置引数/);
  });

  it('本番で --skip-offsite は拒否（受入を緩めない）', () => {
    expect(() => parseArgs([SHA, '--skip-offsite'])).toThrow(/本番/);
    expect(parseArgs([SHA, '--expect-environment', 'staging', '--skip-offsite'])).toMatchObject({ skipOffsite: true });
  });

  it('--base-url の資格情報・非 http(s)・クエリを拒否', () => {
    expect(() => parseArgs([SHA, '--base-url', 'http://u:p@127.0.0.1:8783'])).toThrow(/資格情報/);
    expect(() => parseArgs([SHA, '--base-url', 'ftp://127.0.0.1'])).toThrow(/http/);
    expect(() => parseArgs([SHA, '--base-url', 'http://127.0.0.1:8783/?x=1'])).toThrow(/クエリ/);
    expect(() => parseArgs([SHA, '--base-url', 'not-a-url'])).toThrow(/URL/);
  });

  it('--db は DB 名のみ（conninfo を拒否）', () => {
    expect(() => parseArgs([SHA, '--db', 'host=x password=y'])).toThrow(/DB 名/);
    expect(parseArgs([SHA, '--db', 'mirai_sf'])).toMatchObject({ db: 'mirai_sf' });
  });

  it('--expect-environment は APP_ENV の集合に限定', () => {
    expect(() => parseArgs([SHA, '--expect-environment', 'foo'])).toThrow(/いずれか/);
  });

  it('--wait-healthcheck は 0〜3600 の整数（秒）だけを受け付ける', () => {
    expect(parseArgs([SHA])).toMatchObject({ waitHealthcheckSeconds: 0 });
    expect(parseArgs([SHA, '--wait-healthcheck', '360'])).toMatchObject({ waitHealthcheckSeconds: 360 });
    expect(parseArgs([SHA, '--wait-healthcheck', '0'])).toMatchObject({ waitHealthcheckSeconds: 0 });
    for (const value of ['abc', '-1', '3601', '1.5']) {
      expect(() => parseArgs([SHA, '--wait-healthcheck', value]), value).toThrow(/--wait-healthcheck/);
    }
    expect(() => parseArgs([SHA, '--wait-healthcheck'])).toThrow(/値がありません/);
  });
});

describe('skipOffsite', () => {
  it('true なら R2 検査をスキップして PASS にする', () => {
    const facts = goodFacts({
      skipOffsite: true,
      offsite: { ok: false, newestAgeMinutes: null, problems: ['なし'] },
    });
    const report = evaluateAcceptance(facts);
    expect(report.ok).toBe(true);
    expect(report.checks.find((c) => c.name.startsWith('R2:'))?.detail).toContain('スキップ');
  });

  it('expectedEnvironment を変えると environment 判定も変わる', () => {
    const facts = goodFacts();
    facts.expectedEnvironment = 'staging';
    facts.healthz.body = { ...facts.healthz.body, environment: 'staging' };
    facts.healthcheck = { ...facts.healthcheck!, environment: 'staging' };
    expect(evaluateAcceptance(facts).ok).toBe(true);
  });
});

describe('formatChecks', () => {
  it('PASS/FAIL と詳細を人が読める形で返す', () => {
    const ok = formatChecks(evaluateAcceptance(goodFacts()));
    expect(ok.split('\n')[0]).toBe('受入: PASS');
    expect(
      ok
        .split('\n')
        .slice(1)
        .every((l) => l.startsWith('PASS  ')),
    ).toBe(true);

    const ng = formatChecks(evaluateAcceptance(goodFacts({ fiveXxCount: 1 })));
    expect(ng.split('\n')[0]).toBe('受入: FAIL');
    expect(ng.split('\n').some((l) => l.startsWith('FAIL  '))).toBe(true);
  });
});

describe('waitForHealthCommit（B7-3）', () => {
  /** 一時ディレクトリに healthcheck.json を書く。 */
  function withStateFile(content: string | null, run: (path: string) => Promise<void>): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), 'mirai-sf-wait-'));
    const path = join(dir, 'healthcheck.json');
    if (content !== null) writeFileSync(path, content);
    return run(path).finally(() => rmSync(dir, { recursive: true, force: true }));
  }

  it('一致していれば待たずに即終了する', async () => {
    await withStateFile(JSON.stringify({ healthCommit: SHA }), async (path) => {
      let sleeps = 0;
      const result = await waitForHealthCommit(path, SHA, 60_000, {
        now: () => 0,
        sleep: async () => {
          sleeps += 1;
        },
      });
      expect(result).toMatchObject({ matched: true, attempts: 1, waitedMs: 0, lastState: 'ok', lastCommit: SHA });
      expect(sleeps).toBe(0);
    });
  });

  it('不一致のあと一致したら、その時点で待機を終える（15 秒間隔）', async () => {
    await withStateFile(JSON.stringify({ healthCommit: 'b'.repeat(40) }), async (path) => {
      let clock = 0;
      const sleeps: number[] = [];
      const result = await waitForHealthCommit(path, SHA, 60_000, {
        now: () => clock,
        sleep: async (ms) => {
          sleeps.push(ms);
          clock += ms;
          writeFileSync(path, JSON.stringify({ healthCommit: SHA }));
        },
      });
      expect(result).toMatchObject({ matched: true, attempts: 2, waitedMs: 15_000, lastState: 'ok' });
      expect(sleeps).toEqual([15_000]);
    });
  });

  it('一致しなければ上限で打ち切り、例外にせず結果を返す', async () => {
    await withStateFile(JSON.stringify({ healthCommit: 'b'.repeat(40) }), async (path) => {
      let clock = 0;
      const result = await waitForHealthCommit(path, SHA, 45_000, {
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
      });
      expect(result).toMatchObject({
        matched: false,
        attempts: 4,
        waitedMs: 45_000,
        lastState: 'ok',
        lastCommit: 'b'.repeat(40),
      });
    });
  });

  it('ファイルが無い・不正な JSON のときも待ち続け、上限で結果を返す', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirai-sf-wait-'));
    try {
      const missing = join(dir, 'missing.json');
      let clock = 0;
      const missingResult = await waitForHealthCommit(missing, SHA, 30_000, {
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
      });
      expect(missingResult).toMatchObject({ matched: false, lastState: 'missing', lastCommit: null });
      expect(missingResult.waitedMs).toBe(30_000);

      const invalid = join(dir, 'invalid.json');
      writeFileSync(invalid, '{not json');
      clock = 0;
      const invalidResult = await waitForHealthCommit(invalid, SHA, 30_000, {
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
      });
      expect(invalidResult).toMatchObject({ matched: false, lastState: 'invalid', lastCommit: null });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('上限 0 秒なら 1 回だけ確認して待たない', async () => {
    await withStateFile(JSON.stringify({ healthCommit: 'b'.repeat(40) }), async (path) => {
      let sleeps = 0;
      const result = await waitForHealthCommit(path, SHA, 0, {
        now: () => 0,
        sleep: async () => {
          sleeps += 1;
        },
      });
      expect(result).toMatchObject({ matched: false, attempts: 1, waitedMs: 0, lastState: 'ok' });
      expect(sleeps).toBe(0);
    });
  });
});

describe('CLI（scripts/ops/prod-acceptance.ts）', () => {
  const tsx = join(process.cwd(), 'node_modules/.bin/tsx');
  const script = join(process.cwd(), 'scripts/ops/prod-acceptance.ts');

  function run(args: string[]): { status: number; stdout: string; stderr: string } {
    try {
      const stdout = execFileSync(tsx, [script, ...args], { encoding: 'utf8' });
      return { status: 0, stdout, stderr: '' };
    } catch (err) {
      const e = err as { status?: number; stdout?: string; stderr?: string };
      return { status: e.status ?? -1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
    }
  }

  it('--help は exit 0。--wait-healthcheck の案内（360 秒）を含む', () => {
    const res = run(['--help']);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('使い方');
    expect(res.stdout).toContain('--wait-healthcheck');
    expect(res.stdout).toContain('360');
  });

  it('SHA が無ければ exit 2', () => {
    const res = run([]);
    expect(res.status).toBe(2);
  });

  it('SHA の形式が不正なら exit 2', () => {
    const res = run(['not-a-sha']);
    expect(res.status).toBe(2);
  });

  it('未知のオプションは exit 2', () => {
    const res = run(['--bogus', 'a'.repeat(40)]);
    expect(res.status).toBe(2);
  });
});
