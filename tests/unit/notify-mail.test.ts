import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import nodemailer from 'nodemailer';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  buildMessage,
  EXIT_OK,
  EXIT_SEND_FAILED,
  EXIT_USAGE,
  isEmailAddress,
  isFromAddress,
  parseArgs,
  parseFrom,
  parseRecipients,
  parseSmtp,
  run,
  type CreateTransport,
  type MailTransport,
  type SendMailMessage,
  type SmtpTransportOptions,
} from '../../scripts/ops/notify-mail.mjs';

// scripts/ops/notify-mail.mjs（メール送信）と scripts/ops/notify-mail-run.sh（ラッパー）、
// および mirai-sf-onfailure.body.sh（通知本文）との接続のテスト。
// 実メールは送らない: トランスポートは注入した偽物か、nodemailer の jsonTransport（送信しない）だけ。
// ラッパーのテストで SMTP を使う場合も 127.0.0.1:9（接続拒否）だけを向ける。
// 秘密（SMTP パスワード・ユーザー）とメールアドレス全文が出力へ漏れないことも検証する。

const SCRIPT = resolve('scripts/ops/notify-mail.mjs');
const WRAPPER = resolve('scripts/ops/notify-mail-run.sh');
const EXECSTART_GEN = resolve('scripts/ops/tests/onfailure-execstart.mjs');
const AT = '2026-12-08T00:00:00Z';
const UNIT = 'mirai-sf-fake-backup.service';
const TO_A = 'ops-a@example.com';
const TO_B = 'ops-b@example.com';
const SMTP_USER = 'synthetic-smtp-user';
const SECRET = 'SYNTHETIC_SMTP_PASS_DO_NOT_LEAK';
// 通知本文（unit の ExecStart と同じ 1 行）。本文と unit の一致は scripts/ops/tests/onfailure-notify.test.sh が検証する。
const BODY = execFileSync(process.execPath, [EXECSTART_GEN, '--body'], { encoding: 'utf8' }).trim();

type Capture = {
  options: SmtpTransportOptions | null;
  message: SendMailMessage | null;
  closed: boolean;
};

type RunResult = { code: number; out: string; capture: Capture; created: number };

function baseEnv(overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    MIRAI_SF_NOTIFY_MAIL_TO: `${TO_A},${TO_B}`,
    MIRAI_SF_NOTIFY_MAIL_FROM: 'mirai-sf@example.com',
    MIRAI_SF_SMTP_HOST: 'smtp.example.com',
    MIRAI_SF_SMTP_PORT: '465',
    MIRAI_SF_SMTP_SECURE: 'true',
    MIRAI_SF_SMTP_USER: SMTP_USER,
    MIRAI_SF_SMTP_PASS: SECRET,
    ...overrides,
  };
}

function fakeTransport(capture: Capture, behavior: 'ok' | 'fail' = 'ok'): MailTransport {
  return {
    async sendMail(message: SendMailMessage) {
      capture.message = message;
      if (behavior === 'fail') {
        // 例外メッセージには宛先・SMTP ユーザーが入り得る。これが出力へ漏れないことを検証する。
        throw Object.assign(new Error(`550 5.1.1 <${TO_A}> rejected for user ${SMTP_USER}`), { code: 'EENVELOPE' });
      }
      return { messageId: 'synthetic' };
    },
    close() {
      capture.closed = true;
    },
  };
}

/** run() を偽トランスポートで実行する（実 SMTP へ接続しない）。 */
async function runScript(
  env: Record<string, string | undefined>,
  options: { behavior?: 'ok' | 'fail'; throwOnCreate?: Error } = {},
): Promise<RunResult> {
  const capture: Capture = { options: null, message: null, closed: false };
  let created = 0;
  const createTransport: CreateTransport = async (transportOptions) => {
    created += 1;
    capture.options = transportOptions;
    if (options.throwOnCreate) throw options.throwOnCreate;
    return fakeTransport(capture, options.behavior ?? 'ok');
  };
  const lines: string[] = [];
  const code = await run({
    argv: [UNIT, 'exit-code', AT],
    env,
    createTransport,
    log: (line) => lines.push(line),
    warn: (line) => lines.push(line),
  });
  return { code, out: lines.join('\n'), capture, created };
}

function runCli(args: string[], env: Record<string, string | undefined>) {
  const merged: NodeJS.ProcessEnv = { PATH: process.env.PATH };
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) merged[key] = value;
  }
  return new Promise<{ code: number; out: string }>((resolvePromise) => {
    execFile(process.execPath, [SCRIPT, ...args], { env: merged, timeout: 15_000 }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
      resolvePromise({ code, out: `${stdout}\n${stderr}` });
    });
  });
}

/** 一時 HOME（0700）と ~/.config/mirai-sf（0700）を作る。本文の検査を通る最小構成。 */
function makeHome(notifyEnv: string | null): string {
  const home = mkdtempSync(join(root, 'home-'));
  chmodSync(home, 0o700);
  const config = join(home, '.config');
  const cfgdir = join(config, 'mirai-sf');
  mkdirSync(cfgdir, { recursive: true, mode: 0o700 });
  chmodSync(config, 0o700);
  chmodSync(cfgdir, 0o700);
  if (notifyEnv !== null) writeFileSync(join(cfgdir, 'notify.env'), notifyEnv, { mode: 0o600 });
  return home;
}

/** ラッパー（MIRAI_SF_NOTIFY_CMD の実体）を、本文と同じように引数 3 つで実行する。 */
function runWrapper(home: string | null, args: string[] = [UNIT, 'exit-code', AT]) {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH };
  if (home !== null) env.HOME = home;
  return new Promise<{ code: number; out: string }>((resolvePromise) => {
    execFile(WRAPPER, args, { env, timeout: 20_000 }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
      resolvePromise({ code, out: `${stdout}\n${stderr}` });
    });
  });
}

/** 通知本文を unit の ExecStart と同じ形で実行する（systemd は起動しない）。 */
function runBody(home: string, unit = UNIT, result = 'exit-code') {
  return new Promise<{ code: number; out: string }>((resolvePromise) => {
    execFile(
      '/bin/sh',
      ['-c', BODY, 'mirai-sf-onfailure', unit],
      { env: { PATH: process.env.PATH, HOME: home, MONITOR_SERVICE_RESULT: result }, timeout: 25_000 },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
        resolvePromise({ code, out: `${stdout}\n${stderr}` });
      },
    );
  });
}

let root = '';
const createdHomes: string[] = [];

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'mirai-sf-notify-mail-'));
});

afterEach(() => {
  for (const home of createdHomes.splice(0)) rmSync(home, { recursive: true, force: true });
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('notify-mail.mjs（メール送信）', () => {
  it('宛先・SMTP 設定を検証し、unit/result/at だけのメールを送る（秘密・宛先は出さない）', async () => {
    const { code, out, capture, created } = await runScript(baseEnv());
    expect(code, out).toBe(EXIT_OK);
    expect(created).toBe(1);
    expect(capture.options).toMatchObject({
      host: 'smtp.example.com',
      port: 465,
      secure: true,
      requireTLS: true,
      auth: { user: SMTP_USER, pass: SECRET },
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 20_000,
      tls: { minVersion: 'TLSv1.2' },
    });
    expect(capture.message?.from).toBe('mirai-sf@example.com');
    expect(capture.message?.to).toEqual([TO_A, TO_B]);
    expect(capture.message?.subject).toBe(`[mirai-sf] 失敗通知: ${UNIT}（exit-code）`);
    const text = capture.message?.text ?? '';
    expect(text).toContain(`unit: ${UNIT}`);
    expect(text).toContain('result: exit-code');
    expect(text).toContain(`at: ${AT}`);
    // 出力は結果と件数だけ。アドレス全文・SMTP ユーザー・パスワード・ホストを出さない
    expect(out).toContain('送信 OK（宛先 2 件）');
    expect(out).not.toContain(TO_A);
    expect(out).not.toContain(TO_B);
    expect(out).not.toContain(SMTP_USER);
    expect(out).not.toContain(SECRET);
    expect(out).not.toContain('smtp.example.com');
    expect(capture.closed).toBe(true);
  });

  it('実 nodemailer の jsonTransport でも送信内容が正しい（実メールは送らない）', async () => {
    const captured: { message: SendMailMessage | null } = { message: null };
    const createTransport: CreateTransport = () => {
      const transport = nodemailer.createTransport({ jsonTransport: true });
      return {
        async sendMail(mail: SendMailMessage) {
          captured.message = mail;
          return transport.sendMail(mail);
        },
        close: () => transport.close(),
      };
    };
    const lines: string[] = [];
    const code = await run({
      argv: [UNIT, 'exit-code', AT],
      env: baseEnv({ MIRAI_SF_SMTP_SECURE: 'false' }),
      createTransport,
      log: (line) => lines.push(line),
      warn: (line) => lines.push(line),
    });
    expect(code, lines.join('\n')).toBe(EXIT_OK);
    expect(captured.message?.subject).toContain(`[mirai-sf] 失敗通知: ${UNIT}`);
    expect(captured.message?.text).toContain(`at: ${AT}`);
    expect(captured.message?.to).toEqual([TO_A, TO_B]);
  });

  it('送信失敗は終了コード 1。例外メッセージ（宛先・ユーザー）は出さない', async () => {
    const { code, out, capture } = await runScript(baseEnv(), { behavior: 'fail' });
    expect(code, out).toBe(EXIT_SEND_FAILED);
    expect(out).toContain('送信に失敗しました');
    expect(out).toContain('code=EENVELOPE'); // 安全なコードだけ
    expect(out).not.toContain(TO_A);
    expect(out).not.toContain(SMTP_USER);
    expect(out).not.toContain('550');
    expect(out).not.toContain(SECRET);
    expect(capture.closed).toBe(true); // 失敗しても後始末する
  });

  it('MIRAI_SF_NOTIFY_MAIL_TO が無ければ終了コード 2（送信しない）', async () => {
    const { code, out, created } = await runScript(baseEnv({ MIRAI_SF_NOTIFY_MAIL_TO: undefined }));
    expect(code, out).toBe(EXIT_USAGE);
    expect(out).toContain('MIRAI_SF_NOTIFY_MAIL_TO が未設定');
    expect(created).toBe(0);
  });

  it('SMTP が未設定なら「設定なし」で終了コード 2（送信しない）', async () => {
    const { code, out, created } = await runScript(
      baseEnv({ MIRAI_SF_SMTP_HOST: undefined, MIRAI_SF_SMTP_PORT: undefined, MIRAI_SF_SMTP_SECURE: undefined }),
    );
    expect(code, out).toBe(EXIT_USAGE);
    expect(out).toContain('設定なし');
    expect(created).toBe(0);
  });

  it('宛先の形式不正は終了コード 2（値は表示しない）', async () => {
    const cases = [
      '', // 空
      'a@b', // ドメインに . が無い
      'a b@example.com', // 空白
      `${TO_A},,${TO_B}`, // 空の宛先
      `${TO_A},`, // 末尾カンマ
      `Name <${TO_A}>`, // 表示名つき
      `${TO_A};${TO_B}`, // セミコロン
      `${TO_A}\nBcc: evil@example.com`, // 改行（ヘッダ注入）
      `${'a'.repeat(250)}@example.com`, // 長すぎる
    ];
    for (const value of cases) {
      const { code, out, created } = await runScript(baseEnv({ MIRAI_SF_NOTIFY_MAIL_TO: value }));
      expect(code, `${value}\n${out}`).toBe(EXIT_USAGE);
      expect(created).toBe(0);
      expect(out).not.toContain(TO_A);
      expect(out).not.toContain('Bcc');
      expect(out).toContain('MIRAI_SF_NOTIFY_MAIL_TO');
    }
  });

  it('宛先が多すぎる（21 件）と終了コード 2', async () => {
    const many = Array.from({ length: 21 }, (_, index) => `ops-${index}@example.com`).join(',');
    const { code, out, created } = await runScript(baseEnv({ MIRAI_SF_NOTIFY_MAIL_TO: many }));
    expect(code, out).toBe(EXIT_USAGE);
    expect(created).toBe(0);
    expect(out).toContain('宛先が多すぎます');
  });

  it('MIRAI_SF_NOTIFY_MAIL_FROM の既定は mirai-sf@localhost、不正は終了コード 2', async () => {
    const fallback = await runScript(baseEnv({ MIRAI_SF_NOTIFY_MAIL_FROM: undefined }));
    expect(fallback.code, fallback.out).toBe(EXIT_OK);
    expect(fallback.capture.message?.from).toBe('mirai-sf@localhost');

    for (const from of ['bad', 'a b@example.com', `${TO_A}\nBcc: evil@example.com`, 'a@exa mple.com']) {
      const { code, out, created } = await runScript(baseEnv({ MIRAI_SF_NOTIFY_MAIL_FROM: from }));
      expect(code, `${from}\n${out}`).toBe(EXIT_USAGE);
      expect(created).toBe(0);
      expect(out).not.toContain(from);
      expect(out).toContain('MIRAI_SF_NOTIFY_MAIL_FROM');
    }
  });

  it('SMTP の設定不正は終了コード 2（ポート・SECURE・USER/PASS の片方だけ）', async () => {
    const cases: Array<[Record<string, string | undefined>, string]> = [
      [{ MIRAI_SF_SMTP_PORT: 'abc' }, 'MIRAI_SF_SMTP_PORT'],
      [{ MIRAI_SF_SMTP_PORT: '0' }, 'MIRAI_SF_SMTP_PORT'],
      [{ MIRAI_SF_SMTP_PORT: '65536' }, 'MIRAI_SF_SMTP_PORT'],
      [{ MIRAI_SF_SMTP_PORT: '1.5' }, 'MIRAI_SF_SMTP_PORT'],
      [{ MIRAI_SF_SMTP_SECURE: 'maybe' }, 'MIRAI_SF_SMTP_SECURE'],
      [{ MIRAI_SF_SMTP_SECURE: '1' }, 'MIRAI_SF_SMTP_SECURE'],
      [{ MIRAI_SF_SMTP_PASS: undefined }, 'MIRAI_SF_SMTP_PASS'], // USER だけ
      [{ MIRAI_SF_SMTP_USER: undefined }, 'MIRAI_SF_SMTP_USER'], // PASS だけ
      [{ MIRAI_SF_SMTP_HOST: 'smtp example.com' }, 'MIRAI_SF_SMTP_HOST'],
      [{ MIRAI_SF_SMTP_HOST: 'smtp\nhost' }, 'MIRAI_SF_SMTP_HOST'],
    ];
    for (const [overrides, variable] of cases) {
      const { code, out, created } = await runScript(baseEnv(overrides));
      expect(code, `${JSON.stringify(overrides)}\n${out}`).toBe(EXIT_USAGE);
      expect(created).toBe(0);
      expect(out).toContain(variable);
      expect(out).not.toContain(SECRET);
      expect(out).toContain('値は表示しません');
    }
  });

  it('MIRAI_SF_SMTP_REQUIRE_TLS: 既定は STARTTLS 強制（true）、0/false で無効化、不正は終了コード 2', async () => {
    const fallback = await runScript(baseEnv({ MIRAI_SF_SMTP_REQUIRE_TLS: undefined }));
    expect(fallback.code, fallback.out).toBe(EXIT_OK);
    expect(fallback.capture.options?.requireTLS).toBe(true);

    for (const value of ['0', 'false', 'FALSE']) {
      const { code, out, capture } = await runScript(baseEnv({ MIRAI_SF_SMTP_REQUIRE_TLS: value }));
      expect(code, `${value}\n${out}`).toBe(EXIT_OK);
      expect(capture.options?.requireTLS).toBe(false);
    }
    for (const value of ['1', 'true', 'TRUE']) {
      const { code, out, capture } = await runScript(baseEnv({ MIRAI_SF_SMTP_REQUIRE_TLS: value }));
      expect(code, `${value}\n${out}`).toBe(EXIT_OK);
      expect(capture.options?.requireTLS).toBe(true);
    }
    for (const value of ['maybe', '2', 'yes']) {
      const { code, out, created } = await runScript(baseEnv({ MIRAI_SF_SMTP_REQUIRE_TLS: value }));
      expect(code, `${value}\n${out}`).toBe(EXIT_USAGE);
      expect(out).toContain('MIRAI_SF_SMTP_REQUIRE_TLS');
      expect(created).toBe(0);
    }
  });

  it('引数の個数・形式が不正なら終了コード 2（値を表示しない）', async () => {
    const cases: string[][] = [
      [],
      [UNIT],
      [UNIT, 'exit-code'],
      [UNIT, 'exit-code', AT, 'extra'],
      [`${UNIT}\n${SECRET}`, 'exit-code', AT], // 改行
      ['mirai-sf-$(reboot).service', 'exit-code', AT], // シェル記号
      [UNIT, 'EXIT-CODE', AT], // result の形式
      [UNIT, 'exit-code', '2026-02-31T00:00:00Z'], // 実在しない日付
      [UNIT, 'exit-code', '2026-12-08T00:00:00.000Z'], // 形式
    ];
    for (const argv of cases) {
      const capture: Capture = { options: null, message: null, closed: false };
      let created = 0;
      const lines: string[] = [];
      const code = await run({
        argv,
        env: baseEnv(),
        createTransport: () => {
          created += 1;
          return fakeTransport(capture);
        },
        log: (line) => lines.push(line),
        warn: (line) => lines.push(line),
      });
      const out = lines.join('\n');
      expect(code, `${argv.join(' ')}\n${out}`).toBe(EXIT_USAGE);
      expect(created).toBe(0);
      expect(out).not.toContain(SECRET);
      expect(out).not.toContain('reboot');
      expect(out).not.toContain('2026-02-31');
    }
  });

  it('--help は送信せずに終了コード 0', async () => {
    const lines: string[] = [];
    let created = 0;
    const code = await run({
      argv: ['--help'],
      env: baseEnv(),
      createTransport: () => {
        created += 1;
        return fakeTransport({ options: null, message: null, closed: false });
      },
      log: (line) => lines.push(line),
      warn: (line) => lines.push(line),
    });
    expect(code, lines.join('\n')).toBe(EXIT_OK);
    expect(lines.join('\n')).toContain('MIRAI_SF_NOTIFY_MAIL_TO');
    expect(created).toBe(0);
  });

  it('nodemailer を解決できないときは終了コード 2（置き場所の誤りとして扱う）', async () => {
    const error = Object.assign(new Error('Cannot find package nodemailer'), { code: 'NODEMAILER_NOT_FOUND' });
    const { code, out } = await runScript(baseEnv(), { throwOnCreate: error });
    expect(code, out).toBe(EXIT_USAGE);
    expect(out).toContain('nodemailer を解決できません');
    expect(out).not.toContain(SECRET);
  });

  it('トランスポート生成の予期しない失敗は終了コード 1（詳細は出さない）', async () => {
    const error = Object.assign(new Error(`connect failed for ${SMTP_USER}:${SECRET}`), { code: 'ESOCKET' });
    const { code, out } = await runScript(baseEnv(), { throwOnCreate: error });
    expect(code, out).toBe(EXIT_SEND_FAILED);
    expect(out).toContain('準備に失敗');
    expect(out).not.toContain(SECRET);
    expect(out).not.toContain(SMTP_USER);
  });

  it('実機と同じ起動（node script.mjs）でも TO 未設定は exit 2・送信なし', async () => {
    const { code, out } = await runCli([UNIT, 'exit-code', AT], { ...baseEnv(), MIRAI_SF_NOTIFY_MAIL_TO: undefined });
    expect(code, out).toBe(EXIT_USAGE);
    expect(out).toContain('MIRAI_SF_NOTIFY_MAIL_TO が未設定');
  });

  it('2 つのファイルは実行可能（MIRAI_SF_NOTIFY_CMD は実行可能な絶対パスを要求する）', () => {
    expect(statSync(SCRIPT).mode & 0o111).not.toBe(0);
    expect(statSync(WRAPPER).mode & 0o111).not.toBe(0);
  });
});

describe('純粋関数（設定の検証・件名本文）', () => {
  it('isEmailAddress: 通常のアドレスだけを許可する', () => {
    for (const value of [TO_A, TO_B, 'a.b+c@example.co.jp', 'x_y-z@sub.example.com']) {
      expect(isEmailAddress(value), value).toBe(true);
    }
    for (const value of [
      '',
      'a@b',
      'a b@example.com',
      'a@example.com,',
      'a@example.com;b@example.com',
      'Name <a@example.com>',
      'a@example.com\n',
      42,
    ]) {
      expect(isEmailAddress(value), String(value)).toBe(false);
    }
  });

  it('isFromAddress: 既定の mirai-sf@localhost を許し、不正は拒否する', () => {
    expect(isFromAddress('mirai-sf@localhost')).toBe(true);
    expect(isFromAddress(TO_A)).toBe(true);
    for (const value of ['', 'mirai-sf', 'a b@example.com', 'a@', 'a@example.com\n']) {
      expect(isFromAddress(value), String(value)).toBe(false);
    }
  });

  it('parseArgs: unit/result/at の形式を検証する', () => {
    expect(parseArgs([UNIT, 'exit-code', AT])).toEqual({ payload: { unit: UNIT, result: 'exit-code', at: AT } });
    expect(parseArgs(['--help'])).toEqual({ help: true });
    expect(parseArgs([])).toHaveProperty('error');
    expect(parseArgs([UNIT, 'exit-code', '2026-12-08T09:00:00+09:00'])).toHaveProperty('error');
  });

  it('parseRecipients: カンマ区切り（前後の空白は許す）・空要素は拒否', () => {
    expect(parseRecipients(`${TO_A}, ${TO_B}`)).toEqual({ recipients: [TO_A, TO_B] });
    expect(parseRecipients(`${TO_A},`)).toHaveProperty('error');
    expect(parseRecipients(',')).toHaveProperty('error');
    expect(parseRecipients(undefined)).toHaveProperty('error');
  });

  it('parseFrom: 未設定は既定、空白のみは不正', () => {
    expect(parseFrom(undefined)).toEqual({ from: 'mirai-sf@localhost' });
    expect(parseFrom('')).toEqual({ from: 'mirai-sf@localhost' });
    expect(parseFrom('  ')).toHaveProperty('error');
  });

  it('parseSmtp: HOST 未設定は「設定なし」（null）、既定ポート 587・SECURE false', () => {
    expect(parseSmtp({})).toEqual({ smtp: null });
    expect(parseSmtp({ MIRAI_SF_SMTP_HOST: '  ' })).toEqual({ smtp: null });
    expect(parseSmtp({ MIRAI_SF_SMTP_HOST: 'smtp.example.com' })).toEqual({
      smtp: { host: 'smtp.example.com', port: 587, secure: false, requireTLS: true, user: null, pass: null },
    });
    expect(
      parseSmtp({
        MIRAI_SF_SMTP_HOST: 'smtp.example.com',
        MIRAI_SF_SMTP_PORT: '25',
        MIRAI_SF_SMTP_SECURE: 'TRUE',
        MIRAI_SF_SMTP_USER: 'u',
        MIRAI_SF_SMTP_PASS: 'p',
      }),
    ).toEqual({ smtp: { host: 'smtp.example.com', port: 25, secure: true, requireTLS: true, user: 'u', pass: 'p' } });
  });

  it('buildMessage: 件名・本文は unit/result/at だけ（秘密を入れない）', () => {
    const message = buildMessage({ unit: UNIT, result: 'timeout', at: AT });
    expect(message.subject).toBe(`[mirai-sf] 失敗通知: ${UNIT}（timeout）`);
    expect(message.text).toBe(
      [
        'mirai-sf の監視で unit の失敗を検知しました。',
        '',
        `unit: ${UNIT}`,
        'result: timeout',
        `at: ${AT}`,
        '',
        'このメールは mirai-sf-onfailure@.service から自動送信されています。',
        '心当たりがない場合は、通知経路（MIRAI_SF_NOTIFY_CMD / notify.env）を確認してください。',
      ].join('\n'),
    );
  });
});

describe('notify-mail-run.sh（MIRAI_SF_NOTIFY_CMD のラッパー）', () => {
  it('notify.env の値を環境変数としてスクリプトへ渡す（引用符・CRLF を落とす）', async () => {
    // SMTP を設定しないと「設定なし」で止まる。TO が正しく届いていれば、SMTP の検査まで進む。
    const home = makeHome(
      `# 作り物の設定\r\nMIRAI_SF_NOTIFY_CMD=/tmp/not-a-real-cmd\r\nMIRAI_SF_NOTIFY_MAIL_TO="${TO_A}, ${TO_B}"\r\n`,
    );
    createdHomes.push(home);
    const { code, out } = await runWrapper(home);
    expect(code, out).toBe(EXIT_USAGE);
    expect(out).toContain('SMTP の設定がありません');
    expect(out).not.toContain(TO_A);
    expect(out).not.toContain('not-a-real-cmd');
  });

  it('SMTP 設定があると送信まで進む（127.0.0.1:9 で接続拒否 → 終了コード 1。秘密・宛先は出さない）', async () => {
    const home = makeHome(
      [
        'MIRAI_SF_NOTIFY_MAIL_TO=' + TO_A,
        'MIRAI_SF_SMTP_HOST=127.0.0.1',
        'MIRAI_SF_SMTP_PORT=9',
        'MIRAI_SF_SMTP_SECURE=false',
        `MIRAI_SF_SMTP_USER=${SMTP_USER}`,
        `MIRAI_SF_SMTP_PASS=${SECRET}`,
        '',
      ].join('\n'),
    );
    createdHomes.push(home);
    const { code, out } = await runWrapper(home);
    expect(code, out).toBe(EXIT_SEND_FAILED);
    expect(out).toContain('送信に失敗しました');
    expect(out).not.toContain(TO_A);
    expect(out).not.toContain(SMTP_USER);
    expect(out).not.toContain(SECRET);
  });

  it('notify.env の MIRAI_SF_SMTP_REQUIRE_TLS をスクリプトへ渡す（不正値は exit 2）', async () => {
    const home = makeHome(
      [
        'MIRAI_SF_NOTIFY_MAIL_TO=' + TO_A,
        'MIRAI_SF_SMTP_HOST=127.0.0.1',
        'MIRAI_SF_SMTP_PORT=9',
        'MIRAI_SF_SMTP_REQUIRE_TLS=maybe',
        '',
      ].join('\n'),
    );
    createdHomes.push(home);
    const { code, out } = await runWrapper(home);
    expect(code, out).toBe(EXIT_USAGE);
    expect(out).toContain('MIRAI_SF_SMTP_REQUIRE_TLS');
    expect(out).not.toContain('127.0.0.1');
  });

  it('notify.env が無ければ終了コード 2 で送信しない', async () => {
    const home = makeHome(null);
    createdHomes.push(home);
    const { code, out } = await runWrapper(home);
    expect(code, out).toBe(EXIT_USAGE);
    expect(out).toContain('notify.env が無い');
  });

  it('HOME が無い・絶対パスでないときは終了コード 2 で送信しない', async () => {
    for (const home of [null, 'relative-home']) {
      const { code, out } = await runWrapper(home);
      expect(code, `${home}\n${out}`).toBe(EXIT_USAGE);
      expect(out).toContain('HOME が不正');
    }
  });

  it('notify.env をシェルとして評価しない（$(...) は実行されない）', async () => {
    const pwned = join(root, 'pwned');
    const home = makeHome(
      [`MIRAI_SF_NOTIFY_MAIL_TO=$(touch ${pwned})`, 'MIRAI_SF_SMTP_HOST=127.0.0.1', 'MIRAI_SF_SMTP_PORT=9', ''].join('\n'),
    );
    createdHomes.push(home);
    const { code, out } = await runWrapper(home);
    expect(code, out).toBe(EXIT_USAGE); // 値はそのまま宛先として検査され、不正になる
    expect(existsSync(pwned)).toBe(false);
    expect(out).not.toContain('touch');
  });
});

describe('mirai-sf-onfailure.body.sh との接続', () => {
  // 本文は notify.env から MIRAI_SF_NOTIFY_CMD だけを読み、環境変数は作らない。
  // したがって CMD にはラッパーを指定し、ラッパーが notify.env から値を読む（docs/production/66 §8）。
  it('本文 → ラッパー → メール（SMTP 未設定）は exit 4。ローカル記録は済み・送信しない', async () => {
    const config = ['# 作り物の設定', `MIRAI_SF_NOTIFY_CMD=${WRAPPER}`, `MIRAI_SF_NOTIFY_MAIL_TO=${TO_A}`, ''].join('\n');
    const home = makeHome(config);
    createdHomes.push(home);
    const { code, out } = await runBody(home);
    expect(code, out).toBe(4);
    expect(out).toContain('外部送信に失敗（exit=2');
    expect(out).not.toContain(TO_A);
    const alerts = join(home, '.local/state/mirai-sf/alerts.jsonl');
    expect(existsSync(alerts)).toBe(true);
    expect(readFileSync(alerts, 'utf8').trim().split('\n')).toHaveLength(1);
  });
});
