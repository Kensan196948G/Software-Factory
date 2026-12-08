#!/usr/bin/env node
/**
 * docs/production の索引（README.md）を、各 *.md の H1 見出しから生成する（B5-3）。
 *
 * 形式（正本は既存の docs/production/README.md）:
 *   # 本番ドキュメント索引（docs/production）
 *
 *   - 生成: <固定の注記>。`docs/production/*.md` の見出しから自動生成。
 *   - まず読む: 下の「主要文書」→ 必要に応じて「全記録」。
 *
 *   ## 主要文書
 *
 *   - [file](file) — H1 の見出し
 *   （MAJOR_DOCS の固定リストの順。README.md 自身は含めない）
 *
 *   ## 全記録（ファイル名順）
 *
 *   - [file](file) — H1 の見出し
 *   （主要文書を除く全 *.md をファイル名順）
 *
 * H1 見出しが無いファイルは「（H1 見出しなし）」として載せ、警告を stderr へ出す。
 * 主要文書の見出しが MAJOR_DOCS の想定と変わったときも警告を出す（生成には実際の見出しを使う）。
 * 索引そのものは読み取りと生成だけで、他の文書には触れない。
 *
 * 使い方:
 *   node scripts/ops/gen-docs-index.mjs             # docs/production/README.md を再生成する
 *   node scripts/ops/gen-docs-index.mjs --check     # 生成結果と既存の一致を検証（不一致は exit 1）
 *   node scripts/ops/gen-docs-index.mjs --stdout    # 生成結果を stdout へ出すだけ（書かない）
 *   node scripts/ops/gen-docs-index.mjs --docs DIR  # 対象ディレクトリを差し替える（テスト用）
 *
 * 終了コード:
 *   0 = 生成・検証に成功
 *   1 = --check の不一致、または生成できない（対象ディレクトリ・索引が読めない）
 *   2 = 引数不正
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_DOCS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../docs/production');
const INDEX_FILE = 'README.md';
const TITLE = '本番ドキュメント索引（docs/production）';
// 生成の注記。索引を作り直したときにここだけを更新する（--check の比較対象でもある）。
const GENERATED_NOTE =
  '生成: `docs/production/*.md` の H1 見出しから自動生成（手編集しない。再生成は `node scripts/ops/gen-docs-index.mjs`）。';
const READ_FIRST_NOTE = 'まず読む: 下の「主要文書」→ 必要に応じて「全記録」。';
const NO_HEADING = '（H1 見出しなし）';

// 「主要文書」の固定リスト（現在の 9 件）。見出しが変わったら警告する。
const MAJOR_DOCS = [
  { file: '00-adr.md', heading: '本番基盤 ADR（Production Architecture Decision Record）' },
  { file: '02-runbook.md', heading: '本番（Production）運用手順' },
  { file: '07-slo-and-measurement.md', heading: 'SLO と計測（Q-12 数値目標）' },
  { file: '26-release-status.md', heading: '本番の状態・承認・用語の正本（2026-11-09）' },
  { file: '62-production-hardening-baseline-20261207.md', heading: '本番構築ハードニング 基準実測（2026-12-07）' },
  { file: '64-production-hardening-result-20261207.md', heading: '本番ハードニング 10ステップ 実施記録（2026-12-07）' },
  {
    file: '70-batch2-result-20261208.md',
    heading: 'バッチ2 実施記録（2026-12-08 / 再起動監視・通知・SLO日次レポート・受入半自動化・依存更新・監査CI）',
  },
  {
    file: '73-batch3-result-20261208.md',
    heading: 'バッチ3 実施記録（2026-12-08 / メール通知・SLO保持・外形監視・runbook整理・性能再測・門禁資料更新）',
  },
  {
    file: '76-batch4-result-20261208.md',
    heading: 'バッチ4 実施記録（2026-12-08 / RTO修正・通知E2E・SLO保持実証・回転・索引・受入/門禁ドラフト）',
  },
];

const USAGE = `使い方: node scripts/ops/gen-docs-index.mjs [--check | --stdout] [--docs DIR]
  (引数なし)  docs/production/README.md を再生成する
  --check     生成結果と既存の索引が一致するか検証する（不一致は exit 1。書き込まない）
  --stdout    生成結果を stdout へ出すだけ（書き込まない）
  --docs DIR  対象ディレクトリを差し替える（テスト用。既定は docs/production）
終了コード: 0=成功 / 1=不一致・生成できない / 2=引数不正`;

/** ファイル内容の最初の H1（`# ` で始まる行）を返す。無ければ null。 */
function extractHeading(text) {
  for (const line of text.split('\n')) {
    if (line.startsWith('# ')) return line.slice(2).trim();
  }
  return null;
}

/** 対象ディレクトリの *.md（README.md を除く）をファイル名順に返す。 */
function listDocFiles(docsDir) {
  return readdirSync(docsDir)
    .filter((name) => name.endsWith('.md') && name !== INDEX_FILE)
    .sort();
}

/**
 * 索引を生成する。戻り値: { content, files, major, warnings }。
 * warnings は stderr へ出す（生成結果には入れない）。
 */
function buildIndex(docsDir) {
  const warnings = [];
  let names;
  try {
    names = listDocFiles(docsDir);
  } catch {
    return { error: `対象ディレクトリを読めません: ${docsDir}` };
  }
  const entries = [];
  for (const file of names) {
    let text;
    try {
      text = readFileSync(join(docsDir, file), 'utf8');
    } catch {
      warnings.push(`ファイルを読めません: ${file}`);
      continue;
    }
    const heading = extractHeading(text);
    if (heading === null) warnings.push(`H1 見出しがありません: ${file}`);
    entries.push({ file, heading });
  }

  const majorFiles = new Set(MAJOR_DOCS.map((entry) => entry.file));
  const major = [];
  for (const expected of MAJOR_DOCS) {
    const entry = entries.find((candidate) => candidate.file === expected.file);
    if (entry === undefined) {
      warnings.push(`主要文書がありません: ${expected.file}`);
      continue;
    }
    if (entry.heading !== expected.heading) {
      warnings.push(
        `主要文書 ${expected.file} の見出しが変わっています（想定: ${expected.heading} / 実際: ${entry.heading ?? NO_HEADING}）`,
      );
    }
    major.push({ file: entry.file, heading: entry.heading ?? expected.heading });
  }
  const rest = entries
    .filter((entry) => !majorFiles.has(entry.file))
    .map((entry) => ({ file: entry.file, heading: entry.heading ?? NO_HEADING }));

  const lines = [
    `# ${TITLE}`,
    '',
    `- ${GENERATED_NOTE}`,
    `- ${READ_FIRST_NOTE}`,
    '',
    '## 主要文書',
    '',
    ...major.map((entry) => `- [${entry.file}](${entry.file}) — ${entry.heading}`),
    '',
    '## 全記録（ファイル名順）',
    '',
    ...rest.map((entry) => `- [${entry.file}](${entry.file}) — ${entry.heading}`),
    '',
  ];
  // 末尾は改行 1 つだけ（既存の索引と同じ）。空セクションでも余分な空行を増やさない。
  return {
    content: lines.join('\n').replace(/\n+$/, '\n'),
    files: entries.length,
    major: major.length,
    warnings,
  };
}

/** --check 用の差分の要点（先頭の差分と行数だけ。内容の全体は出さない）。 */
function summarizeDiff(current, generated) {
  const currentLines = current.split('\n');
  const generatedLines = generated.split('\n');
  let first = -1;
  const max = Math.max(currentLines.length, generatedLines.length);
  for (let index = 0; index < max; index += 1) {
    if (currentLines[index] !== generatedLines[index]) {
      first = index;
      break;
    }
  }
  const currentSet = new Set(currentLines);
  const generatedSet = new Set(generatedLines);
  let generatedOnly = 0;
  let currentOnly = 0;
  for (const line of generatedLines) if (!currentSet.has(line)) generatedOnly += 1;
  for (const line of currentLines) if (!generatedSet.has(line)) currentOnly += 1;
  return [
    `NG: 索引が生成結果と一致しません（--check）`,
    `  - 行数: 既存 ${currentLines.length} / 生成 ${generatedLines.length}`,
    `  - 最初の差分: ${first + 1} 行目`,
    `      生成: ${generatedLines[first] ?? '（なし）'}`,
    `      既存: ${currentLines[first] ?? '（なし）'}`,
    `  - 生成のみの行: ${generatedOnly} / 既存のみの行: ${currentOnly}`,
    `  - 再生成: node scripts/ops/gen-docs-index.mjs`,
  ].join('\n');
}

/** 引数を解析する。値は検証し、エラー文言に値そのものを出さない。 */
function parseArgs(argv) {
  const options = { docsDir: DEFAULT_DOCS_DIR, check: false, stdout: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--check') {
      options.check = true;
      continue;
    }
    if (arg === '--stdout') {
      options.stdout = true;
      continue;
    }
    if (arg === '--help' || arg === '-h') return { help: true };
    if (arg === '--docs') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) return { error: '--docs に値がありません' };
      index += 1;
      options.docsDir = resolve(value);
      continue;
    }
    return { error: '不明なオプションがあります（値は出しません）' };
  }
  if (options.check && options.stdout) return { error: '--check と --stdout は同時に使えません' };
  return { options };
}

function showWarnings(warnings) {
  for (const warning of warnings) console.error(`[docs-index] 警告: ${warning}`);
}

function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log(USAGE);
    return 0;
  }
  if (parsed.error) {
    console.error(`docs-index: ${parsed.error}`);
    console.error(USAGE);
    return 2;
  }
  const options = parsed.options;
  const generated = buildIndex(options.docsDir);
  if (generated.error) {
    console.error(`docs-index: ${generated.error}`);
    return 1;
  }
  showWarnings(generated.warnings);
  const indexPath = join(options.docsDir, INDEX_FILE);
  const summary = `全 ${generated.files} 件 / 主要 ${generated.major} 件`;

  if (options.stdout) {
    process.stdout.write(generated.content);
    return 0;
  }

  if (options.check) {
    let current;
    try {
      current = readFileSync(indexPath, 'utf8');
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        console.error(`docs-index: 索引がありません（--check）: ${indexPath}`);
        return 1;
      }
      console.error('docs-index: 索引を読めません（--check）');
      return 1;
    }
    if (current === generated.content) {
      console.log(`OK: ${indexPath} は生成結果と一致します（${summary}）`);
      return 0;
    }
    console.error(summarizeDiff(current, generated.content));
    return 1;
  }

  let current = null;
  try {
    current = readFileSync(indexPath, 'utf8');
  } catch (error) {
    if (!error || error.code !== 'ENOENT') {
      console.error('docs-index: 索引を読めません（生成）');
      return 1;
    }
  }
  if (current === generated.content) {
    console.log(`変更なし: ${indexPath}（${summary}）`);
    return 0;
  }
  try {
    writeFileSync(indexPath, generated.content, { mode: 0o644 });
  } catch {
    console.error('docs-index: 索引を書き込めません（生成）');
    return 1;
  }
  console.log(`更新: ${indexPath}（${summary}）`);
  return 0;
}

process.exitCode = main();
