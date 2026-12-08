import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// scripts/ops/gen-docs-index.mjs（docs/production 索引の生成。B5-3 / B5-8）のテスト。
// 生成・--check・--stdout は一時ディレクトリの docs で検証する（実ドキュメントは変更しない）。
// 最後の 1 ケースだけ、リポジトリの実 docs/production/README.md が生成結果と一致することを検証する。

const SCRIPT = resolve('scripts/ops/gen-docs-index.mjs');
const REPO_DOCS = resolve('docs/production');
const MAJOR_ADR = '本番基盤 ADR（Production Architecture Decision Record）';
const MAJOR_RUNBOOK = '本番（Production）運用手順';

type RunResult = { code: number; out: string };

let root = '';

function run(args: string[]): Promise<RunResult> {
  return new Promise((resolvePromise) => {
    execFile(process.execPath, [SCRIPT, ...args], { timeout: 20_000 }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
      resolvePromise({ code, out: `${stdout}\n${stderr}` });
    });
  });
}

/** 一時 docs ディレクトリを作り、指定のファイルを書く（README は書かない）。 */
function makeDocs(files: Record<string, string>): string {
  const dir = mkdtempSync(join(root, 'docs-'));
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content, 'utf8');
  }
  return dir;
}

const baseFiles = () => ({
  '00-adr.md': `# ${MAJOR_ADR}\n\n本文\n`,
  '02-runbook.md': `# ${MAJOR_RUNBOOK}\n\n本文\n`,
  'b.md': '# B の見出し\n\n本文\n',
  'a.md': '# A の見出し\n',
  'z-no-h1.md': '見出しの無い本文だけ\n',
});

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'mirai-sf-gen-docs-index-'));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('gen-docs-index.mjs（docs 索引の生成）', () => {
  it('--stdout は索引を出力するだけで書かない。主要文書→全記録（ファイル名順）の形式', async () => {
    const dir = makeDocs({ ...baseFiles(), 'README.md': '古い索引（上書きしないこと）\n' });
    const { code, out } = await run(['--docs', dir, '--stdout']);
    expect(code, out).toBe(0);
    expect(out.startsWith('# 本番ドキュメント索引（docs/production）\n')).toBe(true);
    expect(out).toContain('- 生成: ');
    expect(out).toContain('## 主要文書');
    expect(out).toContain('## 全記録（ファイル名順）');
    // 主要文書は MAJOR_DOCS の順（00 → 02）、全記録はファイル名順（a → b → z）
    const majorSection = out.slice(out.indexOf('## 主要文書'), out.indexOf('## 全記録'));
    expect(majorSection).toContain(`- [00-adr.md](00-adr.md) — ${MAJOR_ADR}`);
    expect(majorSection).toContain(`- [02-runbook.md](02-runbook.md) — ${MAJOR_RUNBOOK}`);
    expect(majorSection.indexOf('00-adr.md')).toBeLessThan(majorSection.indexOf('02-runbook.md'));
    const allSection = out.slice(out.indexOf('## 全記録'));
    expect(allSection.indexOf('- [a.md]')).toBeLessThan(allSection.indexOf('- [b.md]'));
    expect(allSection.indexOf('- [b.md]')).toBeLessThan(allSection.indexOf('- [z-no-h1.md]'));
    // README.md 自身は索引に載せない
    expect(out).not.toContain('[README.md](README.md)');
    // --stdout は書かない
    expect(readFileSync(join(dir, 'README.md'), 'utf8')).toBe('古い索引（上書きしないこと）\n');
  });

  it('H1 見出しが無いファイルは「（H1 見出しなし）」で載せ、警告を出す', async () => {
    const dir = makeDocs(baseFiles());
    const { code, out } = await run(['--docs', dir, '--stdout']);
    expect(code, out).toBe(0);
    expect(out).toContain('- [z-no-h1.md](z-no-h1.md) — （H1 見出しなし）');
    expect(out).toContain('H1 見出しがありません: z-no-h1.md');
  });

  it('主要文書の見出しが変わったら警告を出し、生成には実際の見出しを使う', async () => {
    const files = baseFiles();
    files['00-adr.md'] = '# 変わった見出し\n';
    const dir = makeDocs(files);
    const { code, out } = await run(['--docs', dir, '--stdout']);
    expect(code, out).toBe(0);
    expect(out).toContain('- [00-adr.md](00-adr.md) — 変わった見出し');
    expect(out).toContain('主要文書 00-adr.md の見出しが変わっています');
  });

  it('引数なしで生成（既存と同一なら「変更なし」・内容は変えない）', async () => {
    const dir = makeDocs(baseFiles());
    const first = await run(['--docs', dir]);
    expect(first.code, first.out).toBe(0);
    expect(existsSync(join(dir, 'README.md'))).toBe(true);
    const written = readFileSync(join(dir, 'README.md'), 'utf8');
    expect(written.endsWith('\n')).toBe(true);
    expect(written.endsWith('\n\n')).toBe(false);
    const second = await run(['--docs', dir]);
    expect(second.code, second.out).toBe(0);
    expect(second.out).toContain('変更なし');
    expect(readFileSync(join(dir, 'README.md'), 'utf8')).toBe(written);
    // H1 が無いファイルがあっても、生成した索引との --check は一致する
    const checked = await run(['--docs', dir, '--check']);
    expect(checked.code, checked.out).toBe(0);
    expect(checked.out).toContain('一致します');
  });

  it('--check は不一致を exit 1 で知らせ、差分の要点だけを出す（ファイルは書き換えない）', async () => {
    const dir = makeDocs(baseFiles());
    await run(['--docs', dir]);
    const broken = `${readFileSync(join(dir, 'README.md'), 'utf8')}- [extra.md](extra.md) — 追加された行\n`;
    writeFileSync(join(dir, 'README.md'), broken, 'utf8');
    const { code, out } = await run(['--docs', dir, '--check']);
    expect(code, out).toBe(1);
    expect(out).toContain('一致しません');
    expect(out).toContain('行数');
    expect(out).toContain('最初の差分');
    expect(out).toContain('再生成');
    expect(readFileSync(join(dir, 'README.md'), 'utf8')).toBe(broken); // 書き換えない
  });

  it('--check は索引が無ければ exit 1', async () => {
    const dir = makeDocs(baseFiles());
    const { code, out } = await run(['--docs', dir, '--check']);
    expect(code, out).toBe(1);
    expect(out).toContain('索引がありません');
  });

  it('引数不正は exit 2（--check と --stdout の同時指定を含む）', async () => {
    const dir = makeDocs(baseFiles());
    for (const args of [['--docs', dir, '--unknown'], ['--docs', dir, '--check', '--stdout'], ['--docs']]) {
      const { code, out } = await run(args);
      expect(code, `${args.join(' ')}\n${out}`).toBe(2);
    }
  });

  // B5-8: リポジトリの実 docs/production/README.md が生成結果と一致する。
  // 索引を更新したら生成スクリプトで再生成する（Lead の docs PR の前提）。
  it('実リポジトリの docs/production/README.md は生成結果と一致する', async () => {
    const { code, out } = await run(['--docs', REPO_DOCS, '--check']);
    expect(code, out).toBe(0);
    expect(out).toContain('一致します');
  });
});
