#!/usr/bin/env node
/**
 * 本番リリース直後の受入を 1 コマンドで確認する（読み取り専用）。
 *
 *   tsx scripts/ops/prod-acceptance.ts <commit-sha> [options]
 *
 * 確認する内容（すべて読み取り。本番と Staging の両方で使える）:
 *   1. /healthz: HTTP 200・status=ok・environment が期待値・commit が対象 SHA と一致・db.ok
 *   2. /readyz: HTTP 200・status=ready
 *   3. API unit: active・Result=success・NRestarts=0
 *   4. journal: unit 起動以降の 5xx が 0 件
 *   5. DB（READ ONLY）: 読めること・件数と schema_migrations の最大を記録
 *   6. healthcheck の状態ファイル: ok・environment・healthCommit 一致・auth.status=ready・auth 警告なし・鮮度
 *   7. オフサイト（R2）: 直近 2 世代に r2.json があり size/SHA-256 が一致（--skip-offsite で省略可。本番では不可）
 *
 * 終了コード: 0=全 PASS / 1=FAIL あり / 2=引数不正
 * 秘密・個人情報・接続文字列は出力しない（commit・件数・時刻だけ）。
 *
 * デプロイ直後の注意:
 *   healthcheck（5 分間隔の timer）はデプロイ後しばらく旧 commit を指すことがある。
 *   `--wait-healthcheck 360` を付けると、評価の前に healthcheck.json の `healthCommit` が
 *   対象 SHA と一致するまで 15 秒間隔で待つ（上限は指定秒）。タイムアウトした場合は
 *   従来どおり評価を続け、FAIL として表示する（待機結果も表示する。挙動は隠さない）。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { checkOffsiteStatus } from './offsite-status.js';

export const USAGE = [
  '使い方: tsx scripts/ops/prod-acceptance.ts <commit-sha> [options]',
  '  --base-url <url>            API のベース URL（既定: http://127.0.0.1:8783 / env MIRAI_SF_PROD_BASE_URL）',
  '  --db <name>                 件数を確認する DB（既定: mirai_sf_prod / env MIRAI_SF_PROD_DB）',
  '  --unit <name>               対象の systemd unit（既定: mirai-sf-prod-api.service / env MIRAI_SF_PROD_UNIT）',
  '  --state-dir <dir>           healthcheck.json と backups のあるディレクトリ（既定: ~/.local/state/mirai-sf-prod）',
  '  --expect-environment <name> 期待する environment（既定: production。Staging では staging）',
  '  --skip-offsite             R2 送信対象でない環境でオフサイト検査を省略する',
  '  --wait-healthcheck <seconds> 評価前に healthcheck.json の healthCommit が対象 SHA になるまで待つ（既定 0）',
  '                              デプロイ直後は healthcheck が 5 分間隔のため、--wait-healthcheck 360 を付けると安定する',
  '  --json                     機械可読の JSON で出力する',
].join('\n');

/** healthcheck の状態ファイルがこの分数より古ければ FAIL（timer は 5 分間隔）。 */
export const HEALTHCHECK_MAX_AGE_MINUTES = 20;

/** --wait-healthcheck の待機間隔と上限（秒）。 */
export const HEALTHCHECK_WAIT_INTERVAL_MS = 15_000;
export const MAX_WAIT_HEALTHCHECK_SECONDS = 3600;

export interface CheckResult {
  name: string;
  ok: boolean;
  detail: string;
}

export interface HealthzBody {
  status?: unknown;
  environment?: unknown;
  commit?: unknown;
  db?: { ok?: unknown };
  auth?: { status?: unknown };
}

export interface AcceptanceFacts {
  expectedSha: string;
  expectedEnvironment: string;
  /** R2 送信対象でない環境（Staging など）では true。 */
  skipOffsite: boolean;
  healthz: { httpStatus: number; body: HealthzBody | null; error?: string };
  readyz: { httpStatus: number; body: { status?: unknown } | null; error?: string };
  unit: { activeState: string | null; result: string | null; nRestarts: string | null; error?: string };
  fiveXxCount: number | null;
  db: { appUser: number; auditLog: number; request: number; session: number; migration: string } | null;
  dbError?: string;
  healthcheck: {
    ok: boolean;
    environment: string | null;
    healthCommit: string | null;
    authStatus: string | null;
    warnings: string[];
    checkedAt: string | null;
  } | null;
  offsite: { ok: boolean; newestAgeMinutes: number | null; problems: string[] };
}

function short(value: unknown): string {
  return value === null || value === undefined ? '-' : String(value);
}

/** 収集した事実から合否を判定する（純関数。テスト対象）。 */
export function evaluateAcceptance(facts: AcceptanceFacts): { ok: boolean; checks: CheckResult[] } {
  const checks: CheckResult[] = [];
  const add = (name: string, ok: boolean, detail: string): void => {
    checks.push({ name, ok, detail });
  };

  const hz = facts.healthz;
  add(
    'healthz: HTTP 200 / status=ok',
    hz.httpStatus === 200 && hz.body?.status === 'ok',
    `http=${hz.httpStatus} status=${short(hz.body?.status)}${hz.error ? ` error=${hz.error}` : ''}`,
  );
  add(
    `healthz: environment=${facts.expectedEnvironment}`,
    hz.body?.environment === facts.expectedEnvironment,
    `environment=${short(hz.body?.environment)}`,
  );
  add(
    'healthz: commit が対象 SHA と一致',
    hz.body?.commit === facts.expectedSha,
    `healthz=${short(hz.body?.commit)} expected=${facts.expectedSha}`,
  );
  add('healthz: db.ok', hz.body?.db?.ok === true, `db.ok=${short(hz.body?.db?.ok)}`);

  add(
    'readyz: HTTP 200 / status=ready',
    facts.readyz.httpStatus === 200 && facts.readyz.body?.status === 'ready',
    `http=${facts.readyz.httpStatus} status=${short(facts.readyz.body?.status)}${facts.readyz.error ? ` error=${facts.readyz.error}` : ''}`,
  );

  add(
    'API unit: active / success / NRestarts=0',
    facts.unit.activeState === 'active' && facts.unit.result === 'success' && facts.unit.nRestarts === '0',
    `active=${short(facts.unit.activeState)} result=${short(facts.unit.result)} nRestarts=${short(facts.unit.nRestarts)}${facts.unit.error ? ` error=${facts.unit.error}` : ''}`,
  );

  add(
    'journal: 起動以降の 5xx が 0 件',
    facts.fiveXxCount === 0,
    `5xx=${facts.fiveXxCount === null ? '取得できません' : facts.fiveXxCount}`,
  );

  const hc = facts.healthcheck;
  add(
    `healthcheck: ok=true / environment=${facts.expectedEnvironment}`,
    hc !== null && hc.ok === true && hc.environment === facts.expectedEnvironment,
    hc === null ? '状態ファイルが無い' : `ok=${hc.ok} environment=${short(hc.environment)}`,
  );
  add(
    'healthcheck: healthCommit が対象 SHA と一致',
    hc !== null && hc.healthCommit === facts.expectedSha,
    hc === null ? '状態ファイルが無い' : `healthCommit=${short(hc.healthCommit)} expected=${facts.expectedSha}`,
  );
  add(
    'healthcheck: auth.status が ready',
    hc !== null && hc.authStatus === 'ready',
    hc === null ? '状態ファイルが無い' : `auth=${short(hc.authStatus)}（未取得なら FAIL）`,
  );
  const authWarning = hc?.warnings.find((w) => w.includes('auth')) ?? null;
  add('healthcheck: auth 関連の警告が無い', authWarning === null, authWarning ?? 'なし');
  const checkedAt = hc?.checkedAt ? Date.parse(hc.checkedAt) : NaN;
  const ageMin = Number.isNaN(checkedAt) ? null : Math.round(((Date.now() - checkedAt) / 60000) * 10) / 10;
  add(
    `healthcheck: 状態が新しい（${HEALTHCHECK_MAX_AGE_MINUTES} 分以内）`,
    ageMin !== null && ageMin >= 0 && ageMin <= HEALTHCHECK_MAX_AGE_MINUTES,
    ageMin === null ? 'checkedAt が無い・読めない' : `${ageMin} 分前`,
  );
  add(
    'DB: READ ONLY で件数を取得できる',
    facts.db !== null,
    facts.db === null
      ? `取得できません（${facts.dbError ?? '原因不明'}）`
      : `app_user=${facts.db.appUser} audit_log=${facts.db.auditLog} migration=${facts.db.migration}`,
  );

  if (facts.skipOffsite) {
    add('R2: 直近世代の r2.json と size/SHA-256 が一致', true, 'スキップ（R2 送信対象でない環境）');
  } else {
    add(
      'R2: 直近世代の r2.json と size/SHA-256 が一致',
      facts.offsite.ok,
      facts.offsite.ok ? `最新の記録 ${facts.offsite.newestAgeMinutes ?? '-'} 分前` : facts.offsite.problems.join(' / ') || 'NG',
    );
  }

  return { ok: checks.every((c) => c.ok), checks };
}

export function formatChecks(report: { ok: boolean; checks: CheckResult[] }): string {
  const lines = [`受入: ${report.ok ? 'PASS' : 'FAIL'}`];
  for (const c of report.checks) {
    lines.push(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name}（${c.detail}）`);
  }
  return lines.join('\n');
}

function httpGet(url: string, timeoutMs: number): { status: number; body: unknown; error?: string } {
  try {
    const out = execFileSync(
      'curl',
      ['-sS', '--noproxy', '*', '-m', String(Math.ceil(timeoutMs / 1000)), '-w', '\n%{http_code}', url],
      { encoding: 'utf8', timeout: timeoutMs + 1000 },
    );
    const idx = out.lastIndexOf('\n');
    const bodyText = idx >= 0 ? out.slice(0, idx) : out;
    const status = Number(out.slice(idx + 1).trim()) || 0;
    let body: unknown = null;
    try {
      body = JSON.parse(bodyText);
    } catch {
      body = null;
    }
    return { status, body };
  } catch (err) {
    // curl のエラー文字列は URL（資格情報を含み得る）を保持するため、固定文言だけを返す。
    const code = (err as { status?: number }).status;
    return {
      status: 0,
      body: null,
      error: code === undefined ? '取得できませんでした' : `取得できませんでした（curl exit=${code}）`,
    };
  }
}

function systemctlShow(unit: string, props: string[]): Record<string, string> {
  try {
    const out = execFileSync('systemctl', ['--user', 'show', unit, ...props.flatMap((p) => ['-p', p]), '--no-pager'], {
      encoding: 'utf8',
      timeout: 10_000,
    });
    const map: Record<string, string> = {};
    for (const line of out.split('\n')) {
      const i = line.indexOf('=');
      if (i > 0) map[line.slice(0, i)] = line.slice(i + 1);
    }
    return map;
  } catch (err) {
    return { error: (err as Error).message.slice(0, 120) };
  }
}

function countFiveXx(unit: string, since: string): number | null {
  try {
    const out = execFileSync('journalctl', ['--user', '-u', unit, '--since', since, '--no-pager'], {
      encoding: 'utf8',
      timeout: 20_000,
      maxBuffer: 32 * 1024 * 1024,
    });
    const matches = out.match(/"statusCode":5\d\d/g);
    return matches ? matches.length : 0;
  } catch {
    return null;
  }
}

function dbCountsWithError(db: string): { db: AcceptanceFacts['db']; error?: string } {
  const sql =
    "begin read only; select 'app_user='||(select count(*) from app_user)||' audit_log='||(select count(*) from audit_log)||' request='||(select count(*) from request)||' session='||(select count(*) from session)||' migration='||(select max(version) from schema_migrations); rollback;";
  try {
    const out = execFileSync('psql', ['-d', db, '-h', '/var/run/postgresql', '-tA', '-v', 'ON_ERROR_STOP=1', '-c', sql], {
      encoding: 'utf8',
      timeout: 20_000,
    });
    const m = /app_user=(\d+) audit_log=(\d+) request=(\d+) session=(\d+) migration=(\S+)/.exec(out);
    if (!m) return { db: null, error: '出力を解釈できません' };
    return {
      db: {
        appUser: Number(m[1]),
        auditLog: Number(m[2]),
        request: Number(m[3]),
        session: Number(m[4]),
        migration: m[5] ?? '-',
      },
    };
  } catch (err) {
    // psql のエラーは conninfo（password を含み得る）を保持するため、固定文言だけを返す。
    const code = (err as { status?: number }).status;
    return { db: null, error: code === undefined ? '取得できませんでした' : `取得できませんでした（psql exit=${code}）` };
  }
}

function readHealthcheck(stateDir: string): AcceptanceFacts['healthcheck'] {
  const path = join(stateDir, 'healthcheck.json');
  if (!existsSync(path)) return null;
  try {
    const d = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    return {
      ok: d.ok === true,
      environment: typeof d.environment === 'string' ? d.environment : null,
      healthCommit: typeof d.healthCommit === 'string' ? d.healthCommit : null,
      authStatus: typeof d.authStatus === 'string' ? d.authStatus : null,
      warnings: Array.isArray(d.warnings) ? (d.warnings as string[]) : [],
      checkedAt: typeof d.checkedAt === 'string' ? d.checkedAt : null,
    };
  } catch {
    return null;
  }
}

/** 状態ディレクトリの既定値を解決する（--state-dir > env > ~/.local/state/mirai-sf-prod）。 */
export function resolveStateDir(stateDir?: string): string {
  return stateDir ?? process.env.MIRAI_SF_PROD_STATE_DIR ?? join(homedir(), '.local/state/mirai-sf-prod');
}

export interface HealthCommitRead {
  state: 'ok' | 'missing' | 'invalid';
  commit: string | null;
}

/** healthcheck.json から healthCommit だけを読む（無い・壊れているは state で表す）。 */
export function readHealthCommit(statePath: string): HealthCommitRead {
  if (!existsSync(statePath)) return { state: 'missing', commit: null };
  try {
    const data = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>;
    return { state: 'ok', commit: typeof data.healthCommit === 'string' ? data.healthCommit : null };
  } catch {
    return { state: 'invalid', commit: null };
  }
}

export interface HealthCommitWaitResult {
  matched: boolean;
  attempts: number;
  waitedMs: number;
  lastState: HealthCommitRead['state'];
  lastCommit: string | null;
}

export interface HealthCommitWaitOptions {
  intervalMs?: number;
  /** テスト注入用（既定は実時間の setTimeout）。 */
  sleep?: (ms: number) => Promise<void>;
  /** テスト注入用（既定は Date.now）。 */
  now?: () => number;
}

/**
 * healthcheck.json の healthCommit が対象 SHA と一致するまで待つ（B7-3）。
 * 待機間隔は既定 15 秒。上限 timeoutMs に達したら例外にせず結果を返す（呼び出し側が評価を続ける）。
 * 一致した場合も、待機の試行回数と経過時間を返す（挙動を隠さない）。
 */
export async function waitForHealthCommit(
  statePath: string,
  sha: string,
  timeoutMs: number,
  options: HealthCommitWaitOptions = {},
): Promise<HealthCommitWaitResult> {
  const intervalMs = Math.max(1, options.intervalMs ?? HEALTHCHECK_WAIT_INTERVAL_MS);
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const now = options.now ?? (() => Date.now());
  const start = now();
  let attempts = 0;
  for (;;) {
    attempts += 1;
    const current = readHealthCommit(statePath);
    if (current.state === 'ok' && current.commit === sha) {
      return {
        matched: true,
        attempts,
        waitedMs: Math.max(0, now() - start),
        lastState: 'ok',
        lastCommit: current.commit,
      };
    }
    const elapsed = Math.max(0, now() - start);
    if (elapsed >= timeoutMs) {
      return { matched: false, attempts, waitedMs: elapsed, lastState: current.state, lastCommit: current.commit };
    }
    await sleep(Math.min(intervalMs, timeoutMs - elapsed));
  }
}

export interface CollectOptions {
  baseUrl?: string;
  stateDir?: string;
  backupDir?: string;
  db?: string;
  unit?: string;
  expectedEnvironment?: string;
  skipOffsite?: boolean;
}

/** 実環境から事実を集める（読み取りのみ）。 */
export function collectFacts(expectedSha: string, options: CollectOptions = {}): AcceptanceFacts {
  const baseUrl = options.baseUrl ?? process.env.MIRAI_SF_PROD_BASE_URL ?? 'http://127.0.0.1:8783';
  const stateDir = resolveStateDir(options.stateDir);
  const backupDir = options.backupDir ?? join(stateDir, 'backups');
  const db = options.db ?? process.env.MIRAI_SF_PROD_DB ?? 'mirai_sf_prod';
  const unit = options.unit ?? process.env.MIRAI_SF_PROD_UNIT ?? 'mirai-sf-prod-api.service';
  const expectedEnvironment = options.expectedEnvironment ?? 'production';
  const skipOffsite = options.skipOffsite === true;

  const hz = httpGet(`${baseUrl}/healthz`, 10_000);
  const rz = httpGet(`${baseUrl}/readyz`, 10_000);
  const sys = systemctlShow(unit, ['ActiveState', 'Result', 'NRestarts', 'ActiveEnterTimestamp']);
  const since = sys.ActiveEnterTimestamp || '-1 day';
  const fiveXx = countFiveXx(unit, since);
  const dbResult = dbCountsWithError(db);
  const offsite = checkOffsiteStatus({ backupDir, count: 2, maxAgeMinutes: 90 });

  return {
    expectedSha,
    expectedEnvironment,
    skipOffsite,
    healthz: { httpStatus: hz.status, body: hz.body as HealthzBody | null, error: hz.error },
    readyz: { httpStatus: rz.status, body: rz.body as { status?: unknown } | null, error: rz.error },
    unit: {
      activeState: sys.ActiveState ?? null,
      result: sys.Result ?? null,
      nRestarts: sys.NRestarts ?? null,
      error: sys.error,
    },
    fiveXxCount: fiveXx,
    db: dbResult.db,
    dbError: dbResult.error,
    healthcheck: readHealthcheck(stateDir),
    offsite: {
      ok: offsite.ok,
      newestAgeMinutes: offsite.newestOffsiteAgeMinutes,
      problems: offsite.problems,
    },
  };
}

const invokedDirectly = process.argv[1] !== undefined && import.meta.url === `file://${resolve(process.argv[1])}`;
export interface CliArgs {
  sha: string;
  json: boolean;
  baseUrl?: string;
  db?: string;
  unit?: string;
  stateDir?: string;
  expectedEnvironment: string;
  skipOffsite: boolean;
  /** 評価前に healthCommit の一致を待つ秒数（0=待たない）。 */
  waitHealthcheckSeconds: number;
}

/** CLI 引数を解釈する（純関数。テスト対象）。 */
export function parseArgs(argv: string[]): CliArgs | { help: true } {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  const takesValue = new Set(['--base-url', '--db', '--unit', '--state-dir', '--expect-environment', '--wait-healthcheck']);
  const knownFlags = new Set(['--json', '--skip-offsite']);
  let sha = '';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === '--help' || arg === '-h') return { help: true };
    if (takesValue.has(arg)) {
      const v = argv[i + 1];
      if (!v || v.startsWith('--')) throw new Error(`${arg} に値がありません`);
      values.set(arg, v);
      i += 1;
    } else if (knownFlags.has(arg)) {
      flags.add(arg);
    } else if (arg.startsWith('-')) {
      throw new Error(`不明なオプションです: ${arg}`);
    } else if (!sha) {
      sha = arg;
    } else {
      throw new Error(`位置引数が多すぎます: ${arg}`);
    }
  }
  if (!sha || !/^[0-9a-f]{7,40}$/.test(sha)) throw new Error('commit SHA を指定してください');
  const expectedEnvironment = values.get('--expect-environment') ?? 'production';
  if (!['development', 'test', 'staging', 'production'].includes(expectedEnvironment)) {
    throw new Error('--expect-environment は development / test / staging / production のいずれかです');
  }
  const baseUrl = values.get('--base-url');
  if (baseUrl !== undefined) {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(baseUrl);
    } catch {
      throw new Error('--base-url は http(s) の URL で指定してください');
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new Error('--base-url は http(s) のみ使えます');
    }
    // URL に資格情報やクエリを載せない（エラー・ログへの漏えいと取り違えを防ぐ）。
    if (parsedUrl.username || parsedUrl.password) {
      throw new Error('--base-url に資格情報（user:pass@）を含めないでください');
    }
    if (parsedUrl.search || parsedUrl.hash) {
      throw new Error('--base-url にクエリ・フラグメントを含めないでください');
    }
  }
  const db = values.get('--db');
  if (db !== undefined && !/^[A-Za-z0-9_]{1,63}$/.test(db)) {
    throw new Error('--db は DB 名（英数字と _）で指定してください（conninfo は不可）');
  }
  const unit = values.get('--unit');
  if (unit !== undefined && !/^[A-Za-z0-9@._:-]{1,128}$/.test(unit)) {
    throw new Error('--unit の形式が不正です');
  }
  const waitRaw = values.get('--wait-healthcheck');
  let waitHealthcheckSeconds = 0;
  if (waitRaw !== undefined) {
    if (!/^[0-9]{1,4}$/.test(waitRaw) || Number(waitRaw) > MAX_WAIT_HEALTHCHECK_SECONDS) {
      throw new Error(`--wait-healthcheck は 0〜${MAX_WAIT_HEALTHCHECK_SECONDS} の整数（秒）で指定してください`);
    }
    waitHealthcheckSeconds = Number(waitRaw);
  }
  const skipOffsite = flags.has('--skip-offsite');
  // 本番で R2 検査を落とさない（誤用で受入が緩むのを防ぐ）。
  if (skipOffsite && expectedEnvironment === 'production') {
    throw new Error('--skip-offsite は本番（--expect-environment=production）では使えません');
  }
  return {
    sha,
    json: flags.has('--json'),
    baseUrl,
    db,
    unit,
    stateDir: values.get('--state-dir'),
    expectedEnvironment,
    skipOffsite,
    waitHealthcheckSeconds,
  };
}

async function runCli(): Promise<void> {
  let args: CliArgs;
  try {
    const parsed = parseArgs(process.argv.slice(2));
    if ('help' in parsed) {
      process.stdout.write(`${USAGE}\n`);
      process.exit(0);
    }
    args = parsed;
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n${USAGE}\n`);
    process.exit(2);
  }
  // 短縮 SHA はリポジトリで解決する（解決できなければ usage エラー）。
  let sha = args.sha;
  if (sha.length < 40) {
    try {
      sha = execFileSync('git', ['rev-parse', '--verify', `${sha}^{commit}`], { encoding: 'utf8' }).trim();
    } catch {
      process.stderr.write(`SHA を解決できません: ${args.sha}\n`);
      process.exit(2);
    }
  }

  // デプロイ直後は healthcheck（5 分間隔の timer）が旧 commit のままのことがある。
  // 指定時だけ、評価の前に healthCommit が対象 SHA になるまで待つ（タイムアウトしても評価は続ける）。
  let waitHealthcheck: Record<string, unknown> | null = null;
  if (args.waitHealthcheckSeconds > 0) {
    const stateDir = resolveStateDir(args.stateDir);
    const wait = await waitForHealthCommit(join(stateDir, 'healthcheck.json'), sha, args.waitHealthcheckSeconds * 1000);
    const waitedSeconds = Math.round((wait.waitedMs / 1000) * 10) / 10;
    waitHealthcheck = {
      requestedSeconds: args.waitHealthcheckSeconds,
      matched: wait.matched,
      attempts: wait.attempts,
      waitedSeconds,
      lastState: wait.lastState,
    };
    if (!args.json) {
      process.stdout.write(
        wait.matched
          ? `healthCommit の待機: 一致（${wait.attempts} 回・${waitedSeconds} 秒）\n`
          : `healthCommit の待機: タイムアウト（${wait.attempts} 回・${waitedSeconds} 秒・最後の状態=${wait.lastState}）。評価を続行します\n`,
      );
    }
  }

  try {
    const facts = collectFacts(sha, {
      baseUrl: args.baseUrl,
      db: args.db,
      unit: args.unit,
      stateDir: args.stateDir,
      expectedEnvironment: args.expectedEnvironment,
      skipOffsite: args.skipOffsite,
    });
    const report = evaluateAcceptance(facts);
    if (args.json) {
      const curated = {
        expectedSha: facts.expectedSha,
        expectedEnvironment: facts.expectedEnvironment,
        skipOffsite: facts.skipOffsite,
        ...(waitHealthcheck !== null ? { waitHealthcheck } : {}),
        healthz: {
          httpStatus: facts.healthz.httpStatus,
          status: facts.healthz.body?.status ?? null,
          environment: facts.healthz.body?.environment ?? null,
          commit: facts.healthz.body?.commit ?? null,
          dbOk: facts.healthz.body?.db?.ok ?? null,
        },
        readyz: { httpStatus: facts.readyz.httpStatus, status: facts.readyz.body?.status ?? null },
        unit: facts.unit,
        fiveXxCount: facts.fiveXxCount,
        db: facts.db,
        dbError: facts.dbError ?? null,
        healthcheck: facts.healthcheck,
        offsite: facts.offsite,
      };
      process.stdout.write(`${JSON.stringify({ ...report, facts: curated }, null, 2)}\n`);
    } else {
      process.stdout.write(`${formatChecks(report)}\n`);
      if (facts.db) {
        process.stdout.write(
          `DB: app_user=${facts.db.appUser} audit_log=${facts.db.auditLog} request=${facts.db.request} session=${facts.db.session} migration=${facts.db.migration}\n`,
        );
      }
      if (facts.healthcheck?.warnings.length) {
        process.stdout.write(`healthcheck の警告: ${facts.healthcheck.warnings.join(' / ')}\n`);
      }
    }
    process.exit(report.ok ? 0 : 1);
  } catch (err) {
    process.stderr.write(`想定外の失敗: ${(err as Error).message}\n`);
    process.exit(1);
  }
}

if (invokedDirectly) {
  runCli().catch((err) => {
    process.stderr.write(`想定外の失敗: ${(err as Error).message}\n`);
    process.exit(1);
  });
}
