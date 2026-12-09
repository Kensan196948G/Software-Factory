#!/usr/bin/env node
/**
 * リソース監視（読取り専用・依存なし）。B10-2。
 *
 * 取得するもの（ルート領域 `/` と、プロセスから見えるシステム全体）:
 *   1. ディスク使用率（`fs.statfsSync('/')` の blocks / bfree / bavail）
 *   2. inode 使用率（同じ statfs の files / ffree。ファイルシステムが 0 を返す場合は「確認できない」）
 *   3. メモリの空き（`/proc/meminfo` の MemAvailable / MemTotal）
 *   4. load average 1 分（`os.loadavg()[0]`）と CPU 数（`os.cpus().length`）
 *
 * 閾値（既定）:
 *   ディスク 80% 警告 / 90% 重大、inode 80% / 90%、
 *   メモリ空き 10% 未満 警告 / 5% 未満 重大、load は CPU 数×2 超過 警告 / ×4 超過 重大。
 *   1 つでも超えたら exit 1（oneshot unit が failed になり OnFailure で記録される）。
 *
 * 判定は `scripts/ops/lib/observe/resource-check.mjs`（純粋関数）にある。ここは取得と CLI だけを持つ。
 * 取得をテストするときは純粋関数へ metrics を注入する（実機の値を読まない）。
 *
 * 出力しないもの: ホスト名・IP・URL・接続文字列・秘密。パスは `/` だけ。
 *
 * 使い方:
 *   node scripts/ops/resource-check.mjs              # テキスト（1 画面）
 *   node scripts/ops/resource-check.mjs --json       # 機械可読
 *   node scripts/ops/resource-check.mjs --warn-only  # 閾値超過でも exit 0（表示は同じ）
 *   node scripts/ops/resource-check.mjs --help
 *
 * 終了コード: 0=閾値内（--warn-only は常に 0）/ 1=閾値超過・取得失敗 / 2=引数不正
 */
import { readFileSync, statfsSync } from 'node:fs';
import { cpus, loadavg } from 'node:os';
import { DEFAULT_THRESHOLDS, buildReport, parseArgs, parseMeminfo, resolveExitCode } from './lib/observe/resource-check.mjs';

const USAGE = `使い方: node scripts/ops/resource-check.mjs [--json] [--warn-only]
  --json       JSON だけを stdout へ出す
  --warn-only  閾値を超えても exit 0（表示は同じ。定期実行の検証用）
  --help       この使い方を表示する
閾値: ディスク/inode 80% 警告・90% 重大、メモリ空き 10% 未満警告・5% 未満重大、
      load は CPU 数×2 超過警告・×4 超過重大
終了コード: 0=閾値内 / 1=閾値超過・取得失敗 / 2=引数不正`;

/** ルート領域とシステム全体の値を取得する（読取りのみ。秘密・ホスト名は読まない）。 */
export function collectMetrics() {
  const stat = statfsSync('/');
  const blockSize = Number(stat.bsize);
  const blocks = Number(stat.blocks);
  const bfree = Number(stat.bfree);
  const bavail = Number(stat.bavail);
  const files = Number(stat.files);
  const ffree = Number(stat.ffree);
  const disk =
    Number.isFinite(blockSize) && Number.isFinite(blocks) && Number.isFinite(bfree) && Number.isFinite(bavail) && blockSize > 0
      ? {
          totalBytes: blocks * blockSize,
          usedBytes: (blocks - bfree) * blockSize,
          availableBytes: bavail * blockSize,
        }
      : null;
  const inode =
    Number.isFinite(files) && files > 0 && Number.isFinite(ffree) && ffree >= 0
      ? { total: files, used: files - ffree, available: ffree }
      : null;

  let memory = null;
  try {
    memory = parseMeminfo(readFileSync('/proc/meminfo', 'utf8'));
  } catch {
    memory = null;
  }

  const cpuCount = cpus().length > 0 ? cpus().length : 1;
  const load1 = loadavg()[0];
  return { disk, inode, memory, load: { load1, cpus: cpuCount } };
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '-';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

function formatKb(kb) {
  if (!Number.isFinite(kb) || kb < 0) return '-';
  return formatBytes(kb * 1024);
}

function formatPercent(value) {
  return value === null || value === undefined ? '-' : `${value}%`;
}

function statusLabel(status) {
  if (status === 'ok') return 'OK';
  if (status === 'warn') return '警告';
  if (status === 'critical') return '重大';
  return '確認できない';
}

function printText(report) {
  const t = report.thresholds;
  console.log('# リソース監視（読取り専用）');
  console.log(`生成        : ${report.generatedAt}`);
  console.log(
    `ディスク    : / ${formatPercent(report.disk.usedPercent)} 使用（合計 ${formatBytes(report.disk.totalBytes)} / 空き ${formatBytes(report.disk.availableBytes)}。警告 ${t.diskWarnPercent}% / 重大 ${t.diskCriticalPercent}%）${statusLabel(report.disk.status)}`,
  );
  console.log(
    `inode       : ${formatPercent(report.inode.usedPercent)} 使用（合計 ${report.inode.total === null ? '-' : report.inode.total.toLocaleString('en-US')} / 空き ${report.inode.available === null ? '-' : report.inode.available.toLocaleString('en-US')}。警告 ${t.inodeWarnPercent}% / 重大 ${t.inodeCriticalPercent}%）${statusLabel(report.inode.status)}`,
  );
  console.log(
    `メモリ      : 空き ${formatPercent(report.memory.availablePercent)}（MemAvailable ${formatKb(report.memory.availableKb)} / 合計 ${formatKb(report.memory.totalKb)}。警告 ${t.memoryWarnAvailablePercent}% 未満 / 重大 ${t.memoryCriticalAvailablePercent}% 未満）${statusLabel(report.memory.status)}`,
  );
  console.log(
    `load        : ${report.load.load1 === null ? '-' : report.load.load1.toFixed(2)}（${report.load.cpus ?? '-'} コア、1 コアあたり ${report.load.perCpu ?? '-'}。警告 >${report.load.cpus === null ? '-' : report.load.cpus * t.loadWarnMultiplier} / 重大 >${report.load.cpus === null ? '-' : report.load.cpus * t.loadCriticalMultiplier}）${statusLabel(report.load.status)}`,
  );
  for (const warning of report.warnings) console.log(`警告        : ${warning}`);
  for (const critical of report.criticals) console.log(`重大        : ${critical}`);
  console.log(
    `判定        : ${report.status === 'ok' ? 'OK（閾値内）' : report.status === 'critical' ? '重大（閾値超過）' : '警告（閾値超過または確認できない項目あり）'}`,
  );
  console.log(`\n注記: ${report.note}`);
}

function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log(USAGE);
    return 0;
  }
  if (parsed.error) {
    console.error(`resource-check: ${parsed.error}`);
    console.error(USAGE);
    return 2;
  }
  const options = parsed.values;
  let metrics;
  try {
    metrics = collectMetrics();
  } catch {
    // 取得できないものを「閾値内」と偽らない（fail-closed）。詳細（例外文言）は出さない。
    console.error('resource-check: リソース情報を取得できませんでした（詳細は表示しません）');
    return 1;
  }
  const report = buildReport({ nowIso: new Date().toISOString(), metrics, thresholds: DEFAULT_THRESHOLDS });
  if (options.json) console.log(JSON.stringify(report, null, 2));
  else printText(report);
  return resolveExitCode(report.status, options.warnOnly);
}

process.exitCode = main();
