#!/usr/bin/env node
/**
 * 運用ダッシュボード（1 枚要約・読取り専用）。B8-2。
 *
 * 目的: 朝の確認で「どこが正常で、どこに異常・不足があるか」を 1 コマンドで見る。
 *   判定・変更・再起動はしない（読取りと表示だけ）。
 *
 * 出すもの:
 *   1. /healthz（Staging 8782 / 本番 8783）: commit・db.ok・auth.usersActive
 *   2. healthcheck.json: ok・consecutiveFailures・healthCommit・checkedAt の鮮度
 *   3. 直近 24 時間の可用性（alerts-report と同じ定義）と SLO 30 日進捗（日付数/30・残り日数。
 *      30 日到達なら health-snapshot --judge の pass/fail を参考表示）
 *   4. バックアップ鮮度（両環境の最新 dump の経過分。alerts-report の集計をそのまま使う）
 *   5. timer 一覧（systemctl --user list-timers --all の mirai-sf 系。名前・次回・最終）と失敗 unit 数
 *   6. 直近の主要 unit の結果（Result・ExecMainStatus・最終実行）
 *   7. 次回の予定（監査アーカイブ・復元訓練の timer の次回、security-audit の次回＝workflow の cron から計算）
 *   8. ログの使用量: journald（`journalctl --disk-usage` の数値。取得できない場合は `--user` を使う）と、
 *      状態ディレクトリ配下のアプリログ（`*.log` の通常ファイルの合計。実在するものだけ）
 *
 * 依存の持ち方:
 *   - 可用性 24h・バックアップ・失敗 unit は `scripts/ops/alerts-report.mjs --json` の出力を使う
 *     （定義を 1 つに保つ。dashboard 側で JSONL を再実装しない）。
 *   - SLO 30 日進捗・pass/fail は `scripts/ops/health-snapshot.mjs --report --days 30 --judge --json` を使う。
 *   - timer・主要 unit は `systemctl --user` の読み取りだけ。
 *   - コマンド実行（runCommand）と /healthz の取得（fetchHealthz）は注入できる（テストは systemctl を呼ばない）。
 *
 * 出力しないもの: URL・メールアドレス・接続文字列・トークン・healthz の応答本文（既知の項目だけを出す）。
 *   エラー文言は固定（URL・例外メッセージを含めない）。
 *
 * 保存（--write。B9-2）:
 *   生成した JSON を ~/.local/state/mirai-sf/dashboard/YYYY-MM-DD.json（JST の日付）へ保存する。
 *   ディレクトリ 0700・ファイル 0600。一時ファイルへ書いてから rename する（同じ日は上書き）。
 *   保存先は MIRAI_SF_DASHBOARD_DIR で上書きできる（テスト用）。
 *   --prune-days N を付けると、同じディレクトリの YYYY-MM-DD.json の通常ファイルだけを対象に、
 *   N 日より古いものを削除する（既定 0=削除しない。シンボリックリンク・別名・サブディレクトリは対象外）。
 *   保存・削除に失敗した場合は exit 1（隠さない）。--write と --json は併用できる（stdout は従来どおり）。
 *
 * 使い方:
 *   node scripts/ops/ops-dashboard.mjs                      # テキスト（1 画面）
 *   node scripts/ops/ops-dashboard.mjs --json               # 機械可読（runbook 用。スキーマは docs/production/89）
 *   node scripts/ops/ops-dashboard.mjs --write --prune-days 90
 *   node scripts/ops/ops-dashboard.mjs --help
 *
 * 終了コード:
 *   0=表示できた（異常があっても表示は成功）/ 1=想定外の失敗・保存/削除の失敗 / 2=引数不正
 */
import { execFile } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const TOOL = 'ops-dashboard';
export const SLO_REQUIRED_DAYS = 30;
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../..');
const NODE_BIN = process.execPath;
const COMMAND_TIMEOUT_MS = 20_000;
const HEALTHZ_TIMEOUT_MS = 5000;
const SHA_PATTERN = /^[0-9a-f]{7,40}$/;
const UNIT_PATTERN = /^[A-Za-z0-9@._:-]{1,256}$/;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_PRUNE_DAYS = 3650;
const DASHBOARD_FILE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})\.json$/;
const LOG_FILE_PATTERN = /\.log$/;
const LOG_SCAN_MAX_DEPTH = 4;

export const HEALTHZ_URLS = {
  staging: 'http://127.0.0.1:8782/healthz',
  production: 'http://127.0.0.1:8783/healthz',
};

/** 直近の結果を見る主要 unit（B8-2 の指定: healthcheck / health-snapshot / digest / slo-report / 監査 / autofollow）。 */
export const MAJOR_UNITS = [
  { unit: 'mirai-sf-healthcheck.service', label: 'staging healthcheck' },
  { unit: 'mirai-sf-prod-healthcheck.service', label: 'production healthcheck' },
  { unit: 'mirai-sf-health-snapshot.service', label: 'health-snapshot（両環境）' },
  { unit: 'mirai-sf-alerts-digest.service', label: 'alerts digest' },
  { unit: 'mirai-sf-slo-report.service', label: 'SLO 日次レポート' },
  { unit: 'mirai-sf-audit-archive.service', label: 'staging 監査アーカイブ' },
  { unit: 'mirai-sf-prod-audit-archive.service', label: 'production 監査アーカイブ' },
  { unit: 'mirai-sf-autofollow.service', label: 'Staging autofollow' },
];

export const USAGE = `使い方: node scripts/ops/ops-dashboard.mjs [--json] [--write] [--prune-days N]
  (引数なし)      1 画面のテキストで出す
  --json          機械可読の JSON で出す（スキーマは docs/production/89）
  --write         生成した JSON を ~/.local/state/mirai-sf/dashboard/YYYY-MM-DD.json へ保存する（0600）
  --prune-days N  --write の保存先で N 日より古い YYYY-MM-DD.json（通常ファイルのみ）を削除する（既定 0=削除しない）
  --help          この使い方を表示
終了コード: 0=表示できた / 1=想定外の失敗・保存/削除の失敗 / 2=引数不正
注記: 表示は読取り専用。--write は自分の状態ディレクトリへ保存するだけ（サービス・unit・timer・DB・Cloudflare は変更しない）。`;

/** 引数を解析する（純関数）。 */
export function parseArgs(argv) {
  const options = { json: false, write: false, pruneDays: 0 };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--json') {
      options.json = true;
      continue;
    }
    if (arg === '--write') {
      options.write = true;
      continue;
    }
    if (arg === '--help' || arg === '-h') return { help: true };
    if (arg === '--prune-days') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) return { error: '--prune-days に値がありません' };
      index += 1;
      if (!/^\d{1,4}$/.test(value) || Number(value) > MAX_PRUNE_DAYS) {
        return { error: `--prune-days は 0〜${MAX_PRUNE_DAYS} の整数（日）で指定してください` };
      }
      options.pruneDays = Number(value);
      continue;
    }
    return { error: '不明なオプションがあります（値は出しません）' };
  }
  return { options };
}

/** 既定のコマンド実行（読み取りのみ。呼び出し側は systemctl の読み取り・node スクリプトだけに使う）。 */
export function defaultRunCommand(file, args, timeoutMs = COMMAND_TIMEOUT_MS) {
  return new Promise((resolvePromise) => {
    execFile(file, args, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      resolvePromise({ ok: error === null, stdout: stdout ?? '' });
    });
  });
}

/** /healthz の 1 回取得。既知の項目だけを取り出し、URL・例外メッセージは返さない。 */
export async function defaultFetchHealthz(url, timeoutMs = HEALTHZ_TIMEOUT_MS) {
  const empty = {
    reachable: false,
    httpStatus: 0,
    status: null,
    environment: null,
    commit: null,
    dbOk: null,
    authStatus: null,
    usersActive: null,
    error: null,
  };
  try {
    const response = await fetch(url, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    let body = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    const record = body !== null && typeof body === 'object' && !Array.isArray(body) ? body : {};
    const db = record.db !== null && typeof record.db === 'object' ? record.db : {};
    const auth = record.auth !== null && typeof record.auth === 'object' ? record.auth : {};
    return {
      reachable: true,
      httpStatus: Number.isInteger(response.status) ? response.status : 0,
      status: typeof record.status === 'string' ? record.status : null,
      environment: typeof record.environment === 'string' ? record.environment : null,
      commit: typeof record.commit === 'string' && SHA_PATTERN.test(record.commit) ? record.commit : null,
      dbOk: typeof db.ok === 'boolean' ? db.ok : null,
      authStatus: typeof auth.status === 'string' ? auth.status : null,
      usersActive: Number.isSafeInteger(auth.usersActive) ? auth.usersActive : null,
      error: null,
    };
  } catch (error) {
    const name = error instanceof Error ? error.name : '';
    return {
      ...empty,
      error: name === 'TimeoutError' || name === 'AbortError' ? 'タイムアウト' : '接続できません',
    };
  }
}

/** journalctl --disk-usage の出力（"… take up 453.5M in the file system."）からバイト数を取り出す。 */
export function parseJournalDiskUsage(text) {
  if (typeof text !== 'string') return null;
  const matched = /take up\s+([0-9]+(?:\.[0-9]+)?)\s*([BKMGT]?)\s+in the file system/i.exec(text);
  if (matched === null) return null;
  const value = Number(matched[1]);
  const unit = (matched[2] ?? 'B').toUpperCase();
  const exponent = unit === 'B' ? 0 : 'KMGT'.indexOf(unit) + 1;
  if (!Number.isFinite(value) || value < 0 || exponent < 0) return null;
  // systemd の表示は 1024 進（K/M/G/T）なので、同じ基数でバイトへ直す。
  return Math.round(value * 1024 ** exponent);
}

/** バイト数を人が読める形（1024 進）にする。 */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '-';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return index === 0 ? `${Math.round(value)} ${units[0]}` : `${Math.round(value * 10) / 10} ${units[index]}`;
}

/** journald の使用量を読む（システム → ユーザーの順に試す。読めない場合は available=false）。 */
async function loadJournaldUsage(run) {
  const read = async (args) => {
    const result = await run('journalctl', args);
    if (!result.ok) return null;
    const bytes = parseJournalDiskUsage(result.stdout);
    if (bytes === null) return null;
    return { bytes, human: formatBytes(bytes) };
  };
  const system = await read(['--disk-usage']);
  if (system !== null) {
    return { available: true, scope: 'system', bytes: system.bytes, human: system.human, error: null };
  }
  // 一般ユーザーでは system journal のサイズを出せないことがある（Hint だけ返る）。ユーザー journal を使う。
  const user = await read(['--user', '--disk-usage']);
  if (user !== null) {
    return { available: true, scope: 'user', bytes: user.bytes, human: user.human, error: null };
  }
  return { available: false, scope: null, bytes: null, human: null, error: '取得できません' };
}

/** 状態ディレクトリ配下の *.log の通常ファイルだけを再帰的に合計する（symlink は追わない）。 */
function scanLogFiles(root) {
  let bytes = 0;
  let files = 0;
  let errors = 0;
  const walk = (dir, depth) => {
    let names;
    try {
      names = readdirSync(dir);
    } catch {
      errors += 1;
      return;
    }
    for (const name of names) {
      const path = join(dir, name);
      let stat;
      try {
        stat = lstatSync(path);
      } catch {
        errors += 1;
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        if (depth < LOG_SCAN_MAX_DEPTH) walk(path, depth + 1);
        continue;
      }
      if (!stat.isFile() || !LOG_FILE_PATTERN.test(name)) continue;
      bytes += stat.size;
      files += 1;
    }
  };
  walk(root, 0);
  return { bytes, files, errors };
}

/** 両環境のアプリログ（*.log）の合計。ディレクトリが無ければ 0 件として扱う。 */
export function readAppLogUsage(dirs) {
  const result = { staging: null, production: null, totalBytes: 0, totalHuman: '0 B' };
  for (const environment of dirs) {
    const scan = scanLogFiles(environment.dir);
    result[environment.name] = {
      bytes: scan.bytes,
      human: formatBytes(scan.bytes),
      files: scan.files,
      error: scan.errors > 0 ? '一部を読めません' : null,
    };
  }
  result.totalBytes = result.staging.bytes + result.production.bytes;
  result.totalHuman = formatBytes(result.totalBytes);
  return result;
}

/** 状態ディレクトリ（テストは homeDir を差し替える）。 */
export function environmentDirs(homeDir = homedir()) {
  return [
    { name: 'staging', label: '~/.local/state/mirai-sf', dir: join(homeDir, '.local/state/mirai-sf') },
    { name: 'production', label: '~/.local/state/mirai-sf-prod', dir: join(homeDir, '.local/state/mirai-sf-prod') },
  ];
}

/** healthcheck.json を読む（無い・壊れているは unreadable で表す。中身は出力に流さない）。 */
export function readHealthcheck(dir, now) {
  const path = join(dir, 'healthcheck.json');
  const state = {
    exists: false,
    unreadable: null,
    ok: null,
    consecutiveFailures: null,
    healthCommit: null,
    checkedAt: null,
    ageMinutes: null,
  };
  if (!existsSync(path)) return state;
  state.exists = true;
  let data;
  try {
    data = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    state.unreadable = 'JSON として解釈できません';
    return state;
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    state.unreadable = 'JSON オブジェクトではありません';
    return state;
  }
  state.ok = typeof data.ok === 'boolean' ? data.ok : null;
  state.consecutiveFailures =
    Number.isSafeInteger(data.consecutiveFailures) && data.consecutiveFailures >= 0 ? data.consecutiveFailures : null;
  state.healthCommit = typeof data.healthCommit === 'string' && SHA_PATTERN.test(data.healthCommit) ? data.healthCommit : null;
  if (typeof data.checkedAt === 'string') {
    const parsed = Date.parse(data.checkedAt);
    if (!Number.isNaN(parsed)) {
      state.checkedAt = new Date(parsed).toISOString();
      state.ageMinutes = Math.max(0, Math.round(((now - parsed) / 60000) * 10) / 10);
    }
  }
  return state;
}

/** alerts-report --json の出力を読む（可用性24h・バックアップ・失敗 unit の定義を共有する）。 */
async function loadAlertsReport(run) {
  const result = await run(NODE_BIN, [join(HERE, 'alerts-report.mjs'), '--json']);
  if (result.stdout.trim() === '') return { ok: false, data: null };
  try {
    const data = JSON.parse(result.stdout);
    if (data === null || typeof data !== 'object') return { ok: false, data: null };
    return { ok: true, data };
  } catch {
    return { ok: false, data: null };
  }
}

/** health-snapshot --report --days 30 --judge --json の出力を読む（SLO 30 日進捗）。 */
async function loadSloProgress(run) {
  const result = await run(NODE_BIN, [
    join(HERE, 'health-snapshot.mjs'),
    '--report',
    '--days',
    String(SLO_REQUIRED_DAYS),
    '--judge',
    '--json',
  ]);
  if (result.stdout.trim() === '') return { ok: false, data: null };
  try {
    const data = JSON.parse(result.stdout);
    if (data === null || typeof data !== 'object') return { ok: false, data: null };
    return { ok: true, data };
  } catch {
    return { ok: false, data: null };
  }
}

/** systemd の usec タイムスタンプ（JSON）を ISO にする。無効なら null。 */
function usecToIso(value) {
  if (!Number.isSafeInteger(value) || value <= 0) return null;
  const ms = Math.floor(value / 1000);
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return new Date(ms).toISOString();
}

/** systemctl --user list-timers --all --output=json から mirai-sf 系だけを要約する。 */
async function loadTimers(run) {
  const result = await run('systemctl', ['--user', 'list-timers', '--all', '--no-pager', '--output=json']);
  if (!result.ok) return { available: false, items: [], error: '取得できません' };
  let array;
  try {
    array = JSON.parse(result.stdout);
  } catch {
    return { available: false, items: [], error: 'JSON として解釈できません' };
  }
  if (!Array.isArray(array)) return { available: false, items: [], error: '想定外の形式です' };
  const items = [];
  for (const entry of array) {
    if (entry === null || typeof entry !== 'object') continue;
    if (typeof entry.unit !== 'string' || !entry.unit.startsWith('mirai-sf') || !entry.unit.endsWith('.timer')) continue;
    items.push({
      unit: entry.unit,
      activates: typeof entry.activates === 'string' && UNIT_PATTERN.test(entry.activates) ? entry.activates : null,
      nextAt: usecToIso(entry.next),
      lastAt: usecToIso(entry.last),
    });
  }
  items.sort((a, b) => a.unit.localeCompare(b.unit));
  return { available: true, items, error: null };
}

/** systemctl --user show <units> から Result・ExecMainStatus・最終実行を読む。 */
async function loadMajorUnits(run) {
  const units = MAJOR_UNITS.map((entry) => entry.unit);
  const result = await run('systemctl', [
    '--user',
    'show',
    ...units,
    '-p',
    'Id',
    '-p',
    'Result',
    '-p',
    'ExecMainStatus',
    '-p',
    'ExecMainExitTimestamp',
    '-p',
    'ActiveEnterTimestamp',
    '--no-pager',
  ]);
  if (!result.ok) return { available: false, items: [], error: '取得できません' };
  const propsById = new Map();
  for (const block of result.stdout.split(/\n\s*\n/)) {
    const props = {};
    for (const line of block.split('\n')) {
      const index = line.indexOf('=');
      if (index > 0) props[line.slice(0, index)] = line.slice(index + 1);
    }
    if (typeof props.Id === 'string' && props.Id !== '') propsById.set(props.Id, props);
  }
  const items = MAJOR_UNITS.map((entry) => {
    const props = propsById.get(entry.unit) ?? {};
    const lastRun = (props.ExecMainExitTimestamp || props.ActiveEnterTimestamp || '').trim();
    return {
      unit: entry.unit,
      label: entry.label,
      result: typeof props.Result === 'string' && props.Result !== '' ? props.Result : null,
      execMainStatus: typeof props.ExecMainStatus === 'string' && props.ExecMainStatus !== '' ? props.ExecMainStatus : null,
      lastRun: lastRun === '' ? null : lastRun,
    };
  });
  return { available: true, items, error: null };
}

/** security-audit（GitHub Actions）の cron から次回 UTC 時刻を計算する（単純な週次 cron のみ）。 */
function nextWeeklyFromCron(cron, now) {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const [minuteText, hourText, dayOfMonth, month, dayOfWeek] = parts;
  if (dayOfMonth !== '*' || month !== '*') return null;
  if (!/^\d{1,2}$/.test(minuteText) || !/^\d{1,2}$/.test(hourText) || !/^\d$/.test(dayOfWeek)) return null;
  const minute = Number(minuteText);
  const hour = Number(hourText);
  const weekday = Number(dayOfWeek);
  if (minute > 59 || hour > 23 || weekday > 6) return null;
  const base = new Date(now);
  const candidate = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate(), hour, minute, 0, 0));
  for (let guard = 0; guard < 14; guard += 1) {
    if (candidate.getUTCDay() === weekday && candidate.getTime() > now) return candidate.toISOString();
    candidate.setUTCDate(candidate.getUTCDate() + 1);
  }
  return null;
}

/** 次回の予定（監査アーカイブ・復元訓練は timer、security-audit は workflow の cron）。 */
export function buildUpcoming(timers, now) {
  const pick = (predicate) =>
    timers.items.filter((entry) => predicate(entry.unit)).map((entry) => ({ unit: entry.unit, nextAt: entry.nextAt }));
  const securityAudit = {
    source: 'github-actions',
    workflow: '.github/workflows/security-audit.yml',
    schedule: null,
    nextAt: null,
    note: null,
  };
  let text = null;
  try {
    text = readFileSync(join(REPO_ROOT, '.github/workflows/security-audit.yml'), 'utf8');
  } catch {
    securityAudit.note = 'workflow ファイルが見つからないため次回日時は不明';
  }
  if (text !== null) {
    const matched = /cron:\s*['"]([^'"]+)['"]/.exec(text);
    if (matched === null) {
      securityAudit.note = 'cron が無いため次回日時は不明';
    } else {
      const cron = matched[1].trim();
      securityAudit.schedule = `GitHub Actions（cron: ${cron}）`;
      securityAudit.nextAt = nextWeeklyFromCron(cron, now);
      if (securityAudit.nextAt === null) securityAudit.note = 'cron を解釈できないため次回日時は不明';
    }
  }
  return {
    auditArchive: pick((unit) => /^mirai-sf(-prod)?-audit-archive\.timer$/.test(unit)),
    restoreDrill: pick((unit) => /^mirai-sf(-prod)?-(restore|rto)-drill\.timer$/.test(unit)),
    securityAudit,
  };
}

/** JST の日付キー（YYYY-MM-DD）。保存ファイル名に使う。 */
function jstDateKey(now) {
  const date = new Date(now + JST_OFFSET_MS);
  const pad = (number) => String(number).padStart(2, '0');
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

/** JST の「今日」の 00:00 に相当する UTC ミリ秒。 */
function jstDayStart(now) {
  const date = new Date(now + JST_OFFSET_MS);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()) - JST_OFFSET_MS;
}

/** 保存先ディレクトリ（MIRAI_SF_DASHBOARD_DIR があればそれ。無ければ ~/.local/state/mirai-sf/dashboard）。 */
export function dashboardDirectory(options = {}) {
  const env = options.env ?? process.env;
  const override = env.MIRAI_SF_DASHBOARD_DIR;
  if (typeof override === 'string' && override !== '') return override;
  return join(options.homeDir ?? homedir(), '.local/state/mirai-sf/dashboard');
}

/**
 * ダッシュボードの JSON を 1 ファイルへ保存する（ディレクトリ 0700・ファイル 0600・一時ファイル→rename）。
 * 同じ日付のファイルは上書きする。失敗は例外（呼び出し側が exit 1 にする）。
 */
export function writeDashboardReport(report, dir, now) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dirStat = lstatSync(dir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) throw new Error('保存先がディレクトリではありません');
  chmodSync(dir, 0o700);
  const file = `${jstDateKey(now)}.json`;
  const path = join(dir, file);
  const temporary = join(dir, `.${file}.tmp.${process.pid}`);
  try {
    writeFileSync(temporary, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
    chmodSync(temporary, 0o600);
    renameSync(temporary, path);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      // 一時ファイルが無い・消せない場合は無視（元の失敗を返す）
    }
    throw error;
  }
  return file;
}

/**
 * 保存先の YYYY-MM-DD.json の通常ファイルだけを、pruneDays 日より古いものに限って削除する。
 * シンボリックリンク・別名・サブディレクトリは対象外。削除の失敗は errors に数える。
 */
export function pruneDashboardReports(dir, pruneDays, now, options = {}) {
  const result = { scanned: 0, deleted: 0, errors: 0 };
  if (!Number.isSafeInteger(pruneDays) || pruneDays <= 0) return result;
  let dirStat;
  try {
    dirStat = lstatSync(dir);
  } catch (error) {
    if (error && error.code === 'ENOENT') return result;
    result.errors += 1;
    return result;
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    result.errors += 1;
    return result;
  }
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    result.errors += 1;
    return result;
  }
  const unlink = options.unlink ?? unlinkSync;
  const today = jstDayStart(now);
  for (const name of names) {
    const matched = DASHBOARD_FILE_PATTERN.exec(name);
    if (matched === null) continue;
    const year = Number(matched[1]);
    const month = Number(matched[2]);
    const day = Number(matched[3]);
    const fileStart = Date.UTC(year, month - 1, day) - JST_OFFSET_MS;
    const check = new Date(fileStart + JST_OFFSET_MS);
    // 実在する日付だけ（2026-02-31 のようなファイル名は対象外）
    if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) continue;
    let stat;
    try {
      stat = lstatSync(join(dir, name));
    } catch {
      result.errors += 1;
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) continue;
    result.scanned += 1;
    const ageDays = Math.round((today - fileStart) / DAY_MS);
    if (ageDays <= pruneDays) continue;
    try {
      unlink(join(dir, name));
      result.deleted += 1;
    } catch {
      result.errors += 1;
    }
  }
  return result;
}

/**
 * --write / --prune-days の後処理。保存と削除は独立に試し、どちらかが失敗したら ok=false。
 * 戻り値にパス（ディレクトリ）は含めるが、表示には使わない（runbook の固定表現だけを出す）。
 */
export function maintainDashboard(report, options = {}) {
  const now = options.now ?? Date.now();
  const dir = options.dir ?? dashboardDirectory(options);
  const pruneDays = options.pruneDays ?? 0;
  const result = { ok: true, dir, file: null, deleted: 0, errors: [] };
  if (options.write === true) {
    try {
      result.file = writeDashboardReport(report, dir, now);
    } catch {
      result.ok = false;
      result.errors.push('save');
    }
  }
  if (Number.isSafeInteger(pruneDays) && pruneDays > 0) {
    const pruned = pruneDashboardReports(dir, pruneDays, now, options);
    result.deleted = pruned.deleted;
    if (pruned.errors > 0) {
      result.ok = false;
      result.errors.push('prune');
    }
  }
  return result;
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

/** ダッシュボードのデータを集める（読取りのみ。コマンド実行と healthz 取得は注入可能）。 */
export async function buildDashboard(options = {}) {
  const now = options.now ?? Date.now();
  const run = options.runCommand ?? defaultRunCommand;
  const fetchHealthz = options.fetchHealthz ?? defaultFetchHealthz;
  const dirs = environmentDirs(options.homeDir ?? homedir());
  const warnings = [];

  const [alerts, snapshot, timers, majorUnits, journald] = await Promise.all([
    loadAlertsReport(run),
    loadSloProgress(run),
    loadTimers(run),
    loadMajorUnits(run),
    loadJournaldUsage(run),
  ]);
  const appLogs = readAppLogUsage(dirs);

  const healthz = {};
  for (const environment of dirs) {
    try {
      healthz[environment.name] = await fetchHealthz(HEALTHZ_URLS[environment.name]);
    } catch {
      healthz[environment.name] = {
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
    }
    if (healthz[environment.name].reachable !== true) {
      warnings.push(`${environment.name}: /healthz を取得できません（${healthz[environment.name].error}）`);
    }
  }

  const healthcheck = {};
  for (const environment of dirs) {
    healthcheck[environment.name] = readHealthcheck(environment.dir, now);
    if (healthcheck[environment.name].unreadable !== null) {
      warnings.push(`${environment.name}: healthcheck.json を読めません（${healthcheck[environment.name].unreadable}）`);
    }
  }

  if (!alerts.ok) warnings.push('alerts-report を実行できないため、可用性24h・バックアップ・失敗 unit を表示できません');
  if (!snapshot.ok) warnings.push('health-snapshot --judge を実行できないため、SLO 30 日進捗を表示できません');
  if (!timers.available) warnings.push(`timer 一覧を取得できません（${timers.error}）`);
  if (!majorUnits.available) warnings.push(`主要 unit の結果を取得できません（${majorUnits.error}）`);
  if (!journald.available) warnings.push('journald の使用量を取得できません');
  for (const environment of dirs) {
    if (appLogs[environment.name].error !== null) {
      warnings.push(`${environment.name}: アプリログの一部を読めません（${appLogs[environment.name].error}）`);
    }
  }

  const availability24h = { available: alerts.ok, staging: null, production: null };
  const backups = { available: alerts.ok, staging: null, production: null };
  const failedUnits = { available: false, count: 0, units: [] };
  if (alerts.ok) {
    for (const environment of dirs) {
      const availability = alerts.data.availability24h?.[environment.name] ?? null;
      availability24h[environment.name] =
        availability === null
          ? null
          : {
              samples: availability.samples ?? 0,
              successes: availability.successes ?? 0,
              successRatePercent:
                availability.successRate === null || availability.successRate === undefined
                  ? null
                  : round2(availability.successRate * 100),
              maxConsecutiveFailures: availability.maxConsecutiveFailures ?? 0,
              invalidLines: availability.invalidLines ?? 0,
            };
      const backup = alerts.data.backups?.[environment.name] ?? null;
      backups[environment.name] =
        backup === null
          ? null
          : {
              exists: backup.exists === true,
              latestAt: typeof backup.latestAt === 'string' ? backup.latestAt : null,
              ageMinutes: Number.isFinite(backup.ageMinutes) ? backup.ageMinutes : null,
              unreadable: typeof backup.unreadable === 'string' ? backup.unreadable : null,
            };
    }
    const systemd = alerts.data.systemd;
    if (systemd !== null && typeof systemd === 'object' && systemd.available === true) {
      failedUnits.available = true;
      failedUnits.units = Array.isArray(systemd.units) ? systemd.units.filter((unit) => typeof unit === 'string') : [];
      failedUnits.count = failedUnits.units.length;
    } else {
      warnings.push('失敗 unit の一覧を取得できません（alerts-report の systemctl）');
    }
  }

  const sloProgress = { available: snapshot.ok, requiredDays: SLO_REQUIRED_DAYS, staging: null, production: null };
  if (snapshot.ok) {
    for (const environment of dirs) {
      const judged = snapshot.data.judge?.environments?.[environment.name] ?? null;
      const summary = snapshot.data.environments?.[environment.name] ?? null;
      if (judged === null) {
        sloProgress[environment.name] = null;
        continue;
      }
      const days = Number.isSafeInteger(judged.distinctDates) ? judged.distinctDates : 0;
      sloProgress[environment.name] = {
        daysWithSamples: days,
        requiredDays: SLO_REQUIRED_DAYS,
        remainingDays: Math.max(0, SLO_REQUIRED_DAYS - days),
        spanDays: Number.isFinite(judged.spanDays) ? judged.spanDays : null,
        judgement: typeof judged.judgement === 'string' ? judged.judgement : 'insufficient',
        successRatePercent: Number.isFinite(summary?.successRatePercent) ? summary.successRatePercent : null,
      };
    }
  }

  const report = {
    version: 1,
    tool: TOOL,
    generatedAt: new Date(now).toISOString(),
    healthz,
    healthcheck,
    availability24h,
    sloProgress,
    backups,
    timers: { available: timers.available, count: timers.items.length, items: timers.items, error: timers.error },
    failedUnits,
    majorUnits: { available: majorUnits.available, items: majorUnits.items },
    upcoming: buildUpcoming(timers, now),
    journald,
    appLogs,
    warnings,
  };
  return report;
}

function show(value) {
  return value === null || value === undefined ? '-' : String(value);
}

/** ISO を JST の "YYYY-MM-DD HH:mm" にする（表示用）。 */
function formatJst(value) {
  if (typeof value !== 'string') return '-';
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return '-';
  const jst = new Date(ms + JST_OFFSET_MS);
  const pad = (number) => String(number).padStart(2, '0');
  return `${jst.getUTCFullYear()}-${pad(jst.getUTCMonth() + 1)}-${pad(jst.getUTCDate())} ${pad(jst.getUTCHours())}:${pad(jst.getUTCMinutes())} JST`;
}

/** テキスト（1 画面）に整形する（純関数）。 */
export function formatDashboard(report) {
  const lines = [];
  lines.push('# Mirai SF 運用ダッシュボード（読取り専用）');
  lines.push(`生成        : ${report.generatedAt}`);
  lines.push('');
  lines.push('## 外形（/healthz）');
  for (const name of ['staging', 'production']) {
    const entry = report.healthz[name];
    if (entry?.reachable !== true) {
      lines.push(`${name.padEnd(11)}: 取得できません（${show(entry?.error)}）`);
      continue;
    }
    lines.push(
      `${name.padEnd(11)}: status=${show(entry.status)} commit=${entry.commit === null ? '-' : entry.commit.slice(0, 8)} db.ok=${show(entry.dbOk)} auth=${show(entry.authStatus)} usersActive=${show(entry.usersActive)}`,
    );
  }

  lines.push('');
  lines.push('## healthcheck（5 分間隔）');
  for (const name of ['staging', 'production']) {
    const entry = report.healthcheck[name];
    if (entry.unreadable !== null) {
      lines.push(`${name.padEnd(11)}: 読めません（${entry.unreadable}）`);
      continue;
    }
    if (!entry.exists) {
      lines.push(`${name.padEnd(11)}: 状態ファイルなし`);
      continue;
    }
    lines.push(
      `${name.padEnd(11)}: ok=${show(entry.ok)} 連続失敗=${show(entry.consecutiveFailures)} healthCommit=${entry.healthCommit === null ? '-' : entry.healthCommit.slice(0, 8)}（${show(entry.ageMinutes)} 分前）`,
    );
  }

  lines.push('');
  lines.push('## 可用性（直近24時間）');
  for (const name of ['staging', 'production']) {
    const entry = report.availability24h[name];
    if (entry === null) {
      lines.push(`${name.padEnd(11)}: 取得できません`);
      continue;
    }
    lines.push(
      `${name.padEnd(11)}: サンプル ${entry.samples} / 成功 ${entry.successes}（${show(entry.successRatePercent)}%）連続失敗最大 ${entry.maxConsecutiveFailures}`,
    );
  }

  lines.push('');
  lines.push(`## SLO 30日進捗（日付数/${report.sloProgress.requiredDays}）`);
  for (const name of ['staging', 'production']) {
    const entry = report.sloProgress[name];
    if (entry === null) {
      lines.push(`${name.padEnd(11)}: 取得できません`);
      continue;
    }
    const suffix =
      entry.judgement === 'pass' || entry.judgement === 'fail'
        ? `（参考: ${entry.judgement} 成功率 ${show(entry.successRatePercent)}%）`
        : '（30日未満のため判定なし）';
    lines.push(`${name.padEnd(11)}: ${entry.daysWithSamples}/${entry.requiredDays} 日・残り ${entry.remainingDays} 日${suffix}`);
  }

  lines.push('');
  lines.push('## バックアップ鮮度');
  for (const name of ['staging', 'production']) {
    const entry = report.backups[name];
    if (entry === null) {
      lines.push(`${name.padEnd(11)}: 取得できません`);
      continue;
    }
    if (entry.unreadable !== null) {
      lines.push(`${name.padEnd(11)}: 読めません（${entry.unreadable}）`);
      continue;
    }
    if (!entry.exists || entry.latestAt === null) {
      lines.push(`${name.padEnd(11)}: 記録なし`);
      continue;
    }
    lines.push(`${name.padEnd(11)}: 最新 ${entry.latestAt}（${show(entry.ageMinutes)} 分前）`);
  }

  lines.push('');
  lines.push('## ログ使用量');
  if (report.journald.available) {
    const scope = report.journald.scope === 'user' ? 'ユーザー journal' : 'システム journal';
    lines.push(`journald    : ${report.journald.human}（${scope}）`);
  } else {
    lines.push('journald    : 取得できません');
  }
  lines.push(
    `アプリログ  : staging ${report.appLogs.staging.human}（${report.appLogs.staging.files} 件）/ 本番 ${report.appLogs.production.human}（${report.appLogs.production.files} 件）合計 ${report.appLogs.totalHuman}`,
  );

  lines.push('');
  lines.push('## timer・失敗 unit');
  lines.push(
    `mirai-sf 系 timer: ${report.timers.count} 件${report.timers.available ? '' : `（取得できません: ${show(report.timers.error)}）`}`,
  );
  for (const timer of report.timers.items) {
    lines.push(`  ${timer.unit}: 次回 ${formatJst(timer.nextAt)} / 最終 ${formatJst(timer.lastAt)}`);
  }
  lines.push(
    report.failedUnits.available
      ? `失敗 unit: ${report.failedUnits.count} 件${report.failedUnits.units.length > 0 ? `（${report.failedUnits.units.join(' / ')}）` : ''}`
      : '失敗 unit: 取得できません',
  );

  lines.push('');
  lines.push('## 主要 unit の最近の結果');
  if (!report.majorUnits.available) {
    lines.push('  取得できません');
  } else {
    for (const entry of report.majorUnits.items) {
      lines.push(
        `  ${entry.label.padEnd(26)}: Result=${show(entry.result)} ExecMainStatus=${show(entry.execMainStatus)} 最終=${show(entry.lastRun)}`,
      );
    }
  }

  lines.push('');
  lines.push('## 次回の予定');
  const upcomingLine = (label, entries) => {
    if (entries.length === 0) {
      lines.push(`${label}: 次回時刻を取得できません`);
      return;
    }
    lines.push(
      `${label}: ${entries.map((entry) => `${entry.unit.replace(/^mirai-sf-/, '').replace(/\.timer$/, '')} ${formatJst(entry.nextAt)}`).join(' / ')}`,
    );
  };
  upcomingLine('監査アーカイブ', report.upcoming.auditArchive);
  upcomingLine('復元訓練', report.upcoming.restoreDrill);
  const securityAudit = report.upcoming.securityAudit;
  lines.push(
    `security-audit: ${securityAudit.schedule ?? '不明'} 次回 ${formatJst(securityAudit.nextAt)}${securityAudit.note === null ? '' : `（${securityAudit.note}）`}`,
  );

  if (report.warnings.length > 0) {
    lines.push('');
    lines.push('## 参考（取得できなかったもの）');
    for (const warning of report.warnings) lines.push(`  - ${warning}`);
  }
  return lines.join('\n');
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log(USAGE);
    return 0;
  }
  if (parsed.error) {
    console.error(`ops-dashboard: ${parsed.error}`);
    console.error(USAGE);
    return 2;
  }
  const now = Date.now();
  const report = await buildDashboard({ now });
  if (parsed.options.json) console.log(JSON.stringify(report, null, 2));
  else console.log(formatDashboard(report));

  if (parsed.options.write || parsed.options.pruneDays > 0) {
    const maintenance = maintainDashboard(report, {
      now,
      write: parsed.options.write,
      pruneDays: parsed.options.pruneDays,
    });
    if (parsed.options.write) {
      if (maintenance.file !== null) console.error(`ops-dashboard: 保存しました（dashboard/${maintenance.file}）`);
      else console.error('ops-dashboard: ダッシュボードの保存に失敗しました（パスは出しません）');
    }
    if (parsed.options.pruneDays > 0) {
      console.error(
        `ops-dashboard: ${parsed.options.pruneDays} 日より古いダッシュボードを ${maintenance.deleted} 件削除しました`,
      );
    }
    if (!maintenance.ok) return 1;
  }
  return 0;
}

process.exitCode = await main().catch(() => {
  console.error('ops-dashboard: 想定外の失敗で表示できませんでした（詳細は表示しません）');
  return 1;
});
