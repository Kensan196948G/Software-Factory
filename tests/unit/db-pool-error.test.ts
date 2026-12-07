import { afterEach, describe, expect, it, vi } from 'vitest';
import { handlePoolError, pool } from '../../src/api/db.js';

// 2026-12-02 06:45:13 / 2026-12-05 06:45:03 の本番 API 停止（PostgreSQL 再起動 → pg Pool の
// 未処理 'error' → exit 1）を受けての回帰テスト。
// 実 DB には接続しない（Pool を作るだけで、クエリは投げない）。

afterEach(() => {
  vi.restoreAllMocks();
});

/** process.exit を「呼ばれたらテストを失敗させる」スパイにする。 */
function watchExit() {
  return vi.spyOn(process, 'exit').mockImplementation(() => {
    throw new Error('process.exit が呼ばれました（DB 断絶でプロセスを落としてはいけない）');
  });
}

function captureLog() {
  return vi.spyOn(console, 'error').mockImplementation(() => undefined);
}

describe('pg Pool の error ハンドラ', () => {
  it("pool に 'error' リスナーが登録されている（未処理イベントで落ちない）", () => {
    expect(pool.listenerCount('error')).toBeGreaterThanOrEqual(1);
  });

  it('接続断のエラーを構造化ログに記録し、プロセスを終了しない', () => {
    const log = captureLog();
    const exit = watchExit();
    handlePoolError(new Error('terminating connection due to administrator command'));

    expect(exit).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledTimes(1);
    const line = String(log.mock.calls[0]?.[0]);
    expect(JSON.parse(line)).toEqual({
      level: 'error',
      msg: 'pool error',
      errName: 'Error',
      errMessage: 'terminating connection due to administrator command',
    });
  });

  it("pool が 'error' を emit しても throw せず、記録だけして続行する（実機と同じ経路）", () => {
    const log = captureLog();
    const exit = watchExit();

    // pg-pool の Client.idleListener は BoundPool に 'error' を emit する（2026-12-02 の journal と同じ経路）
    expect(() => pool.emit('error', new Error('Connection terminated unexpectedly'))).not.toThrow();

    expect(exit).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
      level: 'error',
      msg: 'pool error',
      errName: 'Error',
      errMessage: 'Connection terminated unexpectedly',
    });
  });

  it('Error でない値でも記録できる（文字列・コード付きオブジェクト）', () => {
    const log = captureLog();
    watchExit();
    handlePoolError('connection lost');
    handlePoolError({ code: '57P01' });

    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({ errName: 'string', errMessage: 'connection lost' });
    const second = JSON.parse(String(log.mock.calls[1]?.[0]));
    expect(second.errName).toBe('object');
    expect(second.errMessage).toContain('57P01');
  });

  it('接続文字列・資格情報をログへ足さない', () => {
    const log = captureLog();
    watchExit();
    handlePoolError(new Error('terminating connection due to administrator command'));

    const line = String(log.mock.calls[0]?.[0]);
    expect(line).not.toContain('postgresql://');
    expect(line).not.toContain('application_name');
    const databaseUrl = process.env.DATABASE_URL;
    if (typeof databaseUrl === 'string' && databaseUrl !== '') expect(line).not.toContain(databaseUrl);
  });
});
