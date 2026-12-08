import { execFile } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

// scripts/ops/notify-env-init.sh（notify.env の雛形生成。B5-4）のテスト。
// HOME はすべて一時ディレクトリに差し替え、実機の ~/.config/mirai-sf/notify.env は読まない・作らない。
// 作成内容に秘密が入らないこと（雛形はコメントとプレースホルダだけ）も検証する。

const SCRIPT = resolve('scripts/ops/notify-env-init.sh');
const TEMPLATE_MARKERS = [
  '# --- webhook（依存なし。ラッパーを ~/.local/bin に置く例）---',
  'MIRAI_SF_SMTP_PASS=CHANGE_ME',
  'MIRAI_SF_NOTIFY_URL=https://alerts.example.com/hooks/CHANGE_ME',
];

type RunResult = { code: number; out: string };

let root = '';
const homes: string[] = [];

function run(args: string[] = [], home: string | null): Promise<RunResult> {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH };
  if (home !== null) env.HOME = home;
  return new Promise((resolvePromise) => {
    execFile(SCRIPT, args, { env, timeout: 20_000 }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
      resolvePromise({ code, out: `${stdout}\n${stderr}` });
    });
  });
}

/** 一時 HOME（0700）を作る。withConfig なら ~/.config（0700）も作る。 */
function makeHome(options: { withConfig?: boolean } = {}): string {
  const home = mkdtempSync(join(root, 'home-'));
  homes.push(home);
  chmodSync(home, 0o700);
  if (options.withConfig ?? true) {
    const config = join(home, '.config');
    mkdirSync(config, { recursive: true, mode: 0o700 });
    chmodSync(config, 0o700);
  }
  return home;
}

const notifyEnv = (home: string) => join(home, '.config/mirai-sf/notify.env');
const cfgDir = (home: string) => join(home, '.config/mirai-sf');

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'mirai-sf-notify-env-init-'));
});

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('notify-env-init.sh（notify.env の雛形生成）', () => {
  it('実行可能（手動コマンドとして直接実行できる）', () => {
    expect(statSync(SCRIPT).mode & 0o111).not.toBe(0);
  });

  it('notify.env が無ければ 0600（親 0700）で作る。雛形はコメントだけで秘密を含まない', async () => {
    const home = makeHome();
    const { code, out } = await run([], home);
    expect(code, out).toBe(0);
    expect(existsSync(notifyEnv(home))).toBe(true);
    expect(statSync(notifyEnv(home)).mode & 0o777).toBe(0o600);
    expect(statSync(cfgDir(home)).mode & 0o777).toBe(0o700);

    const content = readFileSync(notifyEnv(home), 'utf8');
    for (const marker of TEMPLATE_MARKERS) expect(content).toContain(marker);
    // 有効な設定行は無い（すべてコメント）。秘密らしき値も無い
    const active = content.split('\n').filter((line) => line !== '' && !line.startsWith('#'));
    expect(active).toEqual([]);
    expect(content).not.toMatch(/SECRET|BEGIN .*PRIVATE KEY|gh[pousr]_[A-Za-z0-9]{20,}/);
    // 出力に雛形の内容（設定例の行）を出さない
    expect(out).toContain('作成しました');
    expect(out).not.toContain('MIRAI_SF_SMTP_PASS=CHANGE_ME');
    expect(out).not.toContain('MIRAI_SF_NOTIFY_URL=');
  });

  it('~/.config が無ければ 0700 で作り、その下に 0700 の設定ディレクトリを作る', async () => {
    const home = makeHome({ withConfig: false });
    const { code, out } = await run([], home);
    expect(code, out).toBe(0);
    expect(statSync(join(home, '.config')).mode & 0o777).toBe(0o700);
    expect(statSync(cfgDir(home)).mode & 0o777).toBe(0o700);
    expect(statSync(notifyEnv(home)).mode & 0o777).toBe(0o600);
  });

  it('既存の notify.env は上書きしない（exit 1・内容も権限も変えない）', async () => {
    const home = makeHome();
    mkdirSync(cfgDir(home), { recursive: true, mode: 0o700 });
    chmodSync(cfgDir(home), 0o700);
    writeFileSync(notifyEnv(home), 'KEEP=1\n', { mode: 0o600 });
    const before = readFileSync(notifyEnv(home), 'utf8');
    const { code, out } = await run([], home);
    expect(code, out).toBe(1);
    expect(out).toContain('既にあります');
    expect(readFileSync(notifyEnv(home), 'utf8')).toBe(before);
    expect(statSync(notifyEnv(home)).mode & 0o777).toBe(0o600);
  });

  it('notify.env が symlink でも上書きしない（リンク先も変えない）', async () => {
    const home = makeHome();
    mkdirSync(cfgDir(home), { recursive: true, mode: 0o700 });
    chmodSync(cfgDir(home), 0o700);
    const target = join(home, 'outside.env');
    writeFileSync(target, 'KEEP=1\n', { mode: 0o600 });
    symlinkSync(target, notifyEnv(home));
    const { code, out } = await run([], home);
    expect(code, out).toBe(1);
    expect(readFileSync(target, 'utf8')).toBe('KEEP=1\n');
  });

  it('--dry-run は内容を表示するだけで、ファイルもディレクトリも作らない', async () => {
    const home = makeHome({ withConfig: false });
    const { code, out } = await run(['--dry-run'], home);
    expect(code, out).toBe(0);
    for (const marker of TEMPLATE_MARKERS) expect(out).toContain(marker);
    expect(out).toContain('dry-run');
    expect(out).not.toMatch(/SECRET|BEGIN .*PRIVATE KEY/);
    expect(existsSync(join(home, '.config'))).toBe(false);
    expect(existsSync(notifyEnv(home))).toBe(false);
  });

  it('--dry-run でも既存ファイルがあれば exit 1（上書きしない）', async () => {
    const home = makeHome();
    mkdirSync(cfgDir(home), { recursive: true, mode: 0o700 });
    chmodSync(cfgDir(home), 0o700);
    writeFileSync(notifyEnv(home), 'KEEP=1\n', { mode: 0o600 });
    const { code, out } = await run(['--dry-run'], home);
    expect(code, out).toBe(1);
    expect(out).toContain('既にあります');
    expect(readFileSync(notifyEnv(home), 'utf8')).toBe('KEEP=1\n');
  });

  it('~/.config が group/other に書込み可能なら exit 2（本文の検査と同じ）', async () => {
    const home = makeHome({ withConfig: false });
    mkdirSync(join(home, '.config'), { recursive: true, mode: 0o700 });
    chmodSync(join(home, '.config'), 0o777);
    const { code, out } = await run([], home);
    expect(code, out).toBe(2);
    expect(out).toContain('環境が不正');
    expect(existsSync(notifyEnv(home))).toBe(false);
  });

  it('~/.config/mirai-sf が symlink なら exit 2（作成しない）', async () => {
    const home = makeHome();
    const real = join(home, 'real-config');
    mkdirSync(real, { recursive: true, mode: 0o700 });
    chmodSync(real, 0o700);
    symlinkSync(real, cfgDir(home));
    const { code, out } = await run([], home);
    expect(code, out).toBe(2);
    expect(existsSync(join(real, 'notify.env'))).toBe(false);
  });

  it('HOME が不正（未設定）なら exit 2', async () => {
    const { code, out } = await run([], null);
    expect(code, out).toBe(2);
    expect(out).toContain('HOME が不正');
  });

  it('引数不正は exit 2、--help は exit 0（作成しない）', async () => {
    const home = makeHome();
    const invalid = await run(['--unknown'], home);
    expect(invalid.code, invalid.out).toBe(2);
    const help = await run(['--help'], home);
    expect(help.code, help.out).toBe(0);
    expect(help.out).toContain('使い方');
    expect(existsSync(notifyEnv(home))).toBe(false);
  });
});
