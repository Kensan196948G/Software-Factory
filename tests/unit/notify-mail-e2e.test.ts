import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';

// scripts/ops/tests/notify-mail-e2e.test.sh（B6-3）を、既存の必須 quality job が実行する unit suite へ
// 接続する（workflow の変更は不要）。外部送信はしない（127.0.0.1 の SMTP 擬似サーバだけ。
// 一時ファイル・サーバプロセスはシェル側の EXIT trap が消す）。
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

it('メール通知のE2E（notify-mail → ローカルSMTP擬似サーバ・外部送信なし）が全て成功する', () => {
  const output = run('notify-mail-e2e.test.sh');
  expect(output).toContain('/ FAIL 0');
  // 平文テスト用の明示的な opt-out（REQUIRE_TLS=0）で 1 通受信し、内容が unit/result/at だけ
  expect(output).toContain('PASS: E1-1 終了コード 0（送信 OK）');
  expect(output).toContain('PASS: E1-3 1 通受信する');
  expect(output).toContain('PASS: E1-4 封筒（from/to）・件名・本文が unit/result/at だけ');
  expect(output).toContain('PASS: E1-7 出力に秘密（パスワード等）を出さない');
  // 本番の既定（STARTTLS 強制）では、STARTTLS を広告しないサーバへ平文送信しない
  expect(output).toContain('PASS: E2-1 終了コード 1（送信失敗）');
  expect(output).toContain('PASS: E2-3 受信は増えない（1 通のまま）');
  // 後片付け（擬似サーバを残さない）
  expect(output).toContain('PASS: SMTP 擬似サーバを停止した（残したプロセスなし）');
}, 130_000);
