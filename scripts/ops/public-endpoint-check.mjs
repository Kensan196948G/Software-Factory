#!/usr/bin/env node
/**
 * 外部外形監視（B3-6）: 公開 URL の未認証リダイレクト・ローカル /healthz・Cloudflare Tunnel の稼働を
 * 1 回確かめ、結果を 1 行の JSON として追記する（`mirai-sf-public-endpoint.timer` が毎日 06:45 JST に実行）。
 *
 * 何を確認するか:
 *   1. 公開 URL（https://sf.mirai-dx-platform.com/ と https://sf-prod.mirai-dx-platform.com/）へ
 *      **リダイレクトを追わずに** GET し、未認証では **HTTP 302 で `*.cloudflareaccess.com` へ**
 *      リダイレクトされることを確かめる。記録するのは `location` の**ホストだけ**
 *      （クエリ・パス・Cookie・本文は記録も表示もしない。Access のログイン画面の中身は読まない）。
 *   2. ローカルの /healthz（127.0.0.1:8782 = Staging / 8783 = 本番）が HTTP 200・status=ok・db.ok=true。
 *      本文から取り出すのは status と db.ok だけ（本文は表示しない）。
 *   3. Cloudflare Tunnel の unit（mirai-sf-tunnel.service / mirai-sf-prod-tunnel.service）が active
 *      （`systemctl --user is-active`）。
 *
 * 記録（追記のみ・上書きしない）:
 *   ~/.local/state/mirai-sf/public-endpoint/YYYY-MM.jsonl（JST の月。MIRAI_SF_PUBLIC_ENDPOINT_DIR で差し替え可）
 *   - ディレクトリ 0700・ファイル 0600（umask に頼らず明示 chmod）
 *   - シンボリックリンクは追跡しない（記録先・親ディレクトリとも）
 *   - 追記する前にすべての値を検証する（改行・制御文字・URL のクエリ・メールアドレスを入れない）
 *   - 1 行 4 KiB を超える記録は書かない
 *   - 保持期間（B4-5）: 既定 24 か月より古い `YYYY-MM.jsonl` を削除する（--keep-months N、0 で無効。
 *     対象は記録ディレクトリ直下の通常ファイルだけ。シンボリックリンク・別名・サブディレクトリは対象外）。
 *     削除は追記の前に行い、当日の月（新しいファイル）は対象にならない。削除に失敗しても記録は行い、
 *     終了コードは 1 にする。
 *
 * 何をしないか:
 *   - 公開 URL の本文・Access のログイン画面・Cookie は読まない。秘密・トークンは扱わない。
 *   - 本番/Staging のサービス・DB・Cloudflare・DNS・unit を変更しない（読むだけ）。
 *   - リダイレクトを追わない（302 の location だけを見る）。
 *
 * 使い方:
 *   node scripts/ops/public-endpoint-check.mjs                 # 確認して 1 行追記
 *   node scripts/ops/public-endpoint-check.mjs --json
 *   node scripts/ops/public-endpoint-check.mjs --dry-run       # 確認するが追記しない
 *   node scripts/ops/public-endpoint-check.mjs --keep-months 12 # 記録の保持期間を 12 か月に変える
 *   node scripts/ops/public-endpoint-check.mjs --keep-months 0  # 古い記録を削除しない
 *   node scripts/ops/public-endpoint-check.mjs --public-url staging=https://… --health-url staging=http://…
 *
 * 環境変数:
 *   MIRAI_SF_PUBLIC_ENDPOINT_DIR        記録先（既定 ~/.local/state/mirai-sf/public-endpoint）
 *   MIRAI_SF_PUBLIC_ENDPOINT_TIMEOUT_MS 1 リクエストのタイムアウト（既定 8000、100〜30000）
 *
 * 終了コード:
 *   0=すべて期待どおりで記録できた / 1=確認の失敗・記録の失敗・保持期間の削除失敗（ネットワークエラーも隠さない）
 *   / 2=引数不正（--dry-run は 0/1 のみ。記録しないことは失敗にしない）
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, lstatSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { iso, nonNegativeInt, parseStrictIso, safeToken } from './lib/observe/common.mjs';

const EXIT_USAGE = 2;
const HTTP_TIMEOUT_MS = 8000;
const MIN_TIMEOUT_MS = 100;
const MAX_TIMEOUT_MS = 30_000;
const SYSTEMCTL_TIMEOUT_MS = 3000;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_RECORD_BYTES = 4096;
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const ENV_PATTERN = /^[a-z][a-z0-9-]{1,30}$/;
const UNIT_PATTERN = /^[A-Za-z0-9@._:-]{1,256}$/;
const TUNNEL_STATE_PATTERN = /^[a-z][a-z-]{0,20}$/;
const APP_STATUS_PATTERN = /^[a-z][a-z0-9-]{0,20}$/;
const ERROR_PATTERN = /^[A-Za-z0-9_-]{1,40}$/;
const ACCESS_HOST_SUFFIX = '.cloudflareaccess.com';
const RECORD_VERSION = 1;
const TOOL = 'public-endpoint-check';
/** 月次記録のファイル名（これに一致する通常ファイルだけを保持期間の対象にする）。 */
const RECORD_FILE_PATTERN = /^([0-9]{4})-([0-9]{2})\.jsonl$/;
/** 月次記録の保持期間（月）。既定 24（2 年）。0 で無効。 */
const DEFAULT_KEEP_MONTHS = 24;
const MAX_KEEP_MONTHS = 1200;

/** 監視対象。host は記録・表示にだけ使い、URL のパス・クエリは出さない。 */
const ENVIRONMENTS = [
  {
    name: 'staging',
    publicUrl: 'https://sf.mirai-dx-platform.com/',
    healthUrl: 'http://127.0.0.1:8782/healthz',
    tunnelUnit: 'mirai-sf-tunnel.service',
  },
  {
    name: 'production',
    publicUrl: 'https://sf-prod.mirai-dx-platform.com/',
    healthUrl: 'http://127.0.0.1:8783/healthz',
    tunnelUnit: 'mirai-sf-prod-tunnel.service',
  },
];

const USAGE = `使い方:
  node scripts/ops/public-endpoint-check.mjs [--json] [--dry-run] [--keep-months N]
                                            [--public-url [ENV=]URL]... [--health-url [ENV=]URL]...
  --json          JSON だけを stdout へ出す
  --dry-run       確認はするが記録しない（保持期間の削除もしない。削除対象の件数だけ出す）
  --keep-months N 保存済みの記録（YYYY-MM.jsonl）の保持期間（月）。既定 ${DEFAULT_KEEP_MONTHS}、0 で無効
                  （削除しない）。対象は記録ディレクトリ直下の通常ファイルだけで、
                  シンボリックリンク・別名・サブディレクトリは削除しない
  --public-url    公開 URL を差し替える（繰り返し可。ENV= で staging / production を指定）
  --health-url    ローカル /healthz を差し替える（繰り返し可。ENV= で指定）
  --help          この使い方を表示する
記録: ~/.local/state/mirai-sf/public-endpoint/YYYY-MM.jsonl（0600。ディレクトリ 0700）
終了コード: 0=すべて期待どおり / 1=確認の失敗・記録の失敗・保持期間の削除失敗 / 2=引数不正`;

/** URL を検証し、表示・記録用に資格情報・クエリ・ハッシュを落とした形にする。不正なら null。 */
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
  const host = safeHost(parsed.host);
  if (host === null) return null;
  const path = parsed.pathname === '' ? '/' : parsed.pathname;
  return {
    url: parsed.href,
    host,
    display: `${parsed.protocol}//${host}${path}`,
    origin: `${parsed.protocol}//${host}`,
  };
}

/** ホスト（hostname[:port]）として安全な形だけを返す。不正なら null。 */
function safeHost(value) {
  if (typeof value !== 'string' || value === '' || value.length > 260) return null;
  const matched = /^([a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?)(?::([0-9]{1,5}))?$/.exec(value);
  if (matched === null) return null;
  const hostname = matched[1];
  const port = matched[2];
  if (hostname.length > 253 || hostname.includes('..')) return null;
  for (const label of hostname.split('.')) {
    if (label === '' || label.length > 63 || label.startsWith('-') || label.endsWith('-')) return null;
  }
  if (port !== undefined && (Number(port) < 1 || Number(port) > 65535)) return null;
  return value;
}

/** 必須の後缀（*.cloudflareaccess.com）に一致するホストか。ホストだけを受け取る。 */
function isAccessHost(host) {
  return (
    typeof host === 'string' &&
    host.endsWith(ACCESS_HOST_SUFFIX) &&
    host.length > ACCESS_HOST_SUFFIX.length &&
    safeHost(host) !== null
  );
}

/** location から**ホスト名だけ**を取り出す（パス・クエリ・資格情報は捨てる）。不正なら null。 */
function locationHost(value) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const hostname = parsed.hostname.toLowerCase();
  if (hostname === '' || hostname.length > 253) return null;
  const withoutDot = hostname.endsWith('.') ? hostname.slice(0, -1) : hostname;
  return safeHost(withoutDot);
}

/** 指定値（ENV=URL）を環境へ割り当てる。位置引数は未割当の環境へ順に割り当てる。 */
function assignSpecs(specs, label) {
  const assigned = new Map();
  let positional = 0;
  for (const spec of specs) {
    const equals = spec.indexOf('=');
    let name;
    const value = equals >= 0 ? spec.slice(equals + 1) : spec;
    if (equals >= 0) {
      name = spec.slice(0, equals);
      if (!ENV_PATTERN.test(name) || !ENVIRONMENTS.some((environment) => environment.name === name)) {
        return { error: `${label} の環境名は staging か production です（値は出しません）` };
      }
      if (assigned.has(name)) return { error: `${label} の環境名が重複しています` };
    } else {
      while (positional < ENVIRONMENTS.length && assigned.has(ENVIRONMENTS[positional].name)) positional += 1;
      const environment = ENVIRONMENTS[positional];
      if (environment === undefined) return { error: `${label} は最大 ${ENVIRONMENTS.length} 個までです` };
      name = environment.name;
      positional += 1;
    }
    const clean = sanitizeUrl(value);
    if (clean === null) {
      return {
        error: `${label} は http(s) の URL で指定してください（資格情報・クエリ・フラグメントは不可。値は出しません）`,
      };
    }
    assigned.set(name, clean);
  }
  return { assigned };
}

function readTimeout() {
  const raw = process.env.MIRAI_SF_PUBLIC_ENDPOINT_TIMEOUT_MS;
  if (raw === undefined || raw === '') return { value: HTTP_TIMEOUT_MS };
  if (!/^[0-9]{1,5}$/.test(raw)) {
    return {
      error: `MIRAI_SF_PUBLIC_ENDPOINT_TIMEOUT_MS は ${MIN_TIMEOUT_MS}〜${MAX_TIMEOUT_MS} の整数で指定してください（値は出しません）`,
    };
  }
  const value = Number(raw);
  if (value < MIN_TIMEOUT_MS || value > MAX_TIMEOUT_MS) {
    return {
      error: `MIRAI_SF_PUBLIC_ENDPOINT_TIMEOUT_MS は ${MIN_TIMEOUT_MS}〜${MAX_TIMEOUT_MS} の整数で指定してください（値は出しません）`,
    };
  }
  return { value };
}

function parseArgs(argv) {
  const options = { json: false, dryRun: false, keepMonths: DEFAULT_KEEP_MONTHS, publicSpecs: [], healthSpecs: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--json') {
      options.json = true;
      continue;
    }
    if (arg === '--dry-run') {
      options.dryRun = true;
      continue;
    }
    if (arg === '--help' || arg === '-h') return { help: true };
    if (arg === '--keep-months') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) return { error: '--keep-months に値がありません' };
      index += 1;
      if (!/^[0-9]{1,4}$/.test(value) || Number(value) > MAX_KEEP_MONTHS) {
        return { error: `--keep-months は 0〜${MAX_KEEP_MONTHS} の整数で指定してください（値は出しません）` };
      }
      options.keepMonths = Number(value);
      continue;
    }
    if (arg === '--public-url' || arg === '--health-url') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) return { error: `${arg} に値がありません` };
      index += 1;
      if (arg === '--public-url') options.publicSpecs.push(value);
      else options.healthSpecs.push(value);
      continue;
    }
    return { error: '不明なオプションがあります（値は出しません）' };
  }
  const publicResolved = assignSpecs(options.publicSpecs, '--public-url');
  if (publicResolved.error) return { error: publicResolved.error };
  const healthResolved = assignSpecs(options.healthSpecs, '--health-url');
  if (healthResolved.error) return { error: healthResolved.error };
  options.targets = ENVIRONMENTS.map((environment) => {
    const publicOverride = publicResolved.assigned.get(environment.name);
    const healthOverride = healthResolved.assigned.get(environment.name);
    return {
      name: environment.name,
      tunnelUnit: environment.tunnelUnit,
      public: publicOverride ?? sanitizeUrl(environment.publicUrl),
      health: healthOverride ?? sanitizeUrl(environment.healthUrl),
    };
  });
  if (options.targets.some((target) => target.public === null || target.health === null)) {
    return { error: '監視対象の URL を解釈できません（値は出しません）' };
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

/** 公開 URL の 1 回の確認。失敗も 1 行として残せる形にする。本文は読まない。 */
async function probePublic(target, timeoutMs) {
  const record = {
    host: target.public.host,
    reachable: false,
    httpStatus: null,
    redirectHost: null,
    ok: false,
    error: null,
    ms: 0,
  };
  const started = performance.now();
  try {
    const response = await fetch(target.public.url, {
      method: 'GET',
      redirect: 'manual',
      headers: { accept: 'text/html' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    record.reachable = true;
    record.httpStatus = Number.isInteger(response.status) ? response.status : null;
    // 本文（Access のログイン画面）は読まない。ストリームを閉じるだけ。
    try {
      await response.body?.cancel();
    } catch {
      // 読まないこと自体が目的なので、キャンセルの失敗は無視する
    }
    const location = response.headers.get('location');
    if (location === null) {
      record.error = 'no-location';
    } else {
      const host = locationHost(location);
      if (host === null) {
        record.error = 'invalid-location';
      } else {
        record.redirectHost = host;
        if (response.status !== 302) record.error = 'unexpected-status';
        else if (!isAccessHost(host)) record.error = 'not-access-host';
        else record.ok = true;
      }
    }
  } catch (error) {
    record.error = describeFetchError(error);
  }
  record.ms = clampMs(performance.now() - started);
  return record;
}

/** ローカル /healthz の 1 回の確認。取り出すのは HTTP 200・status・db.ok だけ。 */
async function probeHealth(target, timeoutMs) {
  const record = { host: target.health.host, httpStatus: null, appStatus: null, dbOk: null, ok: false, error: null, ms: 0 };
  const started = performance.now();
  try {
    const response = await fetch(target.health.url, {
      method: 'GET',
      redirect: 'manual',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    record.httpStatus = Number.isInteger(response.status) ? response.status : null;
    if (response.status !== 200) {
      record.error = 'unexpected-status';
      try {
        await response.body?.cancel();
      } catch {
        // 本文は読まない
      }
    } else {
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
        if (text.length > MAX_BODY_BYTES) {
          record.error = 'body-too-large';
        } else {
          applyHealthBody(record, text);
        }
      }
    }
  } catch (error) {
    record.error = describeFetchError(error);
  }
  record.ms = clampMs(performance.now() - started);
  return record;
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
  const db = body.db;
  if (db !== null && typeof db === 'object' && !Array.isArray(db) && typeof db.ok === 'boolean') record.dbOk = db.ok;
  if (record.appStatus !== 'ok') record.error = 'status-not-ok';
  else if (record.dbOk !== true) record.error = record.dbOk === false ? 'db-not-ok' : 'db-unknown';
  else record.ok = true;
}

/** Cloudflare Tunnel の unit が active か。読むだけ（起動・停止はしない）。 */
function probeTunnel(target) {
  const record = { unit: target.tunnelUnit, state: null, ok: false, error: null };
  if (!UNIT_PATTERN.test(target.tunnelUnit)) {
    record.error = 'invalid-unit';
    return record;
  }
  const result = spawnSync('systemctl', ['--user', 'is-active', target.tunnelUnit], {
    encoding: 'utf8',
    timeout: SYSTEMCTL_TIMEOUT_MS,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (result.error) {
    const code = result.error.code;
    record.error = code === 'ENOENT' ? 'systemctl-unavailable' : 'systemctl-failed';
    return record;
  }
  const state = safeToken((result.stdout ?? '').trim(), TUNNEL_STATE_PATTERN);
  if (state === null) {
    record.error = 'invalid-state';
    return record;
  }
  record.state = state;
  if (result.status === 0 && state === 'active') {
    record.ok = true;
  } else {
    record.error = 'not-active';
  }
  return record;
}

/** 記録のオブジェクトを検証して、保存する形に整える。1 つでも検証できなければ null。 */
function normalizeRecord(record) {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) return null;
  const atMs = parseStrictIso(record.at);
  if (atMs === null || record.version !== RECORD_VERSION || record.tool !== TOOL) return null;

  /** JSON オブジェクト（配列でない）だけを受け付ける。 */
  const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  /** null または 100〜599 の整数。 */
  const statusOf = (value) => {
    if (value === null) return { valid: true, value: null };
    const valid = Number.isInteger(value) && value >= 100 && value <= 599;
    return valid ? { valid: true, value } : { valid: false };
  };
  /** null またはパターンに一致するトークン。 */
  const tokenOf = (value, pattern) => {
    if (value === null) return { valid: true, value: null };
    const safe = safeToken(value, pattern);
    return safe === null ? { valid: false } : { valid: true, value: safe };
  };
  const boolOf = (value) => (typeof value === 'boolean' ? { valid: true, value } : { valid: false });

  const normalized = { at: iso(atMs), version: RECORD_VERSION, tool: TOOL, public: {}, local: {}, tunnels: {} };

  for (const environment of ENVIRONMENTS) {
    const publicValue = record.public?.[environment.name];
    if (!isObject(publicValue)) return null;
    const host = safeHost(publicValue.host);
    const reachable = boolOf(publicValue.reachable);
    const httpStatus = statusOf(publicValue.httpStatus);
    const ok = boolOf(publicValue.ok);
    const error = tokenOf(publicValue.error, ERROR_PATTERN);
    const ms = nonNegativeInt(publicValue.ms);
    if (host === null || !reachable.valid || !httpStatus.valid || !ok.valid || !error.valid || ms === null) return null;
    let redirectHost = null;
    if (publicValue.redirectHost !== null) {
      const redirect = safeHost(publicValue.redirectHost);
      if (redirect === null) return null;
      redirectHost = redirect;
    }
    normalized.public[environment.name] = {
      host,
      reachable: reachable.value,
      httpStatus: httpStatus.value,
      redirectHost,
      ok: ok.value,
      error: error.value,
      ms,
    };

    const localValue = record.local?.[environment.name];
    if (!isObject(localValue)) return null;
    const localHost = safeHost(localValue.host);
    const localStatus = statusOf(localValue.httpStatus);
    const appStatus = tokenOf(localValue.appStatus, APP_STATUS_PATTERN);
    const localOk = boolOf(localValue.ok);
    const localError = tokenOf(localValue.error, ERROR_PATTERN);
    const localMs = nonNegativeInt(localValue.ms);
    let dbOk = null;
    if (localValue.dbOk !== null) {
      const value = boolOf(localValue.dbOk);
      if (!value.valid) return null;
      dbOk = value.value;
    }
    if (localHost === null || !localStatus.valid || !appStatus.valid || !localOk.valid || !localError.valid || localMs === null) {
      return null;
    }
    normalized.local[environment.name] = {
      host: localHost,
      httpStatus: localStatus.value,
      appStatus: appStatus.value,
      dbOk,
      ok: localOk.value,
      error: localError.value,
      ms: localMs,
    };

    const tunnelValue = record.tunnels?.[environment.name];
    if (!isObject(tunnelValue)) return null;
    const unit = safeToken(tunnelValue.unit, UNIT_PATTERN);
    const tunnelState = tokenOf(tunnelValue.state, TUNNEL_STATE_PATTERN);
    const tunnelOk = boolOf(tunnelValue.ok);
    const tunnelError = tokenOf(tunnelValue.error, ERROR_PATTERN);
    if (unit === null || !tunnelState.valid || !tunnelOk.valid || !tunnelError.valid) return null;
    normalized.tunnels[environment.name] = {
      unit,
      state: tunnelState.value,
      ok: tunnelOk.value,
      error: tunnelError.value,
    };
  }

  if (typeof record.ok !== 'boolean') return null;
  normalized.ok = record.ok;
  // すべての ok が真なら全体も真、1 つでも偽なら全体も偽（記録の食い違いを残さない）
  if (record.ok !== allOk(normalized)) return null;
  return normalized;
}

/** 3 系統すべてが ok か。 */
function allOk(record) {
  const groups = ['public', 'local', 'tunnels'];
  for (const group of groups) {
    for (const environment of ENVIRONMENTS) {
      const value = record[group]?.[environment.name];
      if (value === undefined || value.ok !== true) return false;
    }
  }
  return true;
}

/** 追記先（JST の月）を返す。 */
function stateTarget(nowMs) {
  const dir = process.env.MIRAI_SF_PUBLIC_ENDPOINT_DIR || join(homedir(), '.local/state/mirai-sf/public-endpoint');
  const month = new Date(nowMs + 9 * 60 * 60 * 1000).toISOString().slice(0, 7);
  return { dir, month, file: join(dir, `${month}.jsonl`) };
}

/** 当月（JST）を月番号（年 * 12 + 月 - 1）で返す。 */
function jstMonthIndex(nowMs) {
  const date = new Date(nowMs + 9 * 60 * 60 * 1000);
  return date.getUTCFullYear() * 12 + date.getUTCMonth();
}

/** 月番号を YYYY-MM にする。 */
function monthLabel(index) {
  return `${String(Math.floor(index / 12)).padStart(4, '0')}-${String((index % 12) + 1).padStart(2, '0')}`;
}

/**
 * 保持期間（B4-5）を超えた月次記録を削除する。値の検証と削除だけを行い、記録の追記はしない。
 *   対象: dir 直下の YYYY-MM.jsonl に一致する**通常ファイル**だけ。
 *   除外: シンボリックリンク（リンク先を消さない）・別名のファイル・サブディレクトリ・月として不正な名前。
 *   境界: 「keepMonths か月前」ちょうどの月は残し、それより古い月を消す。
 *   dryRun: 削除せず、対象件数（wouldDelete）だけを数える。
 *   戻り値の error: null=正常 / 'state-dir-unreadable' / 'state-dir-not-directory' / 'delete-failed'
 */
function pruneOldRecords(dir, keepMonths, nowMs, dryRun) {
  const result = {
    enabled: keepMonths > 0,
    keepMonths,
    cutoffMonth: null,
    deleted: 0,
    wouldDelete: 0,
    failed: 0,
    error: null,
  };
  if (keepMonths === 0) return result;
  const cutoff = jstMonthIndex(nowMs) - keepMonths;
  // 基準月が 1970 年より前になる極端な指定では、比較できる月が無いので何も消さない
  if (cutoff < 0) return result;
  result.cutoffMonth = monthLabel(cutoff);

  let dirStat;
  try {
    dirStat = lstatSync(dir);
  } catch (error) {
    // まだ記録ディレクトリが無い（初回）だけは正常。それ以外は削除できない状態として扱う
    if (error && error.code === 'ENOENT') return result;
    result.error = 'state-dir-unreadable';
    return result;
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    // リンク先をたどって削除しない（追記側でも書かない）
    result.error = 'state-dir-not-directory';
    return result;
  }

  let names;
  try {
    names = readdirSync(dir);
  } catch {
    result.error = 'state-dir-unreadable';
    return result;
  }
  for (const name of names) {
    const matched = RECORD_FILE_PATTERN.exec(name);
    if (matched === null) continue;
    const year = Number(matched[1]);
    const month = Number(matched[2]);
    // 月として不正な名前（2020-13 など）は「月次記録」ではないので消さない
    if (year < 1970 || month < 1 || month > 12) continue;
    // keepMonths か月前ちょうどは残す（それより古い月だけ削除する）
    if (year * 12 + (month - 1) >= cutoff) continue;
    const file = join(dir, name);
    let fileStat;
    try {
      fileStat = lstatSync(file);
    } catch (error) {
      if (error && error.code === 'ENOENT') continue;
      result.failed += 1;
      continue;
    }
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) continue;
    if (dryRun) {
      result.wouldDelete += 1;
      continue;
    }
    try {
      unlinkSync(file);
      result.deleted += 1;
    } catch {
      result.failed += 1;
    }
  }
  if (result.failed > 0) result.error = 'delete-failed';
  return result;
}

/** 保持期間の結果を 1 行で表示する（削除した件数・基準月だけ。ファイル名の一覧は出さない）。 */
function printRetention(retention, dryRun) {
  if (!retention.enabled) {
    console.log('保持期間    : 無効（--keep-months 0）。古い記録は削除しません');
    return;
  }
  if (retention.error === 'state-dir-not-directory') {
    console.log('保持期間    : 削除しません（記録ディレクトリが通常のディレクトリではありません）');
    return;
  }
  if (retention.error === 'state-dir-unreadable') {
    console.log('保持期間    : 削除できません（記録ディレクトリを読めません）');
    return;
  }
  const base = `keep-months=${retention.keepMonths}、基準月 ${show(retention.cutoffMonth)} より前`;
  if (dryRun) {
    console.log(`保持期間    : 削除対象 ${retention.wouldDelete} 件（${base}。--dry-run のため削除しない）`);
    return;
  }
  console.log(`保持期間    : 古い記録を削除 ${retention.deleted} 件（${base}。対象は YYYY-MM.jsonl の通常ファイルのみ）`);
  if (retention.failed > 0) {
    console.log(`保持期間の失敗: 削除に失敗 ${retention.failed} 件（権限等。ファイルは残っています）`);
  }
}

/** ~ 表記にする（ホーム配下だけ。パスは固定の運用パスなので秘密ではない）。 */
function displayPath(path) {
  const home = homedir();
  return path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

/**
 * 1 行を追記する。ディレクトリ 0700・ファイル 0600・シンボリックリンク不可。
 * 書けなければ例外にする（黙って捨てない）。
 */
function appendRecord(target, record) {
  mkdirSync(target.dir, { recursive: true, mode: 0o700 });
  const dirStat = lstatSync(target.dir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) throw new Error('記録ディレクトリがディレクトリではありません');
  chmodSync(target.dir, 0o700);

  let fileStat = null;
  try {
    fileStat = lstatSync(target.file);
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw new Error('記録ファイルの状態を取得できません');
  }
  if (fileStat !== null) {
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) throw new Error('記録ファイルが通常ファイルではありません');
    if (fileStat.size > MAX_FILE_BYTES) throw new Error('記録ファイルが大きすぎます');
  }

  const line = `${JSON.stringify(record)}\n`;
  if (line.length > MAX_RECORD_BYTES) throw new Error('記録が長すぎます');
  appendFileSync(target.file, line, { mode: 0o600 });
  chmodSync(target.file, 0o600);
}

function show(value) {
  return value === null || value === undefined ? '-' : String(value);
}

function printPublic(name, entry, target) {
  if (!entry.reachable) {
    console.log(`${name.padEnd(11)}: GET ${target.public.origin} → 到達できません（${show(entry.error)}）`);
    return;
  }
  const redirect = entry.redirectHost === null ? 'リダイレクト先なし' : `Access ホスト ${entry.redirectHost}`;
  const verdict = entry.ok ? 'OK' : `NG: ${show(entry.error)}`;
  console.log(`${name.padEnd(11)}: GET ${target.public.origin} → ${show(entry.httpStatus)} ${redirect}（${verdict}）`);
}

function printLocal(name, entry, target) {
  const verdict = entry.ok ? 'OK' : `NG: ${show(entry.error)}`;
  console.log(
    `${name.padEnd(11)}: GET ${target.health.display} → ${show(entry.httpStatus)} status=${show(entry.appStatus)} db.ok=${show(entry.dbOk)}（${verdict}）`,
  );
}

function printTunnel(name, entry) {
  const verdict = entry.ok ? 'OK' : `NG: ${show(entry.error)}`;
  console.log(`${name.padEnd(11)}: ${entry.unit} → ${show(entry.state)}（${verdict}）`);
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log(USAGE);
    return 0;
  }
  if (parsed.error) {
    console.error(`public-endpoint-check: ${parsed.error}`);
    console.error(USAGE);
    return EXIT_USAGE;
  }
  const timeout = readTimeout();
  if (timeout.error) {
    console.error(`public-endpoint-check: ${timeout.error}`);
    console.error(USAGE);
    return EXIT_USAGE;
  }
  const options = parsed.options;
  const now = Date.now();

  const record = {
    at: iso(now),
    version: RECORD_VERSION,
    tool: TOOL,
    public: {},
    local: {},
    tunnels: {},
  };
  for (const target of options.targets) {
    record.public[target.name] = await probePublic(target, timeout.value);
    record.local[target.name] = await probeHealth(target, timeout.value);
    record.tunnels[target.name] = probeTunnel(target);
  }
  record.ok = allOk(record);

  const normalized = normalizeRecord(record);
  if (normalized === null) {
    console.error('public-endpoint-check: 記録の値が検証できません（保存しません）');
    return 1;
  }

  const target = stateTarget(now);
  // 保持期間は追記の前に適用する（当日の月は必ず基準月より新しいので、これから書くファイルは対象にならない）。
  // 削除に失敗しても記録は行い、終了コードで知らせる（失敗を隠さない）。
  const retention = pruneOldRecords(target.dir, options.keepMonths, now, options.dryRun);
  let recorded = false;
  let writeError = null;
  if (options.dryRun) {
    // 記録しない（ディレクトリも作らない）
  } else {
    try {
      appendRecord(target, normalized);
      recorded = true;
    } catch {
      writeError = '記録に失敗しました（書き込み先の権限等。パスはホーム配下の固定パスのみ表示）';
    }
  }

  const payload = {
    ...normalized,
    dryRun: options.dryRun,
    recorded,
    file: options.dryRun ? '（--dry-run のため書き込みません）' : recorded ? displayPath(target.file) : null,
    writeError,
    retention,
    note: '公開 URL はリダイレクトを追わず、location のホストだけを記録する（クエリ・パス・本文は記録しない）。目標の合否判定はしない',
  };

  if (options.json) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    console.log('# 外部外形監視（公開 URL・ローカル /healthz・Cloudflare Tunnel）');
    console.log(`生成        : ${payload.at}${options.dryRun ? '（--dry-run。記録しない）' : ''}`);
    for (const target_ of options.targets) {
      printPublic(target_.name, normalized.public[target_.name], target_);
    }
    for (const target_ of options.targets) {
      printLocal(target_.name, normalized.local[target_.name], target_);
    }
    for (const target_ of options.targets) {
      printTunnel(target_.name, normalized.tunnels[target_.name]);
    }
    console.log(
      `記録        : ${recorded ? `${displayPath(target.file)}（0600）` : options.dryRun ? '--dry-run のため書き込みません' : '（記録できませんでした）'}`,
    );
    if (writeError !== null) console.log(`記録の失敗  : ${writeError}`);
    printRetention(retention, options.dryRun);
    console.log(
      `判定        : ${payload.ok && retention.error === null ? 'OK（3 系統すべて期待どおり）' : 'NG（失敗した確認があります。上の error を確認）'}`,
    );
    console.log(`\n注記: ${payload.note}`);
  }

  // 保持期間の削除失敗も exit 1（確認・記録が成功していても、古い記録が残っている状態を成功にしない）
  return payload.ok && (options.dryRun || recorded) && retention.error === null ? 0 : 1;
}

process.exitCode = await main();
