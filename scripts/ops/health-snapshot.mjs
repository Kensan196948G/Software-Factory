#!/usr/bin/env node
/**
 * /healthz の可用性スナップショット（追記型・journal の保持に依存しない）。
 *
 * 目的（S7）: 月間可用性（目標 99.5%。docs/production/07-slo-and-measurement.md §4）を、
 * user journal の保持（同 §3-3・§8）に依存せず 30 日分ためる。5 分間隔の healthcheck とは別に、
 * 実行のたびに 1 行を追記するだけの軽い記録を持つ。
 *
 * 何をするか:
 *   1. 既定の 2 URL（http://127.0.0.1:8782/healthz = staging / http://127.0.0.1:8783/healthz = 本番）へ
 *      GET する（--url で差し替え可）。失敗・タイムアウトも記録する（成功だけを残さない）。
 *   2. 各環境の state ディレクトリ配下 availability/YYYY-MM.jsonl へ 1 行追記する（UTC の月で分ける）。
 *      1 行は {"at","env","httpStatus","ms","appStatus","commit","dbOk","error"}。
 *      追記する前にすべての値を検証する（改行・制御文字・メールアドレス・URL のクエリを入れない）。
 *      ファイルは 0600、availability ディレクトリは 0700。シンボリックリンクは追跡しない。
 *   3. --report では、追記済みの記録を環境別に集計する（取得・書込みはしない）。
 *      サンプル数・成功率・連続失敗の最大・最終成功時刻・commit の種類数を出す。
 *      既定では**目標 99.5% との比較は表示のみで、合否は判定しない**（judgement=not-made）。
 *   4. --report --judge では、30 日分のデータが揃っている環境だけ目標 99.5% との合否を出す。
 *      30 日カバレッジの基準（下の「判定の基準」）を満たさない環境・検証できない環境は
 *      judgement=insufficient（データ不足は失敗にしない。exit 0）。
 *      fail が 1 つでもあれば --judge 指定時は exit 1、pass と insufficient だけなら exit 0。
 *
 * 判定の基準（--judge。約 30 日ぶんの観測があるかを「日付の数」で確認する）:
 *   - 期間内に異なる UTC 日付が 30 日以上ある
 *   - 最古サンプルと最新サンプルの差が 29 日以上（30 日ウィンドウでも端数で不足しないための下限）
 *   - サンプル数が 30 件以上（最低限。5 分間隔なら 30 日で 8640 件）
 *   - 不正な行・読めないファイルが無い（検証できないデータでは判定しない）
 *   成功率の定義は health-snapshot の集計と同じ（HTTP 200 かつ appStatus=ok かつ db.ok≠false）。
 *
 * 何をしないか:
 *   - systemd unit / timer は作らない（deploy/systemd は別担当）。サービス・DB・Cloudflare には触れない。
 *   - 外部公開 URL（Access 保護）は叩かない。既定は 127.0.0.1 の 2 本だけ。
 *   - URL に資格情報・クエリ・フラグメントを含む指定は拒否する（記録にもログにも残さない）。
 *
 * 使い方:
 *   node scripts/ops/health-snapshot.mjs                        # 1 回取得して追記（--once が既定）
 *   node scripts/ops/health-snapshot.mjs --json
 *   node scripts/ops/health-snapshot.mjs --dry-run              # 取得するが追記しない
 *   node scripts/ops/health-snapshot.mjs --report --days 30     # 30 日の集計（目標との比較は表示のみ）
 *   node scripts/ops/health-snapshot.mjs --report --days 30 --json
 *   node scripts/ops/health-snapshot.mjs --url staging=http://127.0.0.1:8782/healthz
 *
 * 終了コード:
 *   取得（既定）   : 0=記録できた（取得の成否は行に残る）/ 1=記録に失敗 / 2=引数不正
 *   集計 --report : 0=集計できた / 1=サンプル 0 または不正な行・読めないファイルがある / 2=引数不正
 *   （目標 99.5% を下回ったことは終了コードにしない。判定はしない）
 */
import { appendFileSync, chmodSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DAY_MS, MAX_DAYS, iso, nonNegativeInt, parseStrictIso, safeToken } from './lib/observe/common.mjs';

const EXIT_USAGE = 2;
const HTTP_TIMEOUT_MS = 5000;
const MAX_BODY_BYTES = 64 * 1024;
const RECORD_MAX_BYTES = 4096;
const AVAIL_MAX_BYTES = 16 * 1024 * 1024;
const ENV_PATTERN = /^[a-z][a-z0-9-]{1,30}$/;
const APP_STATUS_PATTERN = /^[a-z][a-z0-9-]{0,20}$/;
const COMMIT_PATTERN = /^[0-9a-f]{7,40}$/;
const ERROR_PATTERN = /^[A-Za-z0-9_-]{1,40}$/;
/** 目標値（07 §4）。--judge を指定したときだけ合否に使う（指定なしは表示のみ）。 */
const TARGET_SUCCESS_RATE = 0.995;
const AVAILABILITY_DIR = 'availability';

// --judge の 30 日カバレッジ（ヘッダの「判定の基準」と同じ。doc と合わせて更新する）。
const JUDGE_MIN_DAYS = 30;
const JUDGE_MIN_DISTINCT_DATES = 30;
const JUDGE_MIN_SPAN_MS = (JUDGE_MIN_DAYS - 1) * DAY_MS;
const JUDGE_MIN_SAMPLES = 30;

const ENVIRONMENTS = [
  {
    name: 'staging',
    label: '~/.local/state/mirai-sf',
    dir: join(homedir(), '.local/state/mirai-sf'),
    url: 'http://127.0.0.1:8782/healthz',
  },
  {
    name: 'production',
    label: '~/.local/state/mirai-sf-prod',
    dir: join(homedir(), '.local/state/mirai-sf-prod'),
    url: 'http://127.0.0.1:8783/healthz',
  },
];

const USAGE = `使い方:
  node scripts/ops/health-snapshot.mjs [--once] [--json] [--dry-run] [--url [ENV=]URL]...
  node scripts/ops/health-snapshot.mjs --report [--days N] [--json] [--judge]
  --once     1 回だけ取得して availability/YYYY-MM.jsonl へ追記する（既定）
  --report   追記した記録を集計する（取得・書込みはしない）
  --judge    --report で、30 日分のデータが揃った環境だけ目標 99.5% との合否を判定する
             （30 日未満・検証できないデータは insufficient。fail があれば exit 1）
  --days     --report の期間（既定 30、1〜${MAX_DAYS}）
  --json     JSON だけを stdout へ出す
  --dry-run  取得はするが追記しない
  --url      取得先を差し替える（繰り返し可。ENV= で staging / production を指定。省略時は順に割当て）
終了コード: 取得=0 記録できた / 1 記録に失敗 / 2 引数不正
            --report=0 集計できた / 1 データ不足・不正あり / 2 引数不正
            --report --judge=0 判定できた（pass/insufficient）/ 1 fail がある / 2 引数不正`;

/** URL を検証し、表示用にクエリ・資格情報を落とした形にする。不正なら null。 */
function sanitizeUrl(value) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  if (parsed.search !== '' || parsed.hash !== '') return null;
  if (parsed.hostname === '') return null;
  const path = parsed.pathname === '' ? '/' : parsed.pathname;
  return { url: parsed.href, display: `${parsed.protocol}//${parsed.host}${path}` };
}

/** 取得先を決める。--url が無ければ既定の 2 本。 */
function resolveTargets(specs) {
  if (specs.length === 0) {
    return { targets: ENVIRONMENTS.map((environment) => ({ ...environment, display: environment.url })) };
  }
  const assigned = new Map();
  let positional = 0;
  for (const spec of specs) {
    const equals = spec.indexOf('=');
    let name = null;
    let value = spec;
    if (equals >= 0) {
      name = spec.slice(0, equals);
      value = spec.slice(equals + 1);
      if (!ENV_PATTERN.test(name) || !ENVIRONMENTS.some((environment) => environment.name === name)) {
        return { error: '--url の環境名は staging か production です（値は出しません）' };
      }
      if (assigned.has(name)) return { error: '--url の環境名が重複しています' };
    } else {
      while (positional < ENVIRONMENTS.length && assigned.has(ENVIRONMENTS[positional].name)) positional += 1;
      const environment = ENVIRONMENTS[positional];
      if (environment === undefined) return { error: `--url は最大 ${ENVIRONMENTS.length} 個までです` };
      name = environment.name;
      positional += 1;
    }
    const clean = sanitizeUrl(value);
    if (clean === null) {
      return { error: '--url は http(s) の URL で指定してください（資格情報・クエリ・フラグメントは不可。値は出しません）' };
    }
    assigned.set(name, {
      ...ENVIRONMENTS.find((environment) => environment.name === name),
      url: clean.url,
      display: clean.display,
    });
  }
  const targets = ENVIRONMENTS.filter((environment) => assigned.has(environment.name)).map((environment) =>
    assigned.get(environment.name),
  );
  return { targets };
}

function parseArgs(argv) {
  const options = { mode: 'once', days: 30, json: false, dryRun: false, judge: false, urlSpecs: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--once') {
      options.mode = 'once';
      continue;
    }
    if (arg === '--report') {
      options.mode = 'report';
      continue;
    }
    if (arg === '--json') {
      options.json = true;
      continue;
    }
    if (arg === '--dry-run') {
      options.dryRun = true;
      continue;
    }
    if (arg === '--judge') {
      options.judge = true;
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
    if (arg === '--url') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) return { error: '--url に値がありません' };
      index += 1;
      options.urlSpecs.push(value);
      continue;
    }
    return { error: '不明なオプションがあります（値は出しません）' };
  }
  if (options.mode === 'report' && options.dryRun) return { error: '--report と --dry-run は同時に指定できません' };
  if (options.mode === 'report' && options.urlSpecs.length > 0) {
    return { error: '--report と --url は同時に指定できません' };
  }
  if (options.judge && options.mode !== 'report') {
    return { error: '--judge は --report と一緒に使います' };
  }
  if (options.mode === 'once') {
    const resolved = resolveTargets(options.urlSpecs);
    if (resolved.error) return { error: resolved.error };
    options.targets = resolved.targets;
  }
  return { options };
}

/** fetch の例外から、URL を含まない固定の短いコードだけを取り出す。 */
function describeFetchError(error) {
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) return 'timeout';
  const cause = error && typeof error === 'object' ? error.cause : undefined;
  if (cause && typeof cause === 'object') {
    if (typeof cause.code === 'string' && /^[A-Z0-9_]{2,40}$/.test(cause.code)) return cause.code;
    if (typeof cause.errno === 'string' && /^[A-Z0-9_]{2,40}$/.test(cause.errno)) return cause.errno;
    if (cause.message === 'bad port') return 'bad-port';
  }
  return 'fetch-failed';
}

function clampMs(value) {
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.min(600_000, Math.round(value));
}

/** /healthz の本文から既知の項目だけを取り出す（本文は保存しない）。 */
function applyHealthBody(record, text) {
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    record.error = 'invalid-json';
    return;
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    record.error = 'invalid-json';
    return;
  }
  record.appStatus = safeToken(body.status, APP_STATUS_PATTERN);
  record.commit = safeToken(body.commit, COMMIT_PATTERN);
  const db = body.db;
  if (db !== null && typeof db === 'object' && !Array.isArray(db) && typeof db.ok === 'boolean') record.dbOk = db.ok;
}

/** 1 回の取得。失敗も 1 行として残せる形にする。 */
async function probe(target, at) {
  const record = {
    at,
    env: target.name,
    httpStatus: null,
    ms: 0,
    appStatus: null,
    commit: null,
    dbOk: null,
    error: null,
  };
  const started = performance.now();
  try {
    const response = await fetch(target.url, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    record.httpStatus = Number.isInteger(response.status) ? response.status : null;
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      record.error = 'body-too-large';
      try {
        await response.body?.cancel();
      } catch {
        // 本文は読まない
      }
    } else {
      const text = await response.text();
      if (text.length > MAX_BODY_BYTES) record.error = 'body-too-large';
      else applyHealthBody(record, text);
    }
  } catch (error) {
    record.error = describeFetchError(error);
  }
  record.ms = clampMs(performance.now() - started);
  return normalizeRecord(record);
}

/**
 * 記録を検証して、保存する形に整える。1 つでも検証できない値があれば例外にする
 * （検証できない行を書かない）。
 */
function normalizeRecord(record) {
  const parsed = parseStoredRecord(record);
  if (parsed === null) throw new Error('記録の値が検証できません');
  return {
    at: parsed.at,
    env: parsed.env,
    httpStatus: parsed.httpStatus,
    ms: parsed.ms,
    appStatus: parsed.appStatus,
    commit: parsed.commit,
    dbOk: parsed.dbOk,
    error: parsed.error,
  };
}

/** 保存済みの 1 行（JSON）を検証して返す。1 つでも不正なら null（行ごと不正として数える）。 */
function parseStoredRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const atMs = parseStrictIso(value.at);
  const env = safeToken(value.env, ENV_PATTERN);
  if (atMs === null || env === null) return null;
  let httpStatus = null;
  if (value.httpStatus !== null) {
    if (!Number.isInteger(value.httpStatus) || value.httpStatus < 100 || value.httpStatus > 599) return null;
    httpStatus = value.httpStatus;
  }
  const ms = nonNegativeInt(value.ms);
  if (ms === null) return null;
  let appStatus = null;
  if (value.appStatus !== null) {
    appStatus = safeToken(value.appStatus, APP_STATUS_PATTERN);
    if (appStatus === null) return null;
  }
  let commit = null;
  if (value.commit !== null) {
    commit = safeToken(value.commit, COMMIT_PATTERN);
    if (commit === null) return null;
  }
  let dbOk = null;
  if (value.dbOk !== null) {
    if (typeof value.dbOk !== 'boolean') return null;
    dbOk = value.dbOk;
  }
  let error = null;
  if (value.error !== null) {
    error = safeToken(value.error, ERROR_PATTERN);
    if (error === null) return null;
  }
  return { at: iso(atMs), atMs, env, httpStatus, ms, appStatus, commit, dbOk, error };
}

/** 成功の定義（集計で使う）。HTTP 200・アプリが ok・DB が明示的に NG でない。 */
function isSuccess(record) {
  return record.httpStatus === 200 && record.appStatus === 'ok' && record.dbOk !== false;
}

function recordLine(record) {
  return `${JSON.stringify(record)}\n`;
}

/**
 * availability/YYYY-MM.jsonl へ 1 行追記する。追記した月（YYYY-MM）を返す。
 * ディレクトリ 0700・ファイル 0600・シンボリックリンク不可。
 */
function appendRecord(target, record) {
  const atMs = parseStrictIso(record.at);
  if (atMs === null) throw new Error('時刻が不正です');
  const month = iso(atMs).slice(0, 7);
  const dir = join(target.dir, AVAILABILITY_DIR);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dirStat = lstatSync(dir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) throw new Error('記録ディレクトリがディレクトリではありません');
  chmodSync(dir, 0o700);

  const file = join(dir, `${month}.jsonl`);
  let fileStat = null;
  try {
    fileStat = lstatSync(file);
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw new Error('記録ファイルの状態を取得できません');
  }
  if (fileStat !== null) {
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) throw new Error('記録ファイルが通常ファイルではありません');
    if (fileStat.size > AVAIL_MAX_BYTES) throw new Error('記録ファイルが大きすぎます');
  }

  const line = recordLine(record);
  if (line.length > RECORD_MAX_BYTES) throw new Error('記録が長すぎます');
  appendFileSync(file, line, { mode: 0o600 });
  chmodSync(file, 0o600);
  return month;
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

function show(value) {
  return value === null || value === undefined ? '-' : String(value);
}

function fileLabel(target, month) {
  return `${target.label}/${AVAILABILITY_DIR}/${month}.jsonl`;
}

async function runSnapshot(options) {
  const now = Date.now();
  const at = iso(now);
  const entries = [];
  let writeFailures = 0;
  for (const target of options.targets) {
    let record;
    try {
      record = await probe(target, at);
    } catch {
      // 検証できない記録は書かない（値をでっち上げない）
      entries.push({
        env: target.name,
        display: target.display,
        record: null,
        success: null,
        written: false,
        file: null,
        error: '記録の値が検証できません',
      });
      writeFailures += 1;
      continue;
    }
    const entry = {
      env: target.name,
      display: target.display,
      record,
      success: isSuccess(record),
      written: false,
      file: null,
      error: null,
    };
    if (options.dryRun) {
      entry.file = '（--dry-run のため書き込みません）';
    } else {
      try {
        const month = appendRecord(target, record);
        entry.written = true;
        entry.file = fileLabel(target, month);
      } catch {
        entry.error = '記録に失敗しました（書き込み先の権限等。パスは出しません）';
        writeFailures += 1;
      }
    }
    entries.push(entry);
  }

  const payload = {
    version: 1,
    tool: 'health-snapshot',
    mode: 'once',
    generatedAt: iso(now),
    dryRun: options.dryRun,
    note: '取得の成否も 1 行として残す（成功だけを残さない）。目標 99.5% の合否は判定しない',
    records: entries,
    writeFailures,
  };
  if (options.json) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    console.log('# /healthz 可用性スナップショット（1 回・追記）');
    console.log(`生成        : ${payload.generatedAt}${options.dryRun ? '（--dry-run。追記しない）' : ''}`);
    for (const entry of entries) {
      const record = entry.record;
      if (record === null) {
        console.log(`${entry.env.padEnd(11)}: ${entry.error}`);
        continue;
      }
      const status = record.httpStatus === null ? '-' : String(record.httpStatus);
      const detail =
        record.error !== null
          ? `取得失敗（${record.error}）`
          : `status=${show(record.appStatus)} db.ok=${show(record.dbOk)} commit=${show(record.commit)}`;
      console.log(`${entry.env.padEnd(11)}: GET ${entry.display} → ${status} ${record.ms}ms ${detail}`);
      if (entry.error !== null) console.log(`${' '.repeat(13)}${entry.error}`);
      else console.log(`${' '.repeat(13)}記録: ${entry.file}`);
    }
    console.log(`\n注記: ${payload.note}`);
  }
  return writeFailures === 0 ? 0 : 1;
}

/** start〜until に含まれる UTC の月キー（YYYY-MM）を古い順に返す。 */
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

/** 1 環境分の記録を読む（読取りのみ。シンボリックリンクは追跡しない）。 */
function readAvailability(target, start, until) {
  const dir = join(target.dir, AVAILABILITY_DIR);
  const result = {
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
        result.files.missing += 1;
        continue;
      }
      result.files.unreadable += 1;
      result.unreadable.push('ファイルの状態を取得できません');
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      result.files.unreadable += 1;
      result.unreadable.push('通常ファイルではありません（シンボリックリンク等は不可）');
      continue;
    }
    if (stat.size > AVAIL_MAX_BYTES) {
      result.files.unreadable += 1;
      result.unreadable.push('大きすぎます');
      continue;
    }
    let text;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      result.files.unreadable += 1;
      result.unreadable.push('ファイルを読めません');
      continue;
    }
    result.files.read += 1;
    for (const rawLine of text.split('\n')) {
      if (rawLine === '') continue;
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (line.length > RECORD_MAX_BYTES) {
        result.invalidLines += 1;
        continue;
      }
      let value;
      try {
        value = JSON.parse(line);
      } catch {
        result.invalidLines += 1;
        continue;
      }
      const record = parseStoredRecord(value);
      if (record === null || record.env !== target.name) {
        result.invalidLines += 1;
        continue;
      }
      if (record.atMs < start || record.atMs > until) {
        result.outsideWindow += 1;
        continue;
      }
      result.records.push(record);
    }
  }
  return result;
}

/** 期間内の記録を集計する。成功率は「成功の定義」に合う行だけから出す。 */
function aggregate(records) {
  records.sort((a, b) => a.atMs - b.atMs);
  let successes = 0;
  let currentFailures = 0;
  let maxConsecutiveFailures = 0;
  let lastSuccessAt = null;
  const commits = new Map();
  for (const record of records) {
    if (isSuccess(record)) {
      successes += 1;
      currentFailures = 0;
      lastSuccessAt = record.at;
    } else {
      currentFailures += 1;
      if (currentFailures > maxConsecutiveFailures) maxConsecutiveFailures = currentFailures;
    }
    if (record.commit !== null) commits.set(record.commit, (commits.get(record.commit) ?? 0) + 1);
  }
  const samples = records.length;
  return {
    samples,
    successes,
    successRate: samples === 0 ? null : successes / samples,
    maxConsecutiveFailures,
    lastSuccessAt,
    firstAt: records[0]?.at ?? null,
    lastAt: records[records.length - 1]?.at ?? null,
    distinctCommits: commits.size,
    commits: [...commits.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([commit, count]) => ({ commit, count })),
  };
}

/**
 * 1 環境分の判定（--judge）。30 日カバレッジとデータの検証状態だけを見る。
 * 満たさない・検証できない場合は insufficient（データ不足・検証不能を fail にしない）。
 */
function judgeEnvironment(read, summary, successRatePercent) {
  const distinctDates = new Set(read.records.map((record) => record.at.slice(0, 10))).size;
  if (read.invalidLines > 0 || read.unreadable.length > 0) {
    return {
      judgement: 'insufficient',
      reason: '検証できないデータがあります（不正な行・読めないファイル）',
      distinctDates,
      spanDays: null,
    };
  }
  if (summary.firstAt === null || summary.lastAt === null || summary.samples < JUDGE_MIN_SAMPLES) {
    return {
      judgement: 'insufficient',
      reason: `30日分のデータがありません（サンプル ${summary.samples} 件、最低 ${JUDGE_MIN_SAMPLES} 件）`,
      distinctDates,
      spanDays: null,
    };
  }
  const firstMs = parseStrictIso(summary.firstAt);
  const lastMs = parseStrictIso(summary.lastAt);
  const spanMs = firstMs === null || lastMs === null ? 0 : lastMs - firstMs;
  const spanDays = round2(spanMs / DAY_MS);
  if (distinctDates < JUDGE_MIN_DISTINCT_DATES || spanMs < JUDGE_MIN_SPAN_MS) {
    return {
      judgement: 'insufficient',
      reason: `30日分のデータがありません（日付 ${distinctDates} 日 / 期間 ${spanDays} 日）`,
      distinctDates,
      spanDays,
    };
  }
  const pass = summary.successRate !== null && summary.successRate >= TARGET_SUCCESS_RATE;
  return {
    judgement: pass ? 'pass' : 'fail',
    reason: `成功率 ${successRatePercent}% は目標 ${(TARGET_SUCCESS_RATE * 100).toFixed(1)}% ${pass ? '以上' : '未満'}`,
    distinctDates,
    spanDays,
  };
}

function printReportEnvironment(name, environment) {
  console.log(`\n## ${name}（${environment.label}）`);
  console.log(
    `ファイル    : 読めた ${environment.files.read} / 無し ${environment.files.missing} / 読めない ${environment.files.unreadable}`,
  );
  console.log(`不正な行    : ${environment.invalidLines}（期間外の記録 ${environment.outsideWindow} 件は数えない）`);
  if (environment.samples === 0) {
    console.log('サンプル    : 0 件（記録がありません）');
    if (environment.judgement !== 'not-made') console.log(`判定        : ${environment.judgement}（${environment.judgeReason}）`);
    return;
  }
  console.log(`サンプル    : ${environment.samples} 件（${environment.firstAt} → ${environment.lastAt}）`);
  console.log(`成功        : ${environment.successes} 件（${environment.successRatePercent}%）`);
  const difference =
    environment.differencePoints === null ? '-' : `${environment.differencePoints > 0 ? '+' : ''}${environment.differencePoints}`;
  const differenceNote =
    environment.judgement === 'not-made' ? '参考。合否は判定しない' : `参考（判定: ${environment.judgement}）`;
  console.log(
    `目標との差  : ${difference} ポイント（目標 ${environment.successRatePercent === null ? '-' : (TARGET_SUCCESS_RATE * 100).toFixed(1)}%。${differenceNote}）`,
  );
  console.log(`連続失敗の最大: ${environment.maxConsecutiveFailures} 回`);
  console.log(`最終成功    : ${show(environment.lastSuccessAt)}`);
  console.log(`commit      : ${environment.distinctCommits} 種類`);
  for (const commit of environment.commits) console.log(`  - ${commit.commit}: ${commit.count} 件`);
  if (environment.judgement !== 'not-made') console.log(`判定        : ${environment.judgement}（${environment.judgeReason}）`);
}

function runReport(options, now) {
  const start = now - options.days * DAY_MS;
  const report = {
    version: 1,
    tool: 'health-snapshot',
    mode: 'report',
    generatedAt: iso(now),
    window: { days: options.days, start: iso(start), until: iso(now) },
    successDefinition: 'HTTP 200 かつ appStatus=ok かつ db.ok≠false',
    targetSuccessRate: TARGET_SUCCESS_RATE,
    judgement: 'not-made',
    note: '目標 99.5% との比較は表示のみで、合否は判定しない。記録は実行のたびの 1 行で、監視間隔の穴は反映されない',
    environments: {},
    reasons: [],
  };
  const judge = options.judge
    ? {
        requested: true,
        criteria: {
          minDays: JUDGE_MIN_DAYS,
          minDistinctDates: JUDGE_MIN_DISTINCT_DATES,
          minSpanDays: JUDGE_MIN_DAYS - 1,
          minSamples: JUDGE_MIN_SAMPLES,
          targetSuccessRate: TARGET_SUCCESS_RATE,
        },
        judgement: 'insufficient',
        environments: {},
        exitCode: 0,
      }
    : null;

  for (const environment of ENVIRONMENTS) {
    const read = readAvailability(environment, start, now);
    const summary = aggregate(read.records);
    const successRatePercent = summary.successRate === null ? null : round2(summary.successRate * 100);
    const differencePoints = summary.successRate === null ? null : round2((summary.successRate - TARGET_SUCCESS_RATE) * 100);
    const environmentReport = {
      label: `${environment.label}/${AVAILABILITY_DIR}`,
      files: read.files,
      invalidLines: read.invalidLines,
      outsideWindow: read.outsideWindow,
      unreadable: read.unreadable,
      ...summary,
      successRatePercent,
      differencePoints,
      targetSuccessRate: TARGET_SUCCESS_RATE,
      judgement: 'not-made',
    };
    if (judge !== null) {
      const judged = judgeEnvironment(read, summary, successRatePercent);
      environmentReport.judgement = judged.judgement;
      environmentReport.judgeReason = judged.reason;
      environmentReport.coverage = { distinctDates: judged.distinctDates, spanDays: judged.spanDays };
      judge.environments[environment.name] = {
        label: `${environment.label}/${AVAILABILITY_DIR}`,
        samples: summary.samples,
        successRatePercent,
        ...judged,
      };
    }
    report.environments[environment.name] = environmentReport;
    if (read.invalidLines > 0) {
      report.reasons.push(`${environment.name}: 解釈できない行が ${read.invalidLines} 件あります（内容は出しません）`);
    }
    if (read.unreadable.length > 0) {
      report.reasons.push(`${environment.name}: 読めないファイルがあります（${read.unreadable.join(' / ')}）`);
    }
    if (summary.samples === 0) report.reasons.push(`${environment.name}: 期間内のサンプルがありません`);
  }
  report.dataStatus = report.reasons.length === 0 ? 'ok' : 'incomplete';

  if (judge !== null) {
    const states = ENVIRONMENTS.map((environment) => judge.environments[environment.name].judgement);
    judge.judgement = states.includes('fail') ? 'fail' : states.includes('insufficient') ? 'insufficient' : 'pass';
    judge.exitCode = judge.judgement === 'fail' ? 1 : 0;
    report.judgement = judge.judgement;
    report.judge = judge;
    report.note =
      '--judge: 30日分のデータが揃っている環境だけ目標 99.5% との合否を判定する（30日未満・検証できないデータは insufficient。insufficient は失敗にしない）';
  }

  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const modeSuffix =
      judge !== null ? '（--judge: 30日分のデータがある環境だけ合否判定）' : '（目標との比較は表示のみ・判定しない）';
    console.log(`# /healthz 可用性スナップショットの集計${modeSuffix}`);
    console.log(`生成        : ${report.generatedAt}`);
    console.log(
      `期間        : ${report.window.start} → ${report.window.until}（直近 ${report.window.days} 日。UTC の月ファイルを読む）`,
    );
    console.log(`成功の定義  : ${report.successDefinition}`);
    const targetNote = judge !== null ? '（--judge により合否を判定）' : '（表示のみ。合否は判定しない）';
    console.log(`参考目標    : ${(TARGET_SUCCESS_RATE * 100).toFixed(1)}%${targetNote}`);
    console.log(`データ状態  : ${report.dataStatus}`);
    for (const reason of report.reasons) console.log(`  - ${reason}`);
    if (judge !== null) {
      console.log('判定モード  : --judge（30日分のデータが揃っている環境だけ pass/fail。それ以外は insufficient）');
      console.log(`判定        : ${report.judgement}（終了コード ${judge.exitCode}）`);
      console.log(
        `判定基準    : 異なる UTC 日付 ${JUDGE_MIN_DISTINCT_DATES} 日以上（最古と最新の差 ${JUDGE_MIN_DAYS - 1} 日以上）・サンプル ${JUDGE_MIN_SAMPLES} 件以上・不正データなし。成功率 ${(TARGET_SUCCESS_RATE * 100).toFixed(1)}% 以上で pass`,
      );
    }
    for (const environment of ENVIRONMENTS) {
      printReportEnvironment(environment.name, report.environments[environment.name]);
    }
    console.log(`\n注記: ${report.note}`);
  }
  if (judge !== null) return judge.judgement === 'fail' ? 1 : 0;
  return report.dataStatus === 'ok' ? 0 : 1;
}

async function main() {
  const now = Date.now();
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log(USAGE);
    return 0;
  }
  if (parsed.error) {
    console.error(`health-snapshot: ${parsed.error}`);
    console.error(USAGE);
    return EXIT_USAGE;
  }
  if (parsed.options.mode === 'report') return runReport(parsed.options, now);
  return runSnapshot(parsed.options);
}

process.exitCode = await main();
