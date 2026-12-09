#!/usr/bin/env node
/**
 * バックアップ（dump と manifest）を Cloudflare R2 へ送るオフサイト送信。
 *
 *   node scripts/ops/offsite-r2.mjs <dump> <manifest>
 *
 * `scripts/ops/backup.sh` の `MIRAI_SF_OFFSITE_CMD` から呼ばれる。失敗したら非 0 で終わる
 * （backup.sh はローカルの成功を保ちつつ終了コード 4 で unit を failed にする）。
 *
 * 環境変数:
 *   MIRAI_SF_R2_BUCKET  送り先バケット（既定 mirai-sf-prod-backups。非公開）
 *   MIRAI_SF_R2_PREFIX  オブジェクトの接頭辞（既定 mirai_sf_prod）
 *   MIRAI_SF_WRANGLER   wrangler のパス（既定: PATH → ~/.nvm/versions/node/<ver>/bin/wrangler）
 *   MIRAI_SF_OFFSITE_RETRY_ATTEMPTS   1 ファイルあたりの最大試行回数（既定 3、1〜5）
 *   MIRAI_SF_OFFSITE_RETRY_DELAY_MS   再試行の待ち時間の基準（既定 2000ms、0〜60000。attempt-1 倍）
 *
 * 失敗の扱い（B11-3）:
 *   - 送信（put）と読み戻し検証（get・サイズ・SHA-256）を 1 つの試行として、最大 ATTEMPTS 回まで
 *     再試行する（503・タイムアウト・認証トークンの一時的な更新失敗などの過渡的な失敗を想定）。
 *   - それでも失敗したら非 0 で終わる（backup.sh が exit 4 で unit を failed にする。B11-3 の実測では
 *     8 件の未送信 dump はすべてこの経路で OnFailure に記録されていた）。
 *   - 失敗理由は wrangler の stderr から**分類だけ**を出す（HTTP ステータス・API の code・既知の文言・
 *     wrangler のログのパス）。URL・アカウント ID・バケット/キー以外の識別子・認証情報は出さない。
 *   - **過去に失敗した dump の再送はしない**（次回は新しい dump を送る。再送は運用判断。`docs/production/100`）。
 *
 * 認証は wrangler のログイン（OAuth。人間のアカウント）に依存する。R2 の S3 資格情報
 * （アクセスキー）が用意できたら、rclone 等へ差し替える（docs/production/02-runbook.md §5）。
 * 秘密・バケットの資格情報は出力しない。
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

const [dump, manifest] = process.argv.slice(2);
if (!dump || !manifest) {
  console.error('使い方: offsite-r2.mjs <dump> <manifest>');
  process.exit(2);
}
for (const path of [dump, manifest]) {
  if (!existsSync(path)) {
    console.error(`offsite-r2: ファイルがありません: ${path}`);
    process.exit(2);
  }
}

const bucket = process.env.MIRAI_SF_R2_BUCKET || 'mirai-sf-prod-backups';
const prefix = (process.env.MIRAI_SF_R2_PREFIX || 'mirai_sf_prod').replace(/^\/+|\/+$/g, '');

/** wrangler を探す。systemd の PATH には nvm の bin が入っていないことがある。 */
function resolveWrangler() {
  if (process.env.MIRAI_SF_WRANGLER) return process.env.MIRAI_SF_WRANGLER;
  for (const dir of (process.env.PATH || '').split(':')) {
    if (!dir) continue;
    const candidate = join(dir, 'wrangler');
    if (existsSync(candidate)) return candidate;
  }
  const nvmRoot = join(homedir(), '.nvm', 'versions', 'node');
  if (existsSync(nvmRoot)) {
    const versions = readdirSync(nvmRoot).sort().reverse();
    for (const version of versions) {
      const candidate = join(nvmRoot, version, 'bin', 'wrangler');
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

const wrangler = resolveWrangler();
if (!wrangler) {
  console.error('offsite-r2: wrangler が見つかりません（MIRAI_SF_WRANGLER でパスを指定してください）');
  process.exit(2);
}

/** 整数の環境変数を読む（範囲外・不正は null。値は表示しない）。 */
function readIntEnv(name, fallback, min, max) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  if (!/^[0-9]{1,6}$/.test(raw)) return null;
  const value = Number(raw);
  return value >= min && value <= max ? value : null;
}

const MAX_ATTEMPTS = readIntEnv('MIRAI_SF_OFFSITE_RETRY_ATTEMPTS', 3, 1, 5);
const RETRY_DELAY_MS = readIntEnv('MIRAI_SF_OFFSITE_RETRY_DELAY_MS', 2000, 0, 60_000);
if (MAX_ATTEMPTS === null) {
  console.error('offsite-r2: MIRAI_SF_OFFSITE_RETRY_ATTEMPTS は 1〜5 の整数で指定してください（値は出しません）');
  process.exit(2);
}
if (RETRY_DELAY_MS === null) {
  console.error('offsite-r2: MIRAI_SF_OFFSITE_RETRY_DELAY_MS は 0〜60000 の整数で指定してください（値は出しません）');
  process.exit(2);
}

/**
 * wrangler に渡す環境。systemd ユーザー環境には別用途の CLOUDFLARE_API_TOKEN が入っていることがあり、
 * 期限切れだと OAuth（wrangler login）より優先されて 401 になる。明示許可があるとき以外は外す。
 */
function wranglerEnv() {
  const env = { ...process.env };
  if (!process.env.MIRAI_SF_R2_API_TOKEN) delete env.CLOUDFLARE_API_TOKEN;
  return env;
}

function run(args, maxBuffer) {
  const result = spawnSync(wrangler, args, { env: wranglerEnv(), maxBuffer: maxBuffer ?? 16 * 1024 * 1024 });
  return { code: result.status ?? 1, stdout: result.stdout, stderr: result.stderr?.toString('utf8') ?? '' };
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

/** wrangler の stderr から、秘密・URL・ID を含まない範囲の「分類」だけを取り出す。 */
function classifyWranglerError(stderr) {
  const text = typeof stderr === 'string' ? stderr : '';
  const parts = [];
  const status = /-\s+(\d{3}):\s*([^;\n]+)/.exec(text);
  if (status) parts.push(`HTTP ${status[1]} ${status[2].trim()}`);
  const apiCode = /"code"\s*:\s*(\d+)/.exec(text);
  if (apiCode) parts.push(`API code ${apiCode[1]}`);
  if (/auth token has expired/i.test(text)) parts.push('認証トークンの更新に失敗');
  if (/timed out/i.test(text)) parts.push('API タイムアウト');
  if (/non-interactive environment/i.test(text)) parts.push('非対話環境で認証情報が無い');
  if (/not found/i.test(text)) parts.push('オブジェクトが見つからない');
  let detail = parts.length > 0 ? parts.join(' / ') : '理由は wrangler のログを確認（本文は秘密を含み得るため出しません）';
  const logPath = /Logs were written to "([^"\n]+)"/.exec(text);
  if (logPath) detail += `（wrangler ログ: ${logPath[1]}）`;
  return detail;
}

function sleep(ms) {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

/**
 * 1 ファイルを送り、置いた実体を読み戻して SHA-256 とサイズの一致を確かめる。
 * 過渡的な失敗（503・タイムアウト・認証の一時的な更新失敗など）は最大 MAX_ATTEMPTS 回まで再試行する。
 * 失敗理由は wrangler の stderr から分類だけを取り出して返す（URL・ID・認証情報は出さない）。
 */
async function upload(file) {
  const key = `${prefix}/${basename(file)}`;
  const bytes = readFileSync(file);
  const size = bytes.length;
  const digest = sha256(bytes);
  let why = '';
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    if (attempt > 1) {
      const delay = RETRY_DELAY_MS * (attempt - 1);
      console.error(`offsite-r2: 再試行します key=${key}（${attempt}/${MAX_ATTEMPTS} 回目、${delay}ms 待機）`);
      await sleep(delay);
    }
    const put = run(['r2', 'object', 'put', `${bucket}/${key}`, '--file', file, '--remote']);
    if (put.code !== 0) {
      why = `put: ${classifyWranglerError(put.stderr)}`;
      continue;
    }

    // R2 に置いた実体を読み戻す（読み戻しは小さい dump を前提にしている）
    const get = run(['r2', 'object', 'get', `${bucket}/${key}`, '--remote', '--pipe'], size * 2 + 1024 * 1024);
    if (get.code !== 0) {
      why = `get: ${classifyWranglerError(get.stderr)}`;
      continue;
    }
    const got = Buffer.isBuffer(get.stdout) ? get.stdout : Buffer.from(String(get.stdout ?? ''));
    if (got.length !== size) {
      why = `サイズ不一致 got=${got.length} want=${size}`;
      continue;
    }
    const gotDigest = sha256(got);
    if (gotDigest !== digest) {
      why = `SHA-256 不一致 got=${gotDigest.slice(0, 12)} want=${digest.slice(0, 12)}`;
      continue;
    }

    return { ok: true, key, size, sha256: digest };
  }
  return { ok: false, key, why: `${why}（${MAX_ATTEMPTS} 回試行して失敗）` };
}

const results = [];
for (const file of [dump, manifest]) {
  results.push(await upload(file));
}
for (const result of results) {
  if (!result.ok) {
    console.error(`offsite-r2: 失敗 key=${result.key} (${result.why})`);
    process.exit(1);
  }
}
// 後から「R2 から復元する訓練」ができるよう、送った鍵とハッシュを dump の隣に残す（0600）。
const marker = `${dump}.r2.json`;
writeFileSync(
  marker,
  `${JSON.stringify(
    {
      bucket,
      uploadedAt: new Date().toISOString(),
      dump: { key: results[0].key, size: results[0].size, sha256: results[0].sha256 },
      manifest: { key: results[1].key, size: results[1].size, sha256: results[1].sha256 },
    },
    null,
    2,
  )}\n`,
  { mode: 0o600 },
);

console.log(
  `offsite-r2 OK bucket=${bucket} keys=${results.map((r) => r.key).join(',')} bytes=${results.map((r) => r.size).join(',')} sha256=${results.map((r) => r.sha256.slice(0, 12)).join(',')} marker=${basename(marker)}`,
);
