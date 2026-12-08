#!/usr/bin/env node
/**
 * 失敗監視のダイジェスト（読取り専用・依存なし）。
 *
 * 目的（S6）: 失敗が「どこに・いつ・何件」残っているかを、人が 1 コマンドで確認できるようにする。
 * 通知は未実装（docs/production/07-slo-and-measurement.md §5）なので、まずは記録を集めて出す。
 *
 * 読むもの（すべて読取り。サービス・unit・timer・DB・Cloudflare・設定ファイルには触れない）:
 *   (a) ~/.local/state/mirai-sf/alerts.jsonl と ~/.local/state/mirai-sf-prod/alerts.jsonl
 *       （mirai-sf-onfailure@.service が書く {"at","unit","result"} の 1 行 JSON。無ければ 0 件）
 *   (b) `systemctl --user --failed --no-legend` の出力から、mirai-sf で始まる unit だけ
 *   (c) 各環境の healthcheck.json（ok / consecutiveFailures / totalFailures / lastFailureAt / checkedAt）
 *   (d) 各環境の secops.json（checkedAt / ok。秘密スキャン・依存監査の定期チェックの記録）
 *   (e) 各環境の availability/YYYY-MM.jsonl（health-snapshot が追記する可用性の記録）。
 *       直近 24 時間のサンプル数・成功率・連続失敗の最大を出す（成功の定義は health-snapshot と同じ）。
 *   (f) 各環境の backups/ 直下の最新 *.dump（バックアップ鮮度。最終 dump の経過分）。
 *       (e)(f) は参考情報で、既存の判定（alerts/systemd/healthcheck/secops）と終了コードは変えない。
 *
 * --days N（既定 7）は「実行時刻から N 日遡る」期間。アラートの件数・最終時刻はこの期間で数える。
 * --json は JSON だけを stdout へ出す。--write を付けたときだけ、同じ内容の JSON を
 * ~/.local/state/mirai-sf/alerts-report.json（0600。ディレクトリは 0700）へ書く（既定は標準出力のみ）。
 *
 * 出力しないもの: アラート行・healthcheck.json・secops.json の中身（失敗理由の本文・URL・
 * メールアドレス・クエリ付き URL など）。unit 名・結果コード・件数・時刻だけを、形を検証してから出す。
 * 状態ファイルのフルパスも出さない（`~/.local/state/...` の固定表現だけ）。
 *
 * fail-closed: 次のものは「検証不能」として扱い、終了コード 0（異常なし）にしない。
 *   - alerts.jsonl が通常ファイルでない（シンボリックリンクは追跡しない）・読めない・大きすぎる
 *   - alerts.jsonl に JSON として解釈できない行・時刻や unit 名が不正な行がある
 *   - healthcheck.json / secops.json が通常ファイルでない・読めない・JSON として解釈できない
 *   - `systemctl --user --failed` を実行できない（失敗 unit を確認できない）
 * ファイルが「無い」ことは異常にしない（未設定・新規環境を失敗と混同しない）。
 *
 * 使い方:
 *   node scripts/ops/alerts-report.mjs [--days N] [--json] [--write]
 *
 * 終了コード:
 *   0 = 異常なし（期間内のアラートなし・失敗 unit なし・状態ファイルはすべて読めた）
 *   1 = 失敗アラートあり、失敗中の unit あり、または検証できないものがある
 *   2 = 引数不正
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  ALERTS_MAX_BYTES,
  DAY_MS,
  JSON_MAX_BYTES,
  MAX_DAYS,
  MINUTE_MS,
  iso,
  isoOrNull,
  nonNegativeInt,
  parseStrictIso,
  safeToken,
} from './lib/observe/common.mjs';

const EXIT_USAGE = 2;
const UNIT_PATTERN = /^[A-Za-z0-9@._:-]{1,256}$/;
const RESULT_PATTERN = /^[a-z-]{1,40}$/;
const MAX_LINE_CHARS = 4096;
const MAX_ALERT_LINES = 200_000;
const MAX_UNITS_LISTED = 50;
const REPORT_FILE = 'alerts-report.json';

// 直近 24 時間の可用性（health-snapshot.mjs が追記する availability/YYYY-MM.jsonl を読む）。
const AVAILABILITY_DIR = 'availability';
const AVAILABILITY_HOURS = 24;
const AVAILABILITY_WINDOW_MS = AVAILABILITY_HOURS * 60 * MINUTE_MS;
const AVAILABILITY_MAX_BYTES = 16 * 1024 * 1024;
const AVAILABILITY_MAX_LINE_CHARS = 4096;
const AVAILABILITY_ENV_PATTERN = /^[a-z][a-z0-9-]{1,30}$/;
const AVAILABILITY_APP_STATUS_PATTERN = /^[a-z][a-z0-9-]{0,20}$/;
const AVAILABILITY_COMMIT_PATTERN = /^[0-9a-f]{7,40}$/;
const AVAILABILITY_ERROR_PATTERN = /^[A-Za-z0-9_-]{1,40}$/;
const AVAILABILITY_SUCCESS_DEFINITION = 'HTTP 200 かつ appStatus=ok かつ dbOk≠false';

// バックアップ鮮度（backups/ 直下の最新 *.dump の経過分）。
const BACKUP_DIR = 'backups';
const BACKUP_TIMESTAMP_PATTERN = /-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z\.dump$/;

const ENVIRONMENTS = [
  { name: 'staging', label: '~/.local/state/mirai-sf', dir: join(homedir(), '.local/state/mirai-sf') },
  { name: 'production', label: '~/.local/state/mirai-sf-prod', dir: join(homedir(), '.local/state/mirai-sf-prod') },
];

const USAGE = `使い方: node scripts/ops/alerts-report.mjs [--days N] [--json] [--write]
  --days   直近 N 日を対象にする（既定 7、1〜${MAX_DAYS}）
  --json   JSON だけを stdout へ出す
  --write  結果の JSON を ~/.local/state/mirai-sf/${REPORT_FILE} へも書く（既定は標準出力のみ）
終了コード: 0=異常なし / 1=失敗アラートあり・または検証できないものがある / 2=引数不正`;

/** 引数を解析する。値は検証し、不正値は文言に出さない。 */
function parseArgs(argv, now) {
  const options = { days: 7, json: false, write: false };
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
    if (arg === '--days') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) return { error: '--days に値がありません' };
      index += 1;
      if (!/^[1-9][0-9]{0,3}$/.test(value) || Number(value) > MAX_DAYS) {
        return { error: `--days は 1〜${MAX_DAYS} の整数で指定してください（値は出しません）` };
      }
      options.days = Number(value);
      continue;
    }
    return { error: '不明なオプションがあります（値は出しません）' };
  }
  const until = now;
  const start = until - options.days * DAY_MS;
  return { options: { ...options, start, until } };
}

/**
 * alerts.jsonl を読む。1 行 1 JSON（{"at","unit","result"}）。
 * 返す値に生の行は含めない（件数・時刻・検証済みの unit 名だけ）。
 */
function readAlerts(path, start, until) {
  const state = {
    exists: false,
    total: 0,
    inWindow: 0,
    outsideWindow: 0,
    invalidLines: 0,
    lastAt: null,
    lastAtAny: null,
    byUnit: [],
    byUnitTruncated: false,
    unreadable: null,
  };
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if (error && error.code === 'ENOENT') return state;
    state.unreadable = '状態ファイルの状態を取得できません';
    return state;
  }
  state.exists = true;
  if (stat.isSymbolicLink() || !stat.isFile()) {
    state.unreadable = '通常ファイルではありません（シンボリックリンク等は不可）';
    return state;
  }
  if (stat.size > ALERTS_MAX_BYTES) {
    state.unreadable = `大きすぎます（上限 ${ALERTS_MAX_BYTES / (1024 * 1024)} MiB）`;
    return state;
  }
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    state.unreadable = '状態ファイルを読めません';
    return state;
  }

  const units = new Map();
  let lineCount = 0;
  for (const rawLine of text.split('\n')) {
    if (rawLine === '') continue;
    lineCount += 1;
    if (lineCount > MAX_ALERT_LINES) {
      state.unreadable = `行数が多すぎます（上限 ${MAX_ALERT_LINES} 行）`;
      return state;
    }
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.length > MAX_LINE_CHARS) {
      state.invalidLines += 1;
      continue;
    }
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      state.invalidLines += 1;
      continue;
    }
    if (record === null || typeof record !== 'object' || Array.isArray(record)) {
      state.invalidLines += 1;
      continue;
    }
    const at = parseStrictIso(record.at);
    const unit = safeToken(record.unit, UNIT_PATTERN);
    if (at === null || unit === null) {
      state.invalidLines += 1;
      continue;
    }
    const result = safeToken(record.result, RESULT_PATTERN) ?? 'unknown';
    const atIso = iso(at);
    state.total += 1;
    if (state.lastAtAny === null || atIso > state.lastAtAny) state.lastAtAny = atIso;
    if (at < start || at > until) {
      state.outsideWindow += 1;
      continue;
    }
    state.inWindow += 1;
    if (state.lastAt === null || atIso > state.lastAt) state.lastAt = atIso;
    const entry = units.get(unit) ?? { unit, count: 0, lastAt: null, results: {} };
    entry.count += 1;
    if (entry.lastAt === null || atIso > entry.lastAt) entry.lastAt = atIso;
    entry.results[result] = (entry.results[result] ?? 0) + 1;
    units.set(unit, entry);
  }

  const sorted = [...units.values()].sort((a, b) => b.count - a.count || a.unit.localeCompare(b.unit));
  state.byUnit = sorted.slice(0, MAX_UNITS_LISTED);
  state.byUnitTruncated = sorted.length > MAX_UNITS_LISTED;
  return state;
}

/** JSON の状態ファイル（healthcheck.json / secops.json）を読む。中身は返さず、読めたかだけを返す。 */
function readJsonState(path) {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if (error && error.code === 'ENOENT') return { exists: false, unreadable: null, data: null };
    return { exists: false, unreadable: '状態ファイルの状態を取得できません', data: null };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return { exists: true, unreadable: '通常ファイルではありません（シンボリックリンク等は不可）', data: null };
  }
  if (stat.size === 0 || stat.size > JSON_MAX_BYTES) {
    return { exists: true, unreadable: 'サイズが想定外です', data: null };
  }
  let data;
  try {
    data = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return { exists: true, unreadable: 'JSON として解釈できません', data: null };
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    return { exists: true, unreadable: 'JSON オブジェクトではありません', data: null };
  }
  return { exists: true, unreadable: null, data };
}

/** 各環境の healthcheck.json（監視の記録）。判定には使わず、ダイジェストに併記する。 */
function readHealthcheck(dir) {
  const raw = readJsonState(join(dir, 'healthcheck.json'));
  const state = {
    exists: raw.exists,
    unreadable: raw.unreadable,
    ok: null,
    consecutiveFailures: null,
    totalFailures: null,
    lastFailureAt: null,
    checkedAt: null,
  };
  if (raw.data === null) return state;
  const data = raw.data;
  if (typeof data.ok === 'boolean') state.ok = data.ok;
  state.consecutiveFailures = nonNegativeInt(data.consecutiveFailures);
  state.totalFailures = nonNegativeInt(data.totalFailures);
  state.lastFailureAt = isoOrNull(data.lastFailureAt);
  state.checkedAt = isoOrNull(data.checkedAt);
  return state;
}

/** 各環境の secops.json（秘密スキャン・依存監査の定期チェック）。 */
function readSecops(dir) {
  const raw = readJsonState(join(dir, 'secops.json'));
  const state = { exists: raw.exists, unreadable: raw.unreadable, ok: null, checkedAt: null };
  if (raw.data === null) return state;
  if (typeof raw.data.ok === 'boolean') state.ok = raw.data.ok;
  state.checkedAt = isoOrNull(raw.data.checkedAt);
  return state;
}

/** start〜until に含まれる UTC の月キー（YYYY-MM）を古い順に返す（availability のファイル名）。 */
function monthKeysBetween(start, until) {
  const keys = [];
  const first = new Date(start);
  let year = first.getUTCFullYear();
  let monthIndex = first.getUTCMonth();
  const last = new Date(until);
  while (year < last.getUTCFullYear() || (year === last.getUTCFullYear() && monthIndex <= last.getUTCMonth())) {
    keys.push(`${year}-${String(monthIndex + 1).padStart(2, '0')}`);
    monthIndex += 1;
    if (monthIndex === 12) {
      monthIndex = 0;
      year += 1;
    }
    if (keys.length > 480) break;
  }
  return keys;
}

/**
 * availability の 1 行（health-snapshot が書く JSON）を検証して返す。
 * 1 つでも検証できない値があれば null（行ごと不正として数える）。中身は出力に流さない。
 */
function parseAvailabilityRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const atMs = parseStrictIso(value.at);
  const env = safeToken(value.env, AVAILABILITY_ENV_PATTERN);
  if (atMs === null || env === null) return null;
  let httpStatus = null;
  if (value.httpStatus !== null) {
    if (!Number.isInteger(value.httpStatus) || value.httpStatus < 100 || value.httpStatus > 599) return null;
    httpStatus = value.httpStatus;
  }
  if (nonNegativeInt(value.ms) === null) return null;
  let appStatus = null;
  if (value.appStatus !== null) {
    appStatus = safeToken(value.appStatus, AVAILABILITY_APP_STATUS_PATTERN);
    if (appStatus === null) return null;
  }
  let commit = null;
  if (value.commit !== null) {
    commit = safeToken(value.commit, AVAILABILITY_COMMIT_PATTERN);
    if (commit === null) return null;
  }
  let dbOk = null;
  if (value.dbOk !== null) {
    if (typeof value.dbOk !== 'boolean') return null;
    dbOk = value.dbOk;
  }
  let error = null;
  if (value.error !== null) {
    error = safeToken(value.error, AVAILABILITY_ERROR_PATTERN);
    if (error === null) return null;
  }
  return { at: iso(atMs), atMs, env, httpStatus, commit, dbOk, appStatus, error };
}

/** 直近 24 時間の可用性の記録を 1 環境分読む（読取りのみ。シンボリックリンクは追跡しない）。 */
function readAvailability24h(target, start, until) {
  const dir = join(target.dir, AVAILABILITY_DIR);
  const state = {
    label: `${target.label}/${AVAILABILITY_DIR}`,
    files: { read: 0, missing: 0, unreadable: 0 },
    invalidLines: 0,
    outsideWindow: 0,
    unreadable: [],
    records: [],
  };
  for (const month of monthKeysBetween(start, until)) {
    const file = join(dir, `${month}.jsonl`);
    let stat;
    try {
      stat = lstatSync(file);
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        state.files.missing += 1;
        continue;
      }
      state.files.unreadable += 1;
      state.unreadable.push('ファイルの状態を取得できません');
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      state.files.unreadable += 1;
      state.unreadable.push('通常ファイルではありません（シンボリックリンク等は不可）');
      continue;
    }
    if (stat.size > AVAILABILITY_MAX_BYTES) {
      state.files.unreadable += 1;
      state.unreadable.push(`大きすぎます（上限 ${AVAILABILITY_MAX_BYTES / (1024 * 1024)} MiB）`);
      continue;
    }
    let text;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      state.files.unreadable += 1;
      state.unreadable.push('ファイルを読めません');
      continue;
    }
    state.files.read += 1;
    for (const rawLine of text.split('\n')) {
      if (rawLine === '') continue;
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (line.length > AVAILABILITY_MAX_LINE_CHARS) {
        state.invalidLines += 1;
        continue;
      }
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        state.invalidLines += 1;
        continue;
      }
      const record = parseAvailabilityRecord(parsed);
      if (record === null || record.env !== target.name) {
        state.invalidLines += 1;
        continue;
      }
      if (record.atMs < start || record.atMs > until) {
        state.outsideWindow += 1;
        continue;
      }
      state.records.push(record);
    }
  }
  return state;
}

/** 24 時間の記録を集計する（成功率・連続失敗の最大。成功の定義は health-snapshot と同じ）。 */
function aggregateAvailability(records) {
  records.sort((a, b) => a.atMs - b.atMs);
  let successes = 0;
  let currentFailures = 0;
  let maxConsecutiveFailures = 0;
  let lastSuccessAt = null;
  for (const record of records) {
    const success = record.httpStatus === 200 && record.appStatus === 'ok' && record.dbOk !== false;
    if (success) {
      successes += 1;
      currentFailures = 0;
      lastSuccessAt = record.at;
    } else {
      currentFailures += 1;
      if (currentFailures > maxConsecutiveFailures) maxConsecutiveFailures = currentFailures;
    }
  }
  const samples = records.length;
  return {
    samples,
    successes,
    failures: samples - successes,
    successRate: samples === 0 ? null : successes / samples,
    maxConsecutiveFailures,
    firstAt: records[0]?.at ?? null,
    lastAt: records[records.length - 1]?.at ?? null,
    lastSuccessAt,
  };
}

/** 直近 24 時間の可用性（両環境）。戻り値の warnings は参考情報で、終了コードには使わない。 */
function buildAvailability24h(now) {
  const start = now - AVAILABILITY_WINDOW_MS;
  const report = {
    window: { hours: AVAILABILITY_HOURS, start: iso(start), until: iso(now) },
    successDefinition: AVAILABILITY_SUCCESS_DEFINITION,
  };
  const warnings = [];
  for (const environment of ENVIRONMENTS) {
    const read = readAvailability24h(environment, start, now);
    report[environment.name] = {
      label: read.label,
      files: read.files,
      invalidLines: read.invalidLines,
      outsideWindow: read.outsideWindow,
      unreadable: read.unreadable,
      ...aggregateAvailability(read.records),
    };
    if (read.invalidLines > 0) {
      warnings.push(`${environment.name}: 24時間可用性に解釈できない行が ${read.invalidLines} 件あります（内容は出しません）`);
    }
    if (read.unreadable.length > 0) {
      warnings.push(`${environment.name}: 24時間可用性を読めません（${read.unreadable.join(' / ')}）`);
    }
  }
  return { report, warnings };
}

/** バックアップのファイル名（<db>-YYYYMMDDTHHMMSSZ.dump）から生成時刻を返す。無ければ null。 */
function backupTimestamp(name) {
  const matched = BACKUP_TIMESTAMP_PATTERN.exec(name);
  if (matched === null) return null;
  const year = Number(matched[1]);
  const month = Number(matched[2]);
  const day = Number(matched[3]);
  const hour = Number(matched[4]);
  const minute = Number(matched[5]);
  const second = Number(matched[6]);
  const atMs = Date.UTC(year, month - 1, day, hour, minute, second);
  const back = new Date(atMs);
  if (
    back.getUTCFullYear() !== year ||
    back.getUTCMonth() !== month - 1 ||
    back.getUTCDate() !== day ||
    back.getUTCHours() !== hour ||
    back.getUTCMinutes() !== minute ||
    back.getUTCSeconds() !== second
  ) {
    return null;
  }
  return atMs;
}

/** 1 環境分のバックアップ鮮度（最新 dump の生成時刻と経過分）。読取りのみ。 */
function readBackupFreshness(target, now) {
  const dir = join(target.dir, BACKUP_DIR);
  const state = {
    label: `${target.label}/${BACKUP_DIR}`,
    exists: false,
    unreadable: null,
    dumps: 0,
    skipped: 0,
    latestAt: null,
    ageMinutes: null,
  };
  let stat;
  try {
    stat = lstatSync(dir);
  } catch (error) {
    if (error && error.code === 'ENOENT') return state;
    state.unreadable = '状態を取得できません';
    return state;
  }
  state.exists = true;
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    state.unreadable = '通常のディレクトリではありません（シンボリックリンク等は不可）';
    return state;
  }
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    state.unreadable = 'ディレクトリを読めません';
    return state;
  }
  let latestMs = null;
  for (const name of names) {
    if (!name.endsWith('.dump')) continue;
    let fileStat;
    try {
      fileStat = lstatSync(join(dir, name));
    } catch {
      state.skipped += 1;
      continue;
    }
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      state.skipped += 1;
      continue;
    }
    state.dumps += 1;
    // ファイル名の UTC 時刻を優先する（コピーで mtime が変わっても生成時刻を使う）。無ければ mtime。
    const atMs = backupTimestamp(name) ?? fileStat.mtimeMs;
    if (latestMs === null || atMs > latestMs) latestMs = atMs;
  }
  if (latestMs !== null) {
    state.latestAt = iso(latestMs);
    state.ageMinutes = Math.max(0, Math.floor((now - latestMs) / MINUTE_MS));
  }
  return state;
}

/** 両環境のバックアップ鮮度。戻り値の warnings は参考情報で、終了コードには使わない。 */
function buildBackups(now) {
  const report = {};
  const warnings = [];
  for (const environment of ENVIRONMENTS) {
    const state = readBackupFreshness(environment, now);
    report[environment.name] = state;
    if (state.unreadable !== null) {
      warnings.push(`${environment.name}: バックアップ鮮度を確認できません（${state.unreadable}）`);
    }
  }
  return { report, warnings };
}

/** `systemctl --user --failed --no-legend` の出力から mirai-sf 系の unit 名だけを取り出す。 */
function readFailedUnits() {
  const state = { available: false, units: [], invalidLines: 0, error: null };
  let output;
  try {
    output = execFileSync('systemctl', ['--user', '--failed', '--no-legend'], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 4 * 1024 * 1024,
    });
  } catch {
    state.error = 'systemctl --user --failed を実行できません（利用者の systemd に接続できない等）';
    return state;
  }
  state.available = true;
  const seen = new Set();
  for (const rawLine of output.split('\n')) {
    if (rawLine.trim() === '') continue;
    // --no-legend でも先頭に失敗の印（●）が付くことがある。付いていれば外す。
    const line = rawLine.replace(/^[●*]\s*/u, '').trim();
    if (line === '') continue;
    const token = line.split(/\s+/)[0] ?? '';
    const unit = safeToken(token, UNIT_PATTERN);
    if (unit === null) {
      state.invalidLines += 1;
      continue;
    }
    if (unit.startsWith('mirai-sf')) seen.add(unit);
  }
  state.units = [...seen].sort();
  return state;
}

/** 判定（終了コードの材料）。検証できないものを「異常なし」にしない。 */
function judge(report) {
  const reasons = [];
  const warnings = [];
  const systemd = report.systemd;
  if (!systemd.available) {
    reasons.push(`systemd: 失敗中の unit を確認できません（${systemd.error}）`);
  } else {
    if (systemd.units.length > 0) {
      reasons.push(`systemd: 失敗中の mirai-sf 系 unit が ${systemd.units.length} 件あります`);
    }
    if (systemd.invalidLines > 0) {
      reasons.push(`systemd: 解釈できない行が ${systemd.invalidLines} 件あります（失敗 unit を確認できない可能性があります）`);
    }
  }
  for (const environment of ENVIRONMENTS) {
    const env = report.environments[environment.name];
    if (env.alerts.unreadable !== null) {
      reasons.push(`${environment.name}: alerts.jsonl を読めません（${env.alerts.unreadable}）`);
    }
    if (env.alerts.invalidLines > 0) {
      reasons.push(
        `${environment.name}: alerts.jsonl に解釈できない行が ${env.alerts.invalidLines} 件あります（内容は出しません）`,
      );
    }
    if (env.alerts.inWindow > 0) {
      reasons.push(`${environment.name}: 期間内の失敗アラートが ${env.alerts.inWindow} 件あります（最終 ${env.alerts.lastAt}）`);
    }
    if (env.healthcheck.unreadable !== null) {
      reasons.push(`${environment.name}: healthcheck.json を読めません（${env.healthcheck.unreadable}）`);
    } else if (env.healthcheck.ok === false) {
      const consecutive = env.healthcheck.consecutiveFailures === null ? '不明' : `${env.healthcheck.consecutiveFailures} 回`;
      reasons.push(`${environment.name}: healthcheck が NG の状態です（連続失敗 ${consecutive}）`);
    }
    if (env.secops.unreadable !== null) {
      reasons.push(`${environment.name}: secops.json を読めません（${env.secops.unreadable}）`);
    } else if (env.secops.ok === false) {
      reasons.push(`${environment.name}: SecOps の定期チェックが NG です（checkedAt ${env.secops.checkedAt}）`);
    }
    if (env.alerts.exists && env.alerts.total === 0 && env.alerts.invalidLines === 0) {
      warnings.push(`${environment.name}: alerts.jsonl はありますが、記録は 0 件です`);
    }
  }
  return { verdict: reasons.length === 0 ? 'ok' : 'alert', reasons, warnings };
}

function buildReport(options, now) {
  const availability = buildAvailability24h(now);
  const backups = buildBackups(now);
  const report = {
    version: 1,
    tool: 'alerts-report',
    generatedAt: iso(now),
    note: '読取り専用。alerts.jsonl は OnFailure のローカル記録で、通知そのものではない。systemd の失敗一覧は実行時点の状態',
    window: { days: options.days, start: iso(options.start), until: iso(options.until) },
    systemd: readFailedUnits(),
    environments: {},
    availability24h: availability.report,
    backups: backups.report,
  };
  for (const environment of ENVIRONMENTS) {
    report.environments[environment.name] = {
      label: environment.label,
      alerts: readAlerts(join(environment.dir, 'alerts.jsonl'), options.start, options.until),
      healthcheck: readHealthcheck(environment.dir),
      secops: readSecops(environment.dir),
    };
  }
  const judged = judge(report);
  // availability24h / backups は参考情報。読めない・不正があっても warnings に留め、終了コードは変えない
  // （既存の判定とキー・終了コード 0/1/2 を壊さない）。
  return { ...report, ...judged, warnings: [...judged.warnings, ...availability.warnings, ...backups.warnings] };
}

/** 同じ内容の JSON を状態ディレクトリへ書く（--write のときだけ）。パスは文言に出さない。 */
function writeReportFile(report, path) {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dirStat = lstatSync(dir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) throw new Error('状態ディレクトリがディレクトリではありません');
  chmodSync(dir, 0o700);
  const temporary = `${path}.tmp.${process.pid}`;
  writeFileSync(temporary, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  chmodSync(temporary, 0o600);
  renameSync(temporary, path);
}

function show(value) {
  return value === null || value === undefined ? '-' : String(value);
}

function showResults(results) {
  const entries = Object.entries(results);
  if (entries.length === 0) return '-';
  return entries.map(([result, count]) => `${result} ${count}`).join(' / ');
}

function printEnvironment(name, env) {
  console.log(`\n## ${name}（${env.label}）`);
  const alerts = env.alerts;
  if (alerts.unreadable !== null) {
    console.log(`アラート記録: 読めません（${alerts.unreadable}）`);
  } else if (!alerts.exists) {
    console.log('アラート記録: 記録なし（0 件）');
  } else {
    console.log(
      `アラート記録: 全 ${alerts.total} 件（期間内 ${alerts.inWindow} / 期間外 ${alerts.outsideWindow} / 不正な行 ${alerts.invalidLines}）`,
    );
    const anySuffix =
      alerts.lastAtAny !== null && alerts.lastAtAny !== alerts.lastAt ? `（全期間の最終 ${alerts.lastAtAny}）` : '';
    console.log(`最終アラート: ${show(alerts.lastAt)}${anySuffix}`);
    for (const entry of alerts.byUnit) {
      console.log(`  - ${entry.unit}: ${entry.count} 件（${showResults(entry.results)}、最終 ${entry.lastAt}）`);
    }
    if (alerts.byUnitTruncated) console.log(`  …（先頭 ${MAX_UNITS_LISTED} 件のみ表示）`);
  }

  const healthcheck = env.healthcheck;
  if (healthcheck.unreadable !== null) {
    console.log(`healthcheck : 読めません（${healthcheck.unreadable}）`);
  } else if (!healthcheck.exists) {
    console.log('healthcheck : 記録なし');
  } else {
    console.log(
      `healthcheck : ok=${show(healthcheck.ok)} 連続失敗=${show(healthcheck.consecutiveFailures)} 累計失敗=${show(healthcheck.totalFailures)} 最終失敗=${show(healthcheck.lastFailureAt)} 確認=${show(healthcheck.checkedAt)}`,
    );
  }

  const secops = env.secops;
  if (secops.unreadable !== null) {
    console.log(`secops      : 読めません（${secops.unreadable}）`);
  } else if (!secops.exists) {
    console.log('secops      : 記録なし');
  } else {
    console.log(`secops      : checkedAt=${show(secops.checkedAt)} ok=${show(secops.ok)}`);
  }
}

function printAvailability(name, availability24h) {
  const entry = availability24h?.[name];
  if (entry === undefined) return;
  if (entry.unreadable.length > 0) {
    console.log(`可用性24h  : 読めません（${entry.unreadable.join(' / ')}）`);
    return;
  }
  if (entry.samples === 0) {
    console.log('可用性24h  : サンプルなし');
    return;
  }
  const percent = entry.successRate === null ? '-' : Math.round(entry.successRate * 10000) / 100;
  console.log(
    `可用性24h  : サンプル ${entry.samples} 件（成功 ${entry.successes} = ${percent}%、連続失敗最大 ${entry.maxConsecutiveFailures}）`,
  );
}

function printBackups(name, backups) {
  const entry = backups?.[name];
  if (entry === undefined) return;
  if (entry.unreadable !== null) {
    console.log(`バックアップ: 読めません（${entry.unreadable}）`);
    return;
  }
  if (!entry.exists) {
    console.log('バックアップ: 記録なし');
    return;
  }
  if (entry.latestAt === null) {
    console.log('バックアップ: dump なし');
    return;
  }
  console.log(`バックアップ: 最新 ${entry.latestAt}（${entry.ageMinutes} 分前、dump ${entry.dumps} 件）`);
}

function printText(report, exitCode) {
  console.log('# 失敗監視ダイジェスト（読取り専用）');
  console.log(`生成        : ${report.generatedAt}`);
  console.log(`対象期間    : ${report.window.start} → ${report.window.until}（直近 ${report.window.days} 日）`);
  console.log(`判定        : ${report.verdict}（終了コード ${exitCode}）`);
  if (report.reasons.length === 0) console.log('  - 失敗アラートはありません');
  else for (const reason of report.reasons) console.log(`  - ${reason}`);
  for (const warning of report.warnings) console.log(`  参考: ${warning}`);

  console.log('\n## systemd（--user --failed）');
  if (!report.systemd.available) {
    console.log(`  確認できません（${report.systemd.error}）`);
  } else if (report.systemd.units.length === 0) {
    console.log('  失敗中の mirai-sf 系 unit はありません');
  } else {
    for (const unit of report.systemd.units) console.log(`  - ${unit}`);
  }

  for (const environment of ENVIRONMENTS) {
    printEnvironment(environment.name, report.environments[environment.name]);
    printAvailability(environment.name, report.availability24h);
    printBackups(environment.name, report.backups);
  }

  console.log(`\n注記: ${report.note}`);
  if (report.write) {
    console.log(
      `記録        : ${report.write.ok ? '書き出し済み' : '書き出しに失敗'}（${report.write.stateDir}/${report.write.file}）`,
    );
  }
}

function main() {
  const now = Date.now();
  const parsed = parseArgs(process.argv.slice(2), now);
  if (parsed.help) {
    console.log(USAGE);
    return 0;
  }
  if (parsed.error) {
    console.error(`alerts-report: ${parsed.error}`);
    console.error(USAGE);
    return EXIT_USAGE;
  }
  const options = parsed.options;
  const report = buildReport(options, now);

  if (options.write) {
    const path = join(ENVIRONMENTS[0].dir, REPORT_FILE);
    report.write = { requested: true, ok: false, stateDir: ENVIRONMENTS[0].label, file: REPORT_FILE };
    try {
      writeReportFile(report, path);
      report.write.ok = true;
    } catch {
      report.reasons.push('記録に失敗しました（--write。パスは出しません）');
      report.verdict = 'alert';
    }
  }

  const exitCode = report.verdict === 'ok' && (!report.write || report.write.ok) ? 0 : 1;
  if (options.json) console.log(JSON.stringify(report, null, 2));
  else printText(report, exitCode);
  return exitCode;
}

process.exitCode = main();
