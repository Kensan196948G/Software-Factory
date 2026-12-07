import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createCrashHandler,
  createFatalLogWriter,
  describeCrash,
  registerCrashHandlers,
  writeFatalLog,
} from '../../src/api/crash.js';

// 2026-12-05 の本番 API クラッシュ（journal に例外・スタックが無かった）を受けてのフェイルファスト。
// ハンドラの登録・ログの形・exit(1) の呼び出し・二重実行防止・SIGTERM との競合回避を検証する。

afterEach(() => {
  vi.restoreAllMocks();
});

describe('describeCrash', () => {
  it('Error は名前・メッセージ・スタックを記録できる形にする', () => {
    const payload = describeCrash(new TypeError('boom'));
    expect(payload).toMatchObject({ level: 'fatal', msg: 'uncaught', errName: 'TypeError', errMessage: 'boom' });
    expect(payload.stack).toContain('TypeError: boom');
  });

  it('Error でない値（文字列・オブジェクト）でも 1 行にできる形にする', () => {
    expect(describeCrash('plain failure')).toMatchObject({ errName: 'string', errMessage: 'plain failure', stack: null });
    expect(describeCrash({ code: 'ECONNRESET' })).toMatchObject({ errName: 'object', stack: null });
    expect(describeCrash({ code: 'ECONNRESET' }).errMessage).toContain('ECONNRESET');
    const circular: Record<string, unknown> = { code: 'E_CIRCULAR' };
    circular.self = circular;
    expect(() => describeCrash(circular)).not.toThrow();
  });

  it('長すぎるメッセージ・スタックは切り詰める（ログを溢れさせない）', () => {
    const error = new Error('x'.repeat(5000));
    const payload = describeCrash(error);
    expect(payload.errMessage.length).toBeLessThan(2100);
    expect(payload.errMessage).toContain('切り詰め');
  });
});

describe('writeFatalLog', () => {
  it('console.error へ JSON 1 行で出す（レベル・メッセージ・名前・スタック）', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const payload = describeCrash(new Error('database connection lost'));
    writeFatalLog(payload);
    expect(spy).toHaveBeenCalledTimes(1);
    const line = spy.mock.calls[0]?.[0];
    expect(typeof line).toBe('string');
    expect(String(line)).not.toContain('\n');
    const parsed = JSON.parse(String(line));
    expect(parsed).toMatchObject({
      level: 'fatal',
      msg: 'uncaught',
      errName: 'Error',
      errMessage: 'database connection lost',
    });
    expect(parsed.stack).toContain('Error: database connection lost');
  });
});

describe('createFatalLogWriter', () => {
  it('app.log.fatal があれば構造化ログへ出す（レベルは fatal・msg は uncaught）', () => {
    const fatal = vi.fn();
    const writer = createFatalLogWriter({ fatal });
    writer(describeCrash(new Error('boom')));
    expect(fatal).toHaveBeenCalledTimes(1);
    const [fields, message] = fatal.mock.calls[0] ?? [];
    expect(message).toBe('uncaught');
    expect(fields).toMatchObject({ errName: 'Error', errMessage: 'boom' });
    expect(String(fields.stack)).toContain('Error: boom');
  });

  it('app.log が無い・fatal が失敗した場合は console.error の JSON へ落とす（記録を落とさない）', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    createFatalLogWriter(undefined)(describeCrash(new Error('no-logger')));
    expect(JSON.parse(String(spy.mock.calls[0]?.[0]))).toMatchObject({ level: 'fatal', errMessage: 'no-logger' });

    spy.mockClear();
    createFatalLogWriter({
      fatal: () => {
        throw new Error('logger broke');
      },
    })(describeCrash(new Error('logger-broke')));
    expect(JSON.parse(String(spy.mock.calls[0]?.[0]))).toMatchObject({ level: 'fatal', errMessage: 'logger-broke' });
  });
});

describe('registerCrashHandlers', () => {
  it('uncaughtException と unhandledRejection を登録し、1 回だけ記録して exit(1) する', () => {
    const target = new EventEmitter();
    const writeLog = vi.fn();
    const exit = vi.fn();
    registerCrashHandlers(target, { writeLog, exit });

    target.emit('uncaughtException', new Error('first'));
    expect(writeLog).toHaveBeenCalledTimes(1);
    expect(writeLog.mock.calls[0]?.[0]).toMatchObject({ level: 'fatal', msg: 'uncaught', errName: 'Error', errMessage: 'first' });
    expect(exit).toHaveBeenCalledWith(1);

    // 二重実行しない（unhandledRejection が続けて発火しても増えない）
    target.emit('unhandledRejection', new Error('second'));
    expect(writeLog).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it('SIGTERM の graceful close 中は横取りしない（記録も exit もしない）', () => {
    const target = new EventEmitter();
    const writeLog = vi.fn();
    const exit = vi.fn();
    let shuttingDown = true;
    registerCrashHandlers(target, { writeLog, exit, isShuttingDown: () => shuttingDown });

    target.emit('uncaughtException', new Error('during close'));
    expect(writeLog).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();

    // 終了処理が始まっていなければ従来どおり記録して終了する
    shuttingDown = false;
    target.emit('uncaughtException', new Error('after close'));
    expect(writeLog).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('createCrashHandler は 2 回目の発火を無視する（1 つのハンドラとして直接呼べる）', () => {
    const writeLog = vi.fn();
    const exit = vi.fn();
    const handler = createCrashHandler({ writeLog, exit });
    handler(new Error('first'));
    handler(new Error('second'));
    expect(writeLog).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
  });
});
