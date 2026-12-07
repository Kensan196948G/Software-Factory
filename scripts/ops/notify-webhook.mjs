#!/usr/bin/env node
/**
 * 失敗通知の外部送信（HTTP webhook）。依存なし・1 ファイルで完結する（ワークツリー外へコピーしても動く）。
 *
 * 呼ばれ方（deploy/systemd/mirai-sf-onfailure.body.sh）:
 *   MIRAI_SF_NOTIFY_CMD <unit> <result> <at>
 *   本文は `timeout 30 "$cmd" "$unit" "$result" "$ts"` で実行し、標準出力・標準エラーを捨てる。
 *   MIRAI_SF_NOTIFY_CMD は「引数なしの絶対パス 1 つ」なので、このスクリプト自身を実行可能にして指定する。
 *
 * 設定（環境変数。宛先・秘密は ~/.config/mirai-sf/notify.env（0600）だけに置く）:
 *   MIRAI_SF_NOTIFY_URL        必須。http:// または https://。
 *                              クエリ（?）・資格情報（user:pass@）・フラグメント（#）を含む URL は拒否する。
 *   MIRAI_SF_NOTIFY_TIMEOUT_MS 任意。1〜30000（ミリ秒）。既定 5000。
 *
 * 送るもの: POST <URL> へ JSON `{"at":"…","unit":"…","result":"…"}`（Content-Type: application/json）。
 *   - リダイレクトは追わない（3xx は失敗として扱う）。
 *   - 応答本文は読まない（サイズ・内容に依存しない）。2xx だけを成功とする。
 *   - 送信先 URL（パスを含む）・応答本文・設定値は、成功・失敗とも出力しない（journal へ漏らさない）。
 *     失敗理由は「タイムアウト」「接続失敗（code=…）」「status=…」だけを出す。
 *
 * 終了コード:
 *   0 = 送信 OK（2xx）
 *   1 = 送信失敗（接続失敗・タイムアウト・2xx 以外）
 *   2 = 引数または設定が不正（送信しない）
 *
 * 使い方（手動の疎通確認。宛先は各自の notify.env の値に読み替える）:
 *   MIRAI_SF_NOTIFY_URL=https://alerts.example.com/hooks/mirai-sf \
 *     node scripts/ops/notify-webhook.mjs mirai-sf-prod-backup.service exit-code 2026-12-08T00:00:00Z
 */
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

const EXIT_OK = 0;
const EXIT_SEND_FAILED = 1;
const EXIT_USAGE = 2;

const DEFAULT_TIMEOUT_MS = 5000;
const MAX_TIMEOUT_MS = 30_000;
const MAX_URL_LENGTH = 2048;
const LOG_PREFIX = '[mirai-sf-notify-webhook]';
const USER_AGENT = 'mirai-sf-notify-webhook/1';

// 本文（mirai-sf-onfailure.body.sh）が unit 名・result に課すのと同じ形式を要求する。
const UNIT_PATTERN = /^[A-Za-z0-9@._:-]{1,256}$/;
const RESULT_PATTERN = /^[a-z-]{1,40}$/;
const AT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
// 制御文字・空白（URL に紛れると設定ミスに気づけないため拒否する）
const CONTROL_OR_SPACE_PATTERN = /[\u0000-\u0020\u007f]/;

const USAGE = `使い方: MIRAI_SF_NOTIFY_URL=<http(s)://…> node notify-webhook.mjs <unit> <result> <at>
  <unit>    失敗した unit 名（例: mirai-sf-prod-backup.service）
  <result>  失敗理由（例: exit-code / timeout / unknown）
  <at>      UTC の時刻（例: 2026-12-08T00:00:00Z）
環境変数:
  MIRAI_SF_NOTIFY_URL        必須。http:// または https://（クエリ・資格情報・フラグメント不可）
  MIRAI_SF_NOTIFY_TIMEOUT_MS 任意。1〜${MAX_TIMEOUT_MS}（既定 ${DEFAULT_TIMEOUT_MS}）
終了コード: 0=送信 OK / 1=送信失敗 / 2=引数・設定不正`;

/** 引数を検証する。不正でも値は出力しない（unit 名・result・at は外部由来のため）。 */
function parseArgs(argv) {
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) return { help: true };
  if (argv.length !== 3) return { error: 'unit・result・at の 3 つの引数が必要です（値は表示しません）' };
  const [unit, result, at] = argv;
  if (typeof unit !== 'string' || !UNIT_PATTERN.test(unit)) {
    return { error: 'unit 名の形式が不正です（値は表示しません）' };
  }
  if (typeof result !== 'string' || !RESULT_PATTERN.test(result)) {
    return { error: 'result の形式が不正です（値は表示しません）' };
  }
  if (typeof at !== 'string' || !isIsoUtc(at)) {
    return { error: 'at は YYYY-MM-DDTHH:MM:SSZ の UTC 時刻で指定してください（値は表示しません）' };
  }
  return { payload: { at, unit, result } };
}

/** 実在する日時だけを受け付ける（2026-02-31 のような繰り上がりを拒否する）。 */
function isIsoUtc(value) {
  if (!AT_PATTERN.test(value)) return false;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return false;
  return parsed.toISOString().replace('.000Z', 'Z') === value;
}

/**
 * MIRAI_SF_NOTIFY_URL を検証する。
 * 秘密が URL のクエリ・資格情報に載ると、ログ・プロキシ・ブラウザ履歴へ漏れるため受け付けない。
 * エラー文言には値を含めない（値そのものが秘密になり得る）。
 */
function parseUrl(raw) {
  if (typeof raw !== 'string' || raw === '') {
    return { error: 'MIRAI_SF_NOTIFY_URL が未設定です（送信しません）' };
  }
  if (raw.length > MAX_URL_LENGTH) {
    return { error: `MIRAI_SF_NOTIFY_URL が長すぎます（${MAX_URL_LENGTH} 文字以下。値は表示しません）` };
  }
  if (CONTROL_OR_SPACE_PATTERN.test(raw)) {
    return { error: 'MIRAI_SF_NOTIFY_URL に空白・制御文字があります（値は表示しません）' };
  }
  if (raw.includes('?')) {
    return { error: 'MIRAI_SF_NOTIFY_URL にクエリ（?）は使えません（秘密の漏えいを避けるため。値は表示しません）' };
  }
  if (raw.includes('#')) {
    return { error: 'MIRAI_SF_NOTIFY_URL にフラグメント（#）は使えません（値は表示しません）' };
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    return { error: 'MIRAI_SF_NOTIFY_URL が URL として解釈できません（値は表示しません）' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { error: 'MIRAI_SF_NOTIFY_URL は http:// または https:// で指定してください（値は表示しません）' };
  }
  if (url.username !== '' || url.password !== '') {
    return { error: 'MIRAI_SF_NOTIFY_URL に資格情報（user:pass@）を含めないでください（値は表示しません）' };
  }
  if (url.hostname === '') {
    return { error: 'MIRAI_SF_NOTIFY_URL にホスト名がありません（値は表示しません）' };
  }
  if (url.search !== '') {
    return { error: 'MIRAI_SF_NOTIFY_URL にクエリ（?）は使えません（秘密の漏えいを避けるため。値は表示しません）' };
  }
  return { url };
}

/** MIRAI_SF_NOTIFY_TIMEOUT_MS を検証する。未設定（空文字を含む）は既定値。 */
function parseTimeout(raw) {
  if (raw === undefined || raw === '') return { timeoutMs: DEFAULT_TIMEOUT_MS };
  if (!/^[0-9]{1,5}$/.test(raw)) {
    return { error: `MIRAI_SF_NOTIFY_TIMEOUT_MS は 1〜${MAX_TIMEOUT_MS} の整数（ミリ秒）で指定してください（値は表示しません）` };
  }
  const timeoutMs = Number(raw);
  if (timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    return { error: `MIRAI_SF_NOTIFY_TIMEOUT_MS は 1〜${MAX_TIMEOUT_MS} の整数（ミリ秒）で指定してください（値は表示しません）` };
  }
  return { timeoutMs };
}

/** エラーから安全に表示できるコードだけを取り出す（メッセージには URL が入り得るため使わない）。 */
function errorCode(error) {
  const code = error !== null && typeof error === 'object' && 'code' in error ? error.code : undefined;
  return typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code) ? code : '';
}

/**
 * JSON を POST する。応答のステータスだけを見る（本文は読まない・リダイレクトは追わない）。
 * 戻り値: { status } / { timeout: true } / { code }（code は空文字可）
 */
function postJson(url, payload, timeoutMs) {
  const body = JSON.stringify(payload);
  const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolvePromise) => {
    let settled = false;
    let timedOut = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolvePromise(result);
    };
    const req = request(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
        accept: 'application/json',
        'user-agent': USER_AGENT,
      },
    });
    // 無応答・無通信が続いたときだけ打ち切る（本文側の timeout 30 より内側で終わる）。
    req.setTimeout(timeoutMs, () => {
      timedOut = true;
      req.destroy();
    });
    req.on('response', (res) => {
      const status = res.statusCode ?? 0;
      res.on('error', () => {});
      // 応答本文は読まない（内容の検証はせず、サイズにも依存しない）。ヘッダを受けた時点で成否を決める。
      res.destroy();
      finish({ status });
    });
    req.on('error', (error) => {
      if (timedOut) {
        finish({ timeout: true });
        return;
      }
      finish({ code: errorCode(error) });
    });
    req.end(body);
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(`${USAGE}\n`);
    return EXIT_OK;
  }
  if (args.error) {
    console.error(`${LOG_PREFIX} ${args.error}`);
    return EXIT_USAGE;
  }
  const target = parseUrl(process.env.MIRAI_SF_NOTIFY_URL);
  if (target.error) {
    console.error(`${LOG_PREFIX} ${target.error}`);
    return EXIT_USAGE;
  }
  const timeout = parseTimeout(process.env.MIRAI_SF_NOTIFY_TIMEOUT_MS);
  if (timeout.error) {
    console.error(`${LOG_PREFIX} ${timeout.error}`);
    return EXIT_USAGE;
  }

  const result = await postJson(target.url, args.payload, timeout.timeoutMs);
  if (result.status !== undefined) {
    if (result.status >= 200 && result.status <= 299) {
      console.log(`${LOG_PREFIX} 送信 OK（status=${result.status}）`);
      return EXIT_OK;
    }
    console.error(`${LOG_PREFIX} 送信に失敗しました（status=${result.status}。2xx 以外は失敗として扱います）`);
    return EXIT_SEND_FAILED;
  }
  if (result.timeout) {
    console.error(`${LOG_PREFIX} 送信に失敗しました（${timeout.timeoutMs}ms でタイムアウト）`);
    return EXIT_SEND_FAILED;
  }
  const codeSuffix = result.code === '' ? '' : ` code=${result.code}`;
  console.error(`${LOG_PREFIX} 送信に失敗しました（送信先へ接続できません${codeSuffix}）`);
  return EXIT_SEND_FAILED;
}

try {
  process.exitCode = await main();
} catch {
  // 予期しない例外のスタックには設定値が混ざり得るため、出さずに失敗として扱う。
  console.error(`${LOG_PREFIX} 予期しないエラーで送信できませんでした（詳細は表示しません）`);
  process.exitCode = EXIT_SEND_FAILED;
}
