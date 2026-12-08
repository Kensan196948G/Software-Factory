#!/usr/bin/env node
/**
 * 前月（JST の暦月）の可用性を集計し、月間 SLO（目標 99.5%）を判定する（B7-4）。
 *
 * 読むもの（読取りのみ）:
 *   ~/.local/state/mirai-sf/availability/YYYY-MM.jsonl       （staging。health-snapshot が UTC 月で追記）
 *   ~/.local/state/mirai-sf-prod/availability/YYYY-MM.jsonl  （production。同上）
 *   1 行は {"at","env","httpStatus","ms","appStatus","commit","dbOk","error"}（health-snapshot と同じ形）。
 *   **UTC の月ファイルを JST の暦月で切る**（例: JST 2026-01 は UTC 2025-12 と 2026-01 の
 *   両方のファイルを読み、JST の範囲外の記録は数えない）。
 *
 * 出力するもの: 成功率・サンプル数・連続失敗の最大・対象日数（異なる JST 日付の数）・判定。
 *   秘密・URL・メールアドレス・行の中身は出力しない（件数・時刻・unit 名だけ）。
 *
 * 判定（--judge 相当は常に判定）:
 *   - 30 日分のデータが揃っている場合だけ、成功率 99.5% 以上を pass / 未満を fail とする。
 *     「30 日分」= 対象日数が 30 日以上（2 月など 30 日未満の月は、その月の暦日数）で、
 *     サンプル数がその日数以上あり、不正な行・読めないファイルが無いこと。
 *   - 30 日分に満たない・検証できないデータは insufficient（データ不足を失敗にしない。exit 0）。
 *   - fail が 1 つでもあれば exit 1。pass と insufficient だけなら exit 0。
 *   - 成功率の定義は health-snapshot と同じ（HTTP 200 かつ appStatus=ok かつ dbOk≠false）。
 *
 * 使い方:
 *   node scripts/ops/slo-monthly.mjs                     # 前月（JST）を集計して表示
 *   node scripts/ops/slo-monthly.mjs --json              # JSON で出力
 *   node scripts/ops/slo-monthly.mjs --month 2026-01     # 対象月（JST の暦月）を指定
 *   node scripts/ops/slo-monthly.mjs --write             # ~/.local/state/mirai-sf/slo/monthly-YYYY-MM.json へ保存
 *
 * 保存（--write のときだけ）:
 *   ~/.local/state/mirai-sf/slo/monthly-YYYY-MM.json
 *   - ディレクトリ 0700・ファイル 0600。同じ月の再実行は上書きする（最新の集計を正とする）
 *   - 一時ファイルへ書いてから rename する（途中の欠けた JSON を残さない）
 *
 * 終了コード: 0=pass または insufficient / 1=fail、または保存に失敗 / 2=引数不正
 */
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DAY_MS, iso, nonNegativeInt, parseStrictIso, safeToken } from './lib/observe/common.mjs';

const EXIT_USAGE = 2;
const TARGET_SUCCESS_RATE = 0.995;
const MIN_DAYS = 30;
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const AVAILABILITY_DIR = 'availability';
const AVAIL_MAX_BYTES = 16 * 1024 * 1024;
const RECORD_MAX_BYTES = 4096;
const ENV_PATTERN = /^[a-z][a-z0-9-]{1,30}$/;
const APP_STATUS_PATTERN = /^[a-z][a-z0-9-]{0,20}$/;
const COMMIT_PATTERN = /^[0-9a-f]{7,40}$/;
const ERROR_PATTERN = /^[A-Za-z0-9_-]{1,40}$/;
const MONTH_PATTERN = /^(\d{4})-(0[1-9]|1[0-2])$/;

const ENVIRONMENTS = [
  { name: 'staging', label: '~/.local/state/mirai-sf', dir: join(homedir(), '.local/state/mirai-sf') },
  { name: 'production', label: '~/.local/state/mirai-sf-prod', dir: join(homedir(), '.local/state/mirai-sf-prod') },
];

const USAGE = `使い方: node scripts/ops/slo-monthly.mjs [--month YYYY-MM] [--json] [--write]
  (引数なし)   前月（JST の暦月）の可用性を集計する
  --month      対象月を JST の YYYY-MM で指定する（既定: 前月）
  --json       JSON だけを stdout へ出す
  --write      ~/.local/state/mirai-sf/slo/monthly-YYYY-MM.json へも保存する（0600）
終了コード: 0=pass または insufficient / 1=fail、または保存に失敗 / 2=引数不正
判定: 30 日分（2 月などは暦日数）のデータが揃った月だけ成功率 99.5% と比較する。
      30 日未満・検証できないデータは insufficient（exit 0）。`;

/** 引数を解析する。値は検証し、エラー文言に指定値そのものを出さない。 */
function parseArgs(argv) {
  const options = { month: null, json: false, write: false };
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
    if (arg === '--month') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) return { error: '--month に値がありません' };
      index += 1;
      const matched = MONTH_PATTERN.exec(value);
      const year = matched === null ? 0 : Number(matched[1]);
      if (matched === null || year < 1970 || year > 2100) {
        return { error: '--month は YYYY-MM（JST の暦月、1970-01〜2100-12）で指定してください（値は出しません）' };
      }
      options.month = value;
      continue;
    }
    return { error: '不明なオプションがあります（値は出しません）' };
  }
  return { options };
}

/** JST の特定時点の年・月（0 始まり）を取り出す。 */
function jstYearMonth(ms) {
  const date = new Date(ms + JST_OFFSET_MS);
  return { year: date.getUTCFullYear(), monthIndex: date.getUTCMonth() };
}

/** 前月（JST の暦月）を YYYY-MM で返す。 */
function previousJstMonth(nowMs) {
  const { year, monthIndex } = jstYearMonth(nowMs);
  const previousMonthIndex = monthIndex === 0 ? 11 : monthIndex - 1;
  const previousYear = monthIndex === 0 ? year - 1 : year;
  return `${previousYear}-${String(previousMonthIndex + 1).padStart(2, '0')}`;
}

/** JST の暦月 YYYY-MM の範囲（UTC ミリ秒）・日数・UTC 月ファイルのキー一覧を返す。 */
function monthRange(month) {
  const [year, monthNumber] = month.split('-').map(Number);
  const startMs = Date.UTC(year, monthNumber - 1, 1) - JST_OFFSET_MS;
  const endMs = Date.UTC(year, monthNumber, 1) - JST_OFFSET_MS;
  const days = Math.round((endMs - startMs) / DAY_MS);
  const utcMonths = [];
  const seen = new Set();
  for (let cursor = startMs; cursor < endMs;) {
    const key = new Date(cursor).toISOString().slice(0, 7);
    if (!seen.has(key)) {
      seen.add(key);
      utcMonths.push(key);
    }
    const current = new Date(cursor);
    cursor = Date.UTC(current.getUTCFullYear(), current.getUTCMonth() + 1, 1);
  }
  return { startMs, endMs, days, utcMonths };
}

/**
 * 保存済みの 1 行（health-snapshot が書く JSON）を検証して返す。
 * 1 つでも検証できない値があれば null（行ごと不正として数える）。中身は出力に流さない。
 */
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
  if (nonNegativeInt(value.ms) === null) return null;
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
  return { at: iso(atMs), atMs, env, httpStatus, ms: nonNegativeInt(value.ms), appStatus, commit, dbOk, error };
}

/** 成功の定義（health-snapshot と同じ）。 */
function isSuccess(record) {
  return record.httpStatus === 200 && record.appStatus === 'ok' && record.dbOk !== false;
}

/** 1 環境分の対象月の記録を読む（読取りのみ。シンボリックリンクは追跡しない）。 */
function readMonth(target, range) {
  const state = {
    label: `${target.label}/${AVAILABILITY_DIR}`,
    files: { read: 0, missing: 0, unreadable: 0 },
    invalidLines: 0,
    outsideWindow: 0,
    unreadable: [],
    records: [],
  };
  for (const utcMonth of range.utcMonths) {
    const file = join(target.dir, AVAILABILITY_DIR, `${utcMonth}.jsonl`);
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
    if (stat.size > AVAIL_MAX_BYTES) {
      state.files.unreadable += 1;
      state.unreadable.push(`大きすぎます（上限 ${AVAIL_MAX_BYTES / (1024 * 1024)} MiB）`);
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
      if (line.length > RECORD_MAX_BYTES) {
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
      const record = parseStoredRecord(parsed);
      if (record === null || record.env !== target.name) {
        state.invalidLines += 1;
        continue;
      }
      if (record.atMs < range.startMs || record.atMs >= range.endMs) {
        state.outsideWindow += 1;
        continue;
      }
      state.records.push(record);
    }
  }
  return state;
}

/** 期間内の記録を集計する（成功率・連続失敗の最大・対象日数）。 */
function aggregate(records) {
  records.sort((a, b) => a.atMs - b.atMs);
  let successes = 0;
  let currentFailures = 0;
  let maxConsecutiveFailures = 0;
  let lastSuccessAt = null;
  const dates = new Set();
  for (const record of records) {
    if (isSuccess(record)) {
      successes += 1;
      currentFailures = 0;
      lastSuccessAt = record.at;
    } else {
      currentFailures += 1;
      if (currentFailures > maxConsecutiveFailures) maxConsecutiveFailures = currentFailures;
    }
    dates.add(new Date(record.atMs + JST_OFFSET_MS).toISOString().slice(0, 10));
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
    daysWithSamples: dates.size,
  };
}

/** 1 環境分の判定。30 日分（2 月などは暦日数）に満たない・検証できない場合は insufficient。 */
function judgeEnvironment(read, summary, range) {
  const requiredDays = Math.min(MIN_DAYS, range.days);
  if (read.invalidLines > 0 || read.unreadable.length > 0) {
    return {
      judgement: 'insufficient',
      reason: '検証できないデータがあります（不正な行・読めないファイル）',
      requiredDays,
    };
  }
  if (summary.samples < requiredDays || summary.daysWithSamples < requiredDays) {
    return {
      judgement: 'insufficient',
      reason: `対象日数 ${summary.daysWithSamples} / 必要 ${requiredDays} 日（サンプル ${summary.samples} 件）`,
      requiredDays,
    };
  }
  const successRatePercent = summary.successRate === null ? null : Math.round(summary.successRate * 10000) / 100;
  const pass = summary.successRate !== null && summary.successRate >= TARGET_SUCCESS_RATE;
  return {
    judgement: pass ? 'pass' : 'fail',
    reason: `成功率 ${successRatePercent}% は目標 ${(TARGET_SUCCESS_RATE * 100).toFixed(1)}% ${pass ? '以上' : '未満'}`,
    requiredDays,
  };
}

/** 月次レポートの JSON を状態ディレクトリへ書く（--write のときだけ）。 */
function writeReportFile(report, month) {
  const dir = join(homedir(), '.local/state/mirai-sf/slo');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dirStat = lstatSync(dir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) throw new Error('記録ディレクトリがディレクトリではありません');
  chmodSync(dir, 0o700);
  const path = join(dir, `monthly-${month}.json`);
  const temporary = `${path}.tmp.${process.pid}`;
  writeFileSync(temporary, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  chmodSync(temporary, 0o600);
  renameSync(temporary, path);
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

function show(value) {
  return value === null || value === undefined ? '-' : String(value);
}

function printEnvironment(name, environment) {
  console.log(`\n## ${name}（${environment.label}）`);
  console.log(
    `ファイル    : 読めた ${environment.files.read} / 無し ${environment.files.missing} / 読めない ${environment.files.unreadable}`,
  );
  console.log(`不正な行    : ${environment.invalidLines}（JST 月の範囲外 ${environment.outsideWindow} 件は数えない）`);
  console.log(`対象日数    : ${environment.daysWithSamples} / ${environment.requiredDays} 日`);
  if (environment.samples === 0) {
    console.log('サンプル    : 0 件（記録がありません）');
    console.log(`判定        : ${environment.judgement}（${environment.reason}）`);
    return;
  }
  console.log(`サンプル    : ${environment.samples} 件（${environment.firstAt} → ${environment.lastAt}）`);
  console.log(`成功        : ${environment.successes} 件（${environment.successRatePercent}%）`);
  console.log(
    `目標との差  : ${environment.differencePoints === null ? '-' : `${environment.differencePoints > 0 ? '+' : ''}${environment.differencePoints}`} ポイント（目標 ${(TARGET_SUCCESS_RATE * 100).toFixed(1)}%。参考）`,
  );
  console.log(`連続失敗の最大: ${environment.maxConsecutiveFailures} 回`);
  console.log(`最終成功    : ${show(environment.lastSuccessAt)}`);
  console.log(`判定        : ${environment.judgement}（${environment.reason}）`);
}

function main() {
  const now = Date.now();
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log(USAGE);
    return 0;
  }
  if (parsed.error) {
    console.error(`slo-monthly: ${parsed.error}`);
    console.error(USAGE);
    return EXIT_USAGE;
  }
  const options = parsed.options;
  const month = options.month ?? previousJstMonth(now);
  const range = monthRange(month);
  const requiredDays = Math.min(MIN_DAYS, range.days);

  const report = {
    version: 1,
    tool: 'slo-monthly',
    generatedAt: iso(now),
    month,
    monthLabel: `${month}（JST の暦月）`,
    window: { start: iso(range.startMs), end: iso(range.endMs), days: range.days },
    successDefinition: 'HTTP 200 かつ appStatus=ok かつ dbOk≠false',
    targetSuccessRate: TARGET_SUCCESS_RATE,
    criteria: { minDays: MIN_DAYS, requiredDays, targetSuccessRate: TARGET_SUCCESS_RATE },
    judgement: 'insufficient',
    environments: {},
    reasons: [],
  };

  for (const environment of ENVIRONMENTS) {
    const read = readMonth(environment, range);
    const summary = aggregate(read.records);
    const judged = judgeEnvironment(read, summary, range);
    const successRatePercent = summary.successRate === null ? null : round2(summary.successRate * 100);
    const differencePoints = summary.successRate === null ? null : round2((summary.successRate - TARGET_SUCCESS_RATE) * 100);
    report.environments[environment.name] = {
      label: read.label,
      files: read.files,
      invalidLines: read.invalidLines,
      outsideWindow: read.outsideWindow,
      unreadable: read.unreadable,
      samples: summary.samples,
      successes: summary.successes,
      failures: summary.failures,
      successRate: summary.successRate,
      successRatePercent,
      differencePoints,
      maxConsecutiveFailures: summary.maxConsecutiveFailures,
      firstAt: summary.firstAt,
      lastAt: summary.lastAt,
      lastSuccessAt: summary.lastSuccessAt,
      daysWithSamples: summary.daysWithSamples,
      requiredDays: judged.requiredDays,
      judgement: judged.judgement,
      reason: judged.reason,
    };
    if (read.invalidLines > 0) {
      report.reasons.push(`${environment.name}: 解釈できない行が ${read.invalidLines} 件あります（内容は出しません）`);
    }
    if (read.unreadable.length > 0) {
      report.reasons.push(`${environment.name}: 読めないファイルがあります（${read.unreadable.join(' / ')}）`);
    }
  }

  const states = ENVIRONMENTS.map((environment) => report.environments[environment.name].judgement);
  report.judgement = states.includes('fail') ? 'fail' : states.includes('insufficient') ? 'insufficient' : 'pass';

  let writeFailure = false;
  if (options.write) {
    report.write = {
      requested: true,
      ok: true,
      stateDir: '~/.local/state/mirai-sf/slo',
      file: `monthly-${month}.json`,
    };
    try {
      writeReportFile(report, month);
    } catch {
      report.write.ok = false;
      writeFailure = true;
    }
  }

  const exitCode = writeFailure ? 1 : report.judgement === 'fail' ? 1 : 0;
  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log('# SLO 月間評価（JST の暦月・読取り専用）');
    console.log(`生成        : ${report.generatedAt}`);
    console.log(`対象月      : ${month}（JST。UTC ${report.window.start} → ${report.window.end}。${range.days} 日）`);
    console.log(`成功の定義  : ${report.successDefinition}`);
    console.log(`参考目標    : ${(TARGET_SUCCESS_RATE * 100).toFixed(1)}%（判定は下の pass/fail/insufficient）`);
    console.log(`判定        : ${report.judgement}（終了コード ${exitCode}）`);
    console.log(
      `判定基準    : 対象日数 ${requiredDays} 日以上（30 日を上限。2 月などは暦日数）・サンプル ${requiredDays} 件以上・不正データなし。成功率 ${(TARGET_SUCCESS_RATE * 100).toFixed(1)}% 以上で pass`,
    );
    for (const reason of report.reasons) console.log(`  - ${reason}`);
    for (const environment of ENVIRONMENTS) {
      printEnvironment(environment.name, report.environments[environment.name]);
    }
    if (report.write) {
      console.log(
        `\n記録        : ${report.write.ok ? '書き出し済み' : '書き出しに失敗'}（${report.write.stateDir}/${report.write.file}）`,
      );
    }
    console.log(
      `\n注記: 読取り専用（availability/YYYY-MM.jsonl）。UTC の月ファイルを JST の暦月で切って集計する。記録は実行のたびの 1 行で、監視間隔の穴は反映されない`,
    );
  }
  if (writeFailure) console.error('slo-monthly: 月次レポートの保存に失敗しました（パスは出しません）');
  return exitCode;
}

process.exitCode = main();
