/**
 * 予期しない例外・未処理の Promise 拒否を「1 回だけ」記録して終了する（fail-fast）。
 *
 * 目的: 2026-12-05 06:45:03 の本番 API クラッシュでは、journal に
 * `Main process exited, code=exited, status=1/FAILURE` しか残らず、例外とスタックが無かった。
 * Node の既定の表示に頼らず、名前・メッセージ・スタックを JSON 1 行で必ず残す。
 *
 * ただし 2026-12-02 の停止は DB 接続断（pg Pool の未処理 'error'）が原因なので、
 * その経路は src/api/db.ts の pool ハンドラで受け止める（こちらは最後の砦）。
 *
 * 守ること:
 *   - 例外を握りつぶして継続しない（記録したら process.exit(1)）。
 *   - 二重実行しない（uncaughtException と unhandledRejection が続けて発火しても 1 回だけ）。
 *   - SIGTERM の graceful close 中は横取りしない（isShuttingDown が真なら何もしない）。
 */
import { describeError, writeJsonLine } from './error-log.js';

/** JSON 1 行で出す形（app.log.fatal のフィールドもこれに合わせる）。 */
export type FatalLogPayload = {
  level: 'fatal';
  msg: 'uncaught';
  errName: string;
  errMessage: string;
  stack: string | null;
};

export type FatalLogWriter = (payload: FatalLogPayload) => void;

/** 例外（Error でない値も含む）を、記録できる形にする。値は変更しない。 */
export function describeCrash(reason: unknown): FatalLogPayload {
  return { level: 'fatal', msg: 'uncaught', ...describeError(reason) };
}

/** フォールバック: console.error へ JSON 1 行（メッセージ・スタックは JSON 文字列としてエスケープされる）。 */
export function writeFatalLog(payload: FatalLogPayload): void {
  writeJsonLine(payload);
}

type FatalCapableLogger = { fatal?: (fields: Record<string, unknown>, message: string) => void };

/**
 * pino（Fastify の app.log）があれば `fatal` で構造化ログを出し、無い・失敗した場合は
 * console.error へ 1 行 JSON を出す。どちらの場合も記録する内容は同じ（名前・メッセージ・スタック）。
 */
export function createFatalLogWriter(logger: FatalCapableLogger | null | undefined): FatalLogWriter {
  return (payload) => {
    const fatal = logger?.fatal;
    if (typeof fatal === 'function') {
      try {
        fatal.call(logger, { errName: payload.errName, errMessage: payload.errMessage, stack: payload.stack }, 'uncaught');
        return;
      } catch {
        // 構造化ログに失敗しても、記録を落とさず下のフォールバックへ
      }
    }
    writeFatalLog(payload);
  };
}

export type CrashHandlerTarget = {
  on(event: 'uncaughtException' | 'unhandledRejection', listener: (reason: unknown) => void): unknown;
};

export type CrashHandlerOptions = {
  writeLog: FatalLogWriter;
  /** 記録のあとに呼ぶ（通常は process.exit(1)）。 */
  exit: (code: number) => void;
  /** SIGTERM の graceful close など、終了処理が始まっているかを返す。 */
  isShuttingDown?: () => boolean;
};

/**
 * 1 回だけ記録して exit するハンドラを作る。
 * 2 回目以降の発火（unhandledRejection → uncaughtException など）は無視する。
 * graceful close 中（isShuttingDown が真）は記録も exit もしない（終了処理と競合させない）。
 */
export function createCrashHandler(options: CrashHandlerOptions): (reason: unknown) => void {
  let handled = false;
  return (reason: unknown) => {
    if (options.isShuttingDown?.() === true) return;
    if (handled) return;
    handled = true;
    options.writeLog(describeCrash(reason));
    options.exit(1);
  };
}

/** process（またはテスト用の EventEmitter）へ uncaughtException / unhandledRejection を登録する。 */
export function registerCrashHandlers(target: CrashHandlerTarget, options: CrashHandlerOptions): (reason: unknown) => void {
  const handler = createCrashHandler(options);
  target.on('uncaughtException', handler);
  target.on('unhandledRejection', handler);
  return handler;
}
