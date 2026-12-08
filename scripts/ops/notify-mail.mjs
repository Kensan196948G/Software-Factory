#!/usr/bin/env node
/**
 * 失敗通知の外部送信（メール・SMTP）。nodemailer を使う。
 *
 * 呼ばれ方（deploy/systemd/mirai-sf-onfailure.body.sh）:
 *   MIRAI_SF_NOTIFY_CMD <unit> <result> <at>
 *   本文は `timeout 30 "$cmd" "$unit" "$result" "$ts"` で実行し、標準出力・標準エラーを捨てる。
 *   MIRAI_SF_NOTIFY_CMD は「引数なしの絶対パス 1 つ」なので、このスクリプトを直接指定せず、
 *   実行可能なラッパー（notify-mail-run.sh）を指定する。ラッパーが notify.env を「値として」読み、
 *   環境変数にしてからこのスクリプトを exec する（unit には EnvironmentFile= が無いため）。
 *
 * 依存: nodemailer（package.json の dependencies）。このスクリプトは node_modules が解決できる位置に置く
 *   （配備済みリリースツリーの scripts/ops/ など）。~/.local/bin へ単体コピーすると解決できない。
 *   nodemailer を解決できない場合は、送信せず exit 2（「置き場所が違う」と分かるメッセージだけ出す）。
 *
 * 設定（環境変数。宛先・秘密は ~/.config/mirai-sf/notify.env（0600）だけに置く）:
 *   MIRAI_SF_NOTIFY_MAIL_TO   必須。カンマ区切りのメールアドレス（1〜20 件）。
 *   MIRAI_SF_NOTIFY_MAIL_FROM 任意。既定は mirai-sf@localhost。
 *   MIRAI_SF_SMTP_HOST        SMTP ホスト。未設定なら「設定なし」= 送信せず exit 2。
 *   MIRAI_SF_SMTP_PORT        任意。1〜65535。既定 587。
 *   MIRAI_SF_SMTP_SECURE      任意。true / false。既定 false（STARTTLS を使う）。
 *   MIRAI_SF_SMTP_REQUIRE_TLS 任意。true / false（1 / 0）。既定 true（STARTTLS を強制する）。
 *                              平文のテスト用 SMTP にだけ 0 を指定する（本番では既定のまま）。
 *   MIRAI_SF_SMTP_USER        任意。設定するときは PASS も必要（片方だけは設定不正）。
 *   MIRAI_SF_SMTP_PASS        任意。設定するときは USER も必要。
 *
 * 送るもの: 件名・本文は unit / result / at だけ。スタック・設定値・秘密・宛先一覧は入れない。
 *   出力に出すのは結果と宛先の「件数」だけ。アドレス全文・SMTP ユーザー・パスワード・ホストは出さない。
 *
 * 終了コード:
 *   0 = 送信 OK
 *   1 = 送信失敗（接続失敗・認証失敗・SMTP の拒否など）
 *   2 = 引数または設定が不正（送信しない。SMTP 未設定・nodemailer 未解決もここ）
 *
 * 使い方（手動の疎通確認。宛先と SMTP は各自の notify.env の値に読み替える）:
 *   MIRAI_SF_NOTIFY_MAIL_TO=ops@example.com MIRAI_SF_SMTP_HOST=smtp.example.com \
 *     node scripts/ops/notify-mail.mjs mirai-sf-prod-backup.service exit-code 2026-12-08T00:00:00Z
 */
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const EXIT_OK = 0;
export const EXIT_SEND_FAILED = 1;
export const EXIT_USAGE = 2;

const DEFAULT_FROM = 'mirai-sf@localhost';
const DEFAULT_PORT = 587;
const MAX_RECIPIENTS = 20;
const MAX_ADDRESS_LENGTH = 254;
const LOG_PREFIX = '[mirai-sf-notify-mail]';

// 本文（mirai-sf-onfailure.body.sh）が unit 名・result に課すのと同じ形式を要求する。
const UNIT_PATTERN = /^[A-Za-z0-9@._:-]{1,256}$/;
const RESULT_PATTERN = /^[a-z-]{1,40}$/;
const AT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
// 制御文字（ヘッダ注入・設定ミスを防ぐ）
const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;
// 制御文字・空白（ホスト名に紛れると設定ミスに気づけないため拒否する）
const CONTROL_OR_SPACE_PATTERN = /[\u0000-\u0020\u007f]/;

const USAGE = `使い方: node notify-mail.mjs <unit> <result> <at>
  <unit>    失敗した unit 名（例: mirai-sf-prod-backup.service）
  <result>  失敗理由（例: exit-code / timeout / unknown）
  <at>      UTC の時刻（例: 2026-12-08T00:00:00Z）
環境変数:
  MIRAI_SF_NOTIFY_MAIL_TO   必須。カンマ区切りのメールアドレス（1〜${MAX_RECIPIENTS} 件）
  MIRAI_SF_NOTIFY_MAIL_FROM 任意。既定 ${DEFAULT_FROM}
  MIRAI_SF_SMTP_HOST        SMTP ホスト。未設定なら送信しない（exit 2）
  MIRAI_SF_SMTP_PORT        任意。1〜65535（既定 ${DEFAULT_PORT}）
  MIRAI_SF_SMTP_SECURE      任意。true / false（既定 false）
  MIRAI_SF_SMTP_REQUIRE_TLS 任意。true / false / 1 / 0（既定 true=STARTTLS 強制）
  MIRAI_SF_SMTP_USER / MIRAI_SF_SMTP_PASS 任意（両方そろって初めて使う）
終了コード: 0=送信 OK / 1=送信失敗 / 2=引数・設定不正（送信しない）`;

/** 引数を検証する。不正でも値は出力しない（unit 名・result・at は外部由来のため）。 */
export function parseArgs(argv) {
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
  return { payload: { unit, result, at } };
}

/** 実在する日時だけを受け付ける（2026-02-31 のような繰り上がりを拒否する）。 */
function isIsoUtc(value) {
  if (!AT_PATTERN.test(value)) return false;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return false;
  return parsed.toISOString().replace('.000Z', 'Z') === value;
}

/**
 * メールアドレスとして使える形か（ヘッダ注入を防ぐため空白・制御文字・区切り記号は必ず弾く）。
 * ドメインに `.` を要求する（FROM は localhost を許すため別関数）。
 */
export function isEmailAddress(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_ADDRESS_LENGTH) return false;
  if (CONTROL_OR_SPACE_PATTERN.test(value)) return false;
  return /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/.test(value);
}

/** FROM に使える形か（既定の mirai-sf@localhost を許す。`.` は要求しない）。 */
export function isFromAddress(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_ADDRESS_LENGTH) return false;
  if (CONTROL_OR_SPACE_PATTERN.test(value)) return false;
  return /^[^\s@,;<>"]+@[^\s@,;<>"]+$/.test(value);
}

/** MIRAI_SF_NOTIFY_MAIL_TO（カンマ区切り）を検証する。アドレス全文はエラー文言に出さない。 */
export function parseRecipients(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { error: 'MIRAI_SF_NOTIFY_MAIL_TO が未設定です（送信しません）' };
  }
  if (CONTROL_PATTERN.test(raw)) {
    return { error: 'MIRAI_SF_NOTIFY_MAIL_TO に制御文字があります（値は表示しません）' };
  }
  const parts = raw.split(',');
  if (parts.length > MAX_RECIPIENTS) {
    return { error: `宛先が多すぎます（最大 ${MAX_RECIPIENTS} 件。値は表示しません）` };
  }
  const recipients = [];
  for (const part of parts) {
    const address = part.trim();
    if (address === '') {
      return { error: 'MIRAI_SF_NOTIFY_MAIL_TO に空の宛先があります（値は表示しません）' };
    }
    if (!isEmailAddress(address)) {
      return { error: 'MIRAI_SF_NOTIFY_MAIL_TO にメールアドレスとして不正な値があります（値は表示しません）' };
    }
    recipients.push(address);
  }
  return { recipients };
}

/** MIRAI_SF_NOTIFY_MAIL_FROM を検証する。未設定（空文字を含む）は既定値。 */
export function parseFrom(raw) {
  if (raw === undefined || raw === '') return { from: DEFAULT_FROM };
  const from = raw.trim();
  if (!isFromAddress(from)) {
    return { error: 'MIRAI_SF_NOTIFY_MAIL_FROM がメールアドレスとして不正です（値は表示しません）' };
  }
  return { from };
}

/** SMTP のポート（任意）。未設定（空文字を含む）は既定値。 */
function parsePort(raw) {
  if (raw === undefined || raw === '') return { port: DEFAULT_PORT };
  if (!/^[0-9]{1,5}$/.test(raw)) {
    return { error: 'MIRAI_SF_SMTP_PORT は 1〜65535 の整数で指定してください（値は表示しません）' };
  }
  const port = Number(raw);
  if (port < 1 || port > 65535) {
    return { error: 'MIRAI_SF_SMTP_PORT は 1〜65535 の整数で指定してください（値は表示しません）' };
  }
  return { port };
}

/** STARTTLS を強制するか（任意）。未設定（空文字を含む）は true（本番の既定）。 */
function parseRequireTls(raw) {
  if (raw === undefined || raw === '') return { requireTLS: true };
  const normalized = raw.toLowerCase();
  if (normalized === 'true' || normalized === '1') return { requireTLS: true };
  if (normalized === 'false' || normalized === '0') return { requireTLS: false };
  return { error: 'MIRAI_SF_SMTP_REQUIRE_TLS は true / false（1 / 0）で指定してください（値は表示しません）' };
}

/** SMTP の TLS 直結か（任意）。未設定（空文字を含む）は false。 */
function parseSecure(raw) {
  if (raw === undefined || raw === '') return { secure: false };
  const normalized = raw.toLowerCase();
  if (normalized === 'true') return { secure: true };
  if (normalized === 'false') return { secure: false };
  return { error: 'MIRAI_SF_SMTP_SECURE は true または false で指定してください（値は表示しません）' };
}

/**
 * SMTP の設定を検証する。
 * 戻り値: { smtp: null }（HOST 未設定 = 設定なし）/ { smtp } / { error }。
 * USER と PASS は「両方そろっている」ときだけ使う（片方だけは設定不正）。
 */
export function parseSmtp(env) {
  const rawHost = env.MIRAI_SF_SMTP_HOST;
  if (typeof rawHost !== 'string' || rawHost.trim() === '') return { smtp: null };
  const host = rawHost.trim();
  if (host.length > 255 || CONTROL_OR_SPACE_PATTERN.test(host) || /[,;<>"]/.test(host)) {
    return { error: 'MIRAI_SF_SMTP_HOST の形式が不正です（値は表示しません）' };
  }
  const port = parsePort(env.MIRAI_SF_SMTP_PORT);
  if (port.error) return { error: port.error };
  const secure = parseSecure(env.MIRAI_SF_SMTP_SECURE);
  if (secure.error) return { error: secure.error };
  const requireTls = parseRequireTls(env.MIRAI_SF_SMTP_REQUIRE_TLS);
  if (requireTls.error) return { error: requireTls.error };

  const user = typeof env.MIRAI_SF_SMTP_USER === 'string' && env.MIRAI_SF_SMTP_USER !== '' ? env.MIRAI_SF_SMTP_USER : null;
  const pass = typeof env.MIRAI_SF_SMTP_PASS === 'string' && env.MIRAI_SF_SMTP_PASS !== '' ? env.MIRAI_SF_SMTP_PASS : null;
  if (user !== null && pass === null) {
    return { error: 'MIRAI_SF_SMTP_USER を設定する場合は MIRAI_SF_SMTP_PASS も設定してください（値は表示しません）' };
  }
  if (pass !== null && user === null) {
    return { error: 'MIRAI_SF_SMTP_PASS を設定する場合は MIRAI_SF_SMTP_USER も設定してください（値は表示しません）' };
  }
  if (user !== null && CONTROL_PATTERN.test(user)) {
    return { error: 'MIRAI_SF_SMTP_USER に制御文字があります（値は表示しません）' };
  }
  return { smtp: { host, port: port.port, secure: secure.secure, requireTLS: requireTls.requireTLS, user, pass } };
}

/** nodemailer に渡すトランスポート設定（テストは createTransport の引数として検証する）。 */
function transportOptions(smtp) {
  return {
    host: smtp.host,
    port: smtp.port,
    secure: smtp.secure,
    requireTLS: smtp.requireTLS,
    ...(smtp.user !== null ? { auth: { user: smtp.user, pass: smtp.pass } } : {}),
    // 本文が timeout 30 で打ち切るため、その内側で終わるようにする。
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
    tls: { minVersion: 'TLSv1.2' },
  };
}

/** 件名・本文。unit / result / at 以外を入れない（秘密・スタックを通知本文へ持ち込まない）。 */
export function buildMessage(payload) {
  const subject = `[mirai-sf] 失敗通知: ${payload.unit}（${payload.result}）`;
  const text = [
    'mirai-sf の監視で unit の失敗を検知しました。',
    '',
    `unit: ${payload.unit}`,
    `result: ${payload.result}`,
    `at: ${payload.at}`,
    '',
    'このメールは mirai-sf-onfailure@.service から自動送信されています。',
    '心当たりがない場合は、通知経路（MIRAI_SF_NOTIFY_CMD / notify.env）を確認してください。',
  ].join('\n');
  return { subject, text };
}

/** エラーから安全に表示できるコードだけを取り出す（メッセージにはアドレス・認証情報が入り得るため使わない）。 */
function errorCode(error) {
  const code = error !== null && typeof error === 'object' && 'code' in error ? error.code : undefined;
  return typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code) ? code : '';
}

/** nodemailer のトランスポートを作る（既定の実装。テストは createTransport を注入する）。 */
export async function defaultCreateTransport(options) {
  let nodemailer;
  try {
    nodemailer = await import('nodemailer');
  } catch {
    const error = new Error('nodemailer を解決できません');
    error.code = 'NODEMAILER_NOT_FOUND';
    throw error;
  }
  return nodemailer.default.createTransport(options);
}

/** 後始末。close の失敗は送信結果に影響させない。 */
function closeTransport(transport) {
  if (transport === null || typeof transport !== 'object' || typeof transport.close !== 'function') return;
  try {
    transport.close();
  } catch {
    // 無視する（送信は既に終わっている）
  }
}

/**
 * 本体。終了コードを返す（process.exit はしない）。
 * テストは createTransport・log・warn を注入して、実 SMTP へ接続せずに検証する。
 */
export async function run(options = {}) {
  const argv = options.argv ?? process.argv.slice(2);
  const env = options.env ?? process.env;
  const createTransport = options.createTransport ?? defaultCreateTransport;
  const log = options.log ?? ((line) => process.stdout.write(`${line}\n`));
  const warn = options.warn ?? ((line) => process.stderr.write(`${line}\n`));

  const args = parseArgs(argv);
  if (args.help) {
    log(USAGE);
    return EXIT_OK;
  }
  if (args.error) {
    warn(`${LOG_PREFIX} ${args.error}`);
    return EXIT_USAGE;
  }
  const to = parseRecipients(env.MIRAI_SF_NOTIFY_MAIL_TO);
  if (to.error) {
    warn(`${LOG_PREFIX} ${to.error}`);
    return EXIT_USAGE;
  }
  const from = parseFrom(env.MIRAI_SF_NOTIFY_MAIL_FROM);
  if (from.error) {
    warn(`${LOG_PREFIX} ${from.error}`);
    return EXIT_USAGE;
  }
  const smtp = parseSmtp(env);
  if (smtp.error) {
    warn(`${LOG_PREFIX} ${smtp.error}`);
    return EXIT_USAGE;
  }
  if (smtp.smtp === null) {
    warn(`${LOG_PREFIX} SMTP の設定がありません（設定なし。送信しません）`);
    return EXIT_USAGE;
  }

  const message = buildMessage(args.payload);
  let transport;
  try {
    transport = await createTransport(transportOptions(smtp.smtp));
  } catch (error) {
    if (errorCode(error) === 'NODEMAILER_NOT_FOUND') {
      warn(`${LOG_PREFIX} nodemailer を解決できません（送信しません。node_modules が解決できる位置に置いてください）`);
      return EXIT_USAGE;
    }
    warn(`${LOG_PREFIX} メール送信の準備に失敗しました（詳細は表示しません）`);
    return EXIT_SEND_FAILED;
  }

  try {
    await transport.sendMail({
      from: from.from,
      to: to.recipients,
      subject: message.subject,
      text: message.text,
    });
    log(`${LOG_PREFIX} 送信 OK（宛先 ${to.recipients.length} 件）`);
    return EXIT_OK;
  } catch (error) {
    const code = errorCode(error);
    const suffix = code === '' ? '' : ` code=${code}`;
    warn(`${LOG_PREFIX} 送信に失敗しました${suffix}（詳細は表示しません）`);
    return EXIT_SEND_FAILED;
  } finally {
    closeTransport(transport);
  }
}

/** このファイルが `node <file>` で直接実行されたか（テストからの import では実行しない）。 */
function isDirectRun() {
  const entry = process.argv[1];
  if (entry === undefined || entry === '') return false;
  try {
    return realpathSync(resolve(entry)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  try {
    process.exitCode = await run();
  } catch {
    // 予期しない例外のスタックには設定値が混ざり得るため、出さずに失敗として扱う。
    process.stderr.write(`${LOG_PREFIX} 予期しないエラーで送信できませんでした（詳細は表示しません）\n`);
    process.exitCode = EXIT_SEND_FAILED;
  }
}
