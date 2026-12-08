import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';

// scripts/ops/tests/notify-chain-e2e.test.sh（B4-3）を、既存の必須 quality job が実行する
// unit suite へ接続する（workflow の変更は不要）。外部送信はしない（宛先は 127.0.0.1 だけ。
// 一時 HOME・一時ファイル・サーバプロセスはシェル側の EXIT trap が消す）。
const run = (script: string) => {
  try {
    return execFileSync('bash', [resolve(`scripts/ops/tests/${script}`)], {
      encoding: 'utf8',
      timeout: 120_000,
      maxBuffer: 4 * 1024 * 1024,
    });
  } catch (error) {
    // 失敗した検査項目（FAIL 行）を CI のログに残す。秘密は扱わない隔離テストなので出力してよい
    const out = String((error as { stdout?: unknown }).stdout ?? '');
    const err = String((error as { stderr?: unknown }).stderr ?? '');
    const failed = out.split('\n').filter((line) => line.startsWith('FAIL') || line.includes('/ FAIL'));
    const errTail = err.split('\n').slice(-60).join('\n');
    const outTail = out
      .split('\n')
      .filter((line) => !line.startsWith('PASS'))
      .slice(-60)
      .join('\n');
    throw new Error(
      `${script} が失敗しました:\n${failed.join('\n')}\n--- stdout（PASS 以外の末尾）---\n${outTail}\n--- stderr（末尾）---\n${errTail}`,
    );
  }
};

it('通知チェーンのE2E（本文→webhookラッパー→ローカルHTTP・外部送信なし）が全て成功する', () => {
  const output = run('notify-chain-e2e.test.sh');
  expect(output).toContain('/ FAIL 0');
  // 正常系: 本文 → ラッパー → webhook → 127.0.0.1 の POST とローカル記録
  expect(output).toContain('PASS: E1-1 終了コード 0（外部送信 OK）');
  expect(output).toContain('PASS: E1-3 ローカル HTTP サーバが POST を 1 件受信する');
  expect(output).toContain('PASS: E1-4 POST の URL・Content-Type・JSON（at/unit/result）が正しい');
  expect(output).toContain('PASS: E1-5 alerts.jsonl に 1 行残る');
  // 失敗系: notify.env が 0600 でない → 送信しない exit 4
  expect(output).toContain('PASS: E2-1 終了コード 4');
  expect(output).toContain('PASS: E2-3 送信しない（受信 0 件）');
  // 後片付け（サーバプロセスを残さない）
  expect(output).toContain('PASS: ローカル HTTP サーバを停止した（残したプロセスなし）');
}, 130_000);
