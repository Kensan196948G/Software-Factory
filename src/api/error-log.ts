/**
 * エラーの記録用の最小限の整形（1 行ログを壊さない・長さを抑える）と、JSON 1 行の出力。
 *
 * 秘密を増やさない: ここでは例外そのもの（名前・メッセージ・スタック）だけを扱い、
 * 接続文字列・設定値・リクエスト本文は付けない。呼び出し側も同じ約束を守る。
 */
import { inspect } from 'node:util';

export type ErrorSummary = {
  errName: string;
  errMessage: string;
  stack: string | null;
};

const MAX_NAME = 80;
const MAX_MESSAGE = 2000;
const MAX_STACK = 8000;
/** 制御文字（\n・\r・\t 以外）は 1 行ログを壊さないよう置き換える。 */
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

function cap(value: string, max: number): string {
  const cleaned = value.replace(CONTROL_CHARS, '?');
  return cleaned.length > max ? `${cleaned.slice(0, max)}…（切り詰め）` : cleaned;
}

/** 例外（Error でない値も含む）を、記録できる形にする。値は変更しない。 */
export function describeError(reason: unknown): ErrorSummary {
  if (reason instanceof Error) {
    return {
      errName: cap(reason.name === '' ? 'Error' : reason.name, MAX_NAME),
      errMessage: cap(reason.message, MAX_MESSAGE),
      stack: typeof reason.stack === 'string' ? cap(reason.stack, MAX_STACK) : null,
    };
  }
  let message: string;
  try {
    message = typeof reason === 'string' ? reason : inspect(reason, { depth: 2, breakLength: Infinity });
  } catch {
    message = '(値を文字列にできません)';
  }
  return {
    errName: cap(reason === null ? 'null' : typeof reason, MAX_NAME),
    errMessage: cap(message, MAX_MESSAGE),
    stack: null,
  };
}

/** console.error へ JSON 1 行で出す（systemd の journal でも機械可読のまま残る）。 */
export function writeJsonLine(fields: Record<string, unknown>): void {
  console.error(JSON.stringify(fields));
}
