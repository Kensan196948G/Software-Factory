/**
 * scripts/ops/notify-mail.mjs の型（テストが import する）。
 * 実装は .mjs のまま（単体で読める・コピーしても動く）にし、型だけをここに置く。
 */

export const EXIT_OK: number;
export const EXIT_SEND_FAILED: number;
export const EXIT_USAGE: number;

export interface MailPayload {
  unit: string;
  result: string;
  at: string;
}

export type ParseArgsResult = { help: true } | { error: string } | { payload: MailPayload };

export function parseArgs(argv: string[]): ParseArgsResult;

export function isEmailAddress(value: unknown): boolean;

export function isFromAddress(value: unknown): boolean;

export function parseRecipients(raw: string | undefined): { recipients: string[] } | { error: string };

export function parseFrom(raw: string | undefined): { from: string } | { error: string };

export interface SmtpSettings {
  host: string;
  port: number;
  secure: boolean;
  user: string | null;
  pass: string | null;
}

export type ParseSmtpResult = { smtp: SmtpSettings | null } | { error: string };

export function parseSmtp(env: Record<string, string | undefined>): ParseSmtpResult;

export function buildMessage(payload: MailPayload): { subject: string; text: string };

export interface SendMailMessage {
  from: string;
  to: string[];
  subject: string;
  text: string;
}

export interface SmtpTransportOptions {
  host: string;
  port: number;
  secure: boolean;
  /** STARTTLS の強制（secure=false のときのみ）。true なら平文へフォールバックしない。 */
  requireTLS?: boolean;
  auth?: { user: string; pass: string | null };
  connectionTimeout: number;
  greetingTimeout: number;
  socketTimeout: number;
  tls: { minVersion: string };
}

export interface MailTransport {
  sendMail(message: SendMailMessage): Promise<unknown>;
  close?: () => void;
}

export type CreateTransport = (options: SmtpTransportOptions) => MailTransport | Promise<MailTransport>;

export function defaultCreateTransport(options: SmtpTransportOptions): Promise<MailTransport>;

export interface RunOptions {
  argv?: string[];
  env?: Record<string, string | undefined>;
  createTransport?: CreateTransport;
  log?: (line: string) => void;
  warn?: (line: string) => void;
}

export function run(options?: RunOptions): Promise<number>;
