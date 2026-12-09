/**
 * リソース監視の判定部品（純粋関数・I/O なし）。B10-2。
 *
 * 取得（`fs.statfsSync('/')`・`/proc/meminfo`・`os.loadavg()`・`os.cpus()`）は
 * `scripts/ops/resource-check.mjs` が行い、ここでは metrics を受けて閾値判定とレポートの形を作る。
 * テストは metrics を注入して境界を検証する（実機の値を読まない）。
 *
 * 閾値（既定。docs の指定）:
 *   ディスク使用率   : 80% で警告、90% で重大
 *   inode 使用率     : 80% で警告、90% で重大
 *   メモリ空き       : 10% 未満で警告、5% 未満で重大（MemAvailable / MemTotal）
 *   load average(1分): CPU 数 × 2 超過で警告、× 4 超過で重大
 *
 * 出力しないもの: ホスト名・IP・URL・秘密。パスは `/`（ルート領域）だけ。
 */

export const TOOL = 'resource-check';
export const REPORT_VERSION = 1;

/** 既定の閾値。 */
export const DEFAULT_THRESHOLDS = Object.freeze({
  diskWarnPercent: 80,
  diskCriticalPercent: 90,
  inodeWarnPercent: 80,
  inodeCriticalPercent: 90,
  memoryWarnAvailablePercent: 10,
  memoryCriticalAvailablePercent: 5,
  loadWarnMultiplier: 2,
  loadCriticalMultiplier: 4,
});

/** 使用率（%, 小数 2 桁）。計算できないときは null。 */
export function percent(used, total) {
  if (!Number.isFinite(used) || !Number.isFinite(total) || total <= 0 || used < 0) return null;
  return Math.round((used / total) * 10000) / 100;
}

/** 「高いほど悪い」割合の段階。value=null は unknown。境界は「以上」。 */
export function levelForPercent(value, warn, critical) {
  if (value === null || !Number.isFinite(value)) return 'unknown';
  if (value >= critical) return 'critical';
  if (value >= warn) return 'warn';
  return 'ok';
}

/** メモリの空き率（低いほど悪い）。境界は「未満」。 */
export function levelForMemory(availablePercent, warn, critical) {
  if (availablePercent === null || !Number.isFinite(availablePercent)) return 'unknown';
  if (availablePercent < critical) return 'critical';
  if (availablePercent < warn) return 'warn';
  return 'ok';
}

/** load の段階。境界は「超過」（ちょうどは警告にしない）。 */
export function levelForLoad(load1, cpus, warnMultiplier, criticalMultiplier) {
  if (!Number.isFinite(load1) || !Number.isFinite(cpus) || cpus <= 0) return 'unknown';
  const warn = cpus * warnMultiplier;
  const critical = cpus * criticalMultiplier;
  if (load1 > critical) return 'critical';
  if (load1 > warn) return 'warn';
  return 'ok';
}

/** 段階の合成。unknown は「確認できない」ため fail-closed で warn 相当に扱う（critical より弱い）。 */
export function worstLevel(levels) {
  let hasUnknown = false;
  let hasWarn = false;
  for (const level of levels) {
    if (level === 'critical') return 'critical';
    if (level === 'warn') hasWarn = true;
    if (level === 'unknown') hasUnknown = true;
  }
  if (hasWarn || hasUnknown) return 'warn';
  return 'ok';
}

function nonNegativeInt(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

/**
 * 取得した metrics を判定して、チェックごとの status と全体 status を返す。
 * metrics の形（取得側が作る。テストはこれを注入する）:
 *   disk   : { totalBytes, usedBytes, availableBytes } | null
 *   inode  : { total, used, available } | null
 *   memory : { totalKb, availableKb } | null
 *   load   : { load1, cpus } | null
 */
export function evaluate(metrics, thresholds = DEFAULT_THRESHOLDS) {
  const warnings = [];
  const criticals = [];
  const source = metrics !== null && typeof metrics === 'object' ? metrics : {};

  let disk = null;
  if (source.disk && typeof source.disk === 'object') {
    const total = nonNegativeInt(source.disk.totalBytes);
    const used = nonNegativeInt(source.disk.usedBytes);
    const available = nonNegativeInt(source.disk.availableBytes);
    const usedPercent = total === null || used === null ? null : percent(used, total);
    const status = levelForPercent(usedPercent, thresholds.diskWarnPercent, thresholds.diskCriticalPercent);
    disk = { mount: '/', totalBytes: total, usedBytes: used, availableBytes: available, usedPercent, status };
  }
  if (disk === null || disk.status === 'unknown') {
    disk = disk ?? { mount: '/', totalBytes: null, usedBytes: null, availableBytes: null, usedPercent: null, status: 'unknown' };
    warnings.push('ディスク使用率を確認できません');
  } else if (disk.status === 'critical') {
    criticals.push(`ディスク使用率が ${thresholds.diskCriticalPercent}% 以上（${disk.usedPercent}%）`);
  } else if (disk.status === 'warn') {
    warnings.push(`ディスク使用率が ${thresholds.diskWarnPercent}% 以上（${disk.usedPercent}%）`);
  }

  let inode = null;
  if (source.inode && typeof source.inode === 'object') {
    const total = nonNegativeInt(source.inode.total);
    const used = nonNegativeInt(source.inode.used);
    const available = nonNegativeInt(source.inode.available);
    const usedPercent = total === null || used === null ? null : percent(used, total);
    const status = levelForPercent(usedPercent, thresholds.inodeWarnPercent, thresholds.inodeCriticalPercent);
    inode = { total, used, available, usedPercent, status };
  }
  if (inode === null || inode.status === 'unknown') {
    inode = inode ?? { total: null, used: null, available: null, usedPercent: null, status: 'unknown' };
    warnings.push('inode 使用率を確認できません（ファイルシステムが inode 数を返さない場合は未対応）');
  } else if (inode.status === 'critical') {
    criticals.push(`inode 使用率が ${thresholds.inodeCriticalPercent}% 以上（${inode.usedPercent}%）`);
  } else if (inode.status === 'warn') {
    warnings.push(`inode 使用率が ${thresholds.inodeWarnPercent}% 以上（${inode.usedPercent}%）`);
  }

  let memory = null;
  if (source.memory && typeof source.memory === 'object') {
    const totalKb = nonNegativeInt(source.memory.totalKb);
    const availableKb = nonNegativeInt(source.memory.availableKb);
    const availablePercent = totalKb === null || availableKb === null ? null : percent(availableKb, totalKb);
    const status = levelForMemory(
      availablePercent,
      thresholds.memoryWarnAvailablePercent,
      thresholds.memoryCriticalAvailablePercent,
    );
    memory = { totalKb, availableKb, availablePercent, status };
  }
  if (memory === null || memory.status === 'unknown') {
    memory = memory ?? { totalKb: null, availableKb: null, availablePercent: null, status: 'unknown' };
    warnings.push('メモリの空き（MemAvailable）を確認できません');
  } else if (memory.status === 'critical') {
    criticals.push(`メモリの空きが ${thresholds.memoryCriticalAvailablePercent}% 未満（${memory.availablePercent}%）`);
  } else if (memory.status === 'warn') {
    warnings.push(`メモリの空きが ${thresholds.memoryWarnAvailablePercent}% 未満（${memory.availablePercent}%）`);
  }

  let load = null;
  if (source.load && typeof source.load === 'object') {
    const load1 =
      typeof source.load.load1 === 'number' && Number.isFinite(source.load.load1) && source.load.load1 >= 0
        ? source.load.load1
        : null;
    const cpus = nonNegativeInt(source.load.cpus);
    const perCpu = load1 === null || cpus === null || cpus <= 0 ? null : Math.round((load1 / cpus) * 100) / 100;
    const status = levelForLoad(load1, cpus, thresholds.loadWarnMultiplier, thresholds.loadCriticalMultiplier);
    load = { load1, cpus, perCpu, status };
  }
  if (load === null || load.status === 'unknown') {
    load = load ?? { load1: null, cpus: null, perCpu: null, status: 'unknown' };
    warnings.push('load average を確認できません');
  } else if (load.status === 'critical') {
    criticals.push(
      `load average(1分) が CPU 数×${thresholds.loadCriticalMultiplier} を超過（${load.load1} / ${load.cpus} コア）`,
    );
  } else if (load.status === 'warn') {
    warnings.push(`load average(1分) が CPU 数×${thresholds.loadWarnMultiplier} を超過（${load.load1} / ${load.cpus} コア）`);
  }

  const status = worstLevel([disk.status, inode.status, memory.status, load.status]);
  return { disk, inode, memory, load, status, warnings, criticals };
}

/** /proc/meminfo の本文から MemTotal / MemAvailable（kB）を読む。どちらか無ければ null。 */
export function parseMeminfo(text) {
  if (typeof text !== 'string') return null;
  const read = (key) => {
    const matched = new RegExp(`^${key}:\\s+([0-9]+)\\s*kB\\s*$`, 'm').exec(text);
    return matched === null ? null : Number(matched[1]);
  };
  const totalKb = read('MemTotal');
  const availableKb = read('MemAvailable');
  if (totalKb === null || availableKb === null || totalKb <= 0) return null;
  return { totalKb, availableKb };
}

/** レポート（JSON）を組み立てる。値は検証済みのものだけを入れる。 */
export function buildReport({ nowIso, metrics, thresholds = DEFAULT_THRESHOLDS }) {
  const evaluated = evaluate(metrics, thresholds);
  return {
    version: REPORT_VERSION,
    tool: TOOL,
    generatedAt: nowIso,
    thresholds: { ...thresholds },
    disk: evaluated.disk,
    inode: evaluated.inode,
    memory: evaluated.memory,
    load: evaluated.load,
    status: evaluated.status,
    warnings: evaluated.warnings,
    criticals: evaluated.criticals,
    note: '読取り専用。閾値を超えたら exit 1（--warn-only は exit 0）。ホスト名・IP・URL・秘密は出さない',
  };
}

/** 引数を解析する。{ values } / { help: true } / { error } のいずれか。 */
export function parseArgs(argv) {
  const values = { json: false, warnOnly: false };
  for (const arg of argv) {
    if (arg === '--json') {
      values.json = true;
      continue;
    }
    if (arg === '--warn-only') {
      values.warnOnly = true;
      continue;
    }
    if (arg === '--help' || arg === '-h') return { help: true };
    return { error: '不明なオプションがあります（値は出しません）' };
  }
  return { values };
}

/** 終了コード: --warn-only は常に 0、それ以外は ok 以外で 1。 */
export function resolveExitCode(status, warnOnly) {
  if (warnOnly) return 0;
  return status === 'ok' ? 0 : 1;
}
