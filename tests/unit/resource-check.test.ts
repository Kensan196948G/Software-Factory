import { hostname } from 'node:os';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_THRESHOLDS,
  REPORT_VERSION,
  TOOL,
  buildReport,
  evaluate,
  levelForLoad,
  levelForMemory,
  levelForPercent,
  parseArgs,
  parseMeminfo,
  percent,
  resolveExitCode,
  worstLevel,
  type Metrics,
} from '../../scripts/ops/lib/observe/resource-check.mjs';

// scripts/ops/resource-check.mjs の判定部品（scripts/ops/lib/observe/resource-check.mjs）のテスト。
// 取得は注入する（metrics を直接渡す）。実機のディスク・メモリ・load は読まない。

const GOOD: Metrics = {
  disk: { totalBytes: 1_000_000_000, usedBytes: 400_000_000, availableBytes: 600_000_000 },
  inode: { total: 1_000_000, used: 100_000, available: 900_000 },
  memory: { totalKb: 8_000_000, availableKb: 4_000_000 },
  load: { load1: 1.5, cpus: 8 },
};

function withDisk(usedPercent: number): Metrics {
  const total = 1_000_000_000;
  return { ...GOOD, disk: { totalBytes: total, usedBytes: Math.round((total * usedPercent) / 100), availableBytes: 0 } };
}

describe('resource-check: 割合と段階の境界', () => {
  it('percent は小数 2 桁で返し、計算できない値は null', () => {
    expect(percent(0, 100)).toBe(0);
    expect(percent(1, 3)).toBe(33.33);
    expect(percent(1, 0)).toBeNull();
    expect(percent(-1, 100)).toBeNull();
    expect(percent(Number.NaN, 100)).toBeNull();
  });

  it('ディスク/inode の段階は「以上」で上がる（80% 警告・90% 重大）', () => {
    expect(levelForPercent(79.99, 80, 90)).toBe('ok');
    expect(levelForPercent(80, 80, 90)).toBe('warn');
    expect(levelForPercent(89.99, 80, 90)).toBe('warn');
    expect(levelForPercent(90, 80, 90)).toBe('critical');
    expect(levelForPercent(100, 80, 90)).toBe('critical');
    expect(levelForPercent(null, 80, 90)).toBe('unknown');
  });

  it('メモリの空きは「未満」で上がる（10% 未満警告・5% 未満重大）', () => {
    expect(levelForMemory(10.01, 10, 5)).toBe('ok');
    expect(levelForMemory(10, 10, 5)).toBe('ok');
    expect(levelForMemory(9.99, 10, 5)).toBe('warn');
    expect(levelForMemory(5, 10, 5)).toBe('warn');
    expect(levelForMemory(4.99, 10, 5)).toBe('critical');
    expect(levelForMemory(null, 10, 5)).toBe('unknown');
  });

  it('load は「超過」で上がる（CPU 数×2 警告・×4 重大。ちょうどは警告にしない）', () => {
    expect(levelForLoad(16, 8, 2, 4)).toBe('ok');
    expect(levelForLoad(16.01, 8, 2, 4)).toBe('warn');
    expect(levelForLoad(32, 8, 2, 4)).toBe('warn');
    expect(levelForLoad(32.01, 8, 2, 4)).toBe('critical');
    expect(levelForLoad(1, 0, 2, 4)).toBe('unknown');
  });

  it('段階の合成は critical > warn/unknown > ok（unknown は fail-closed で warn 相当）', () => {
    expect(worstLevel(['ok', 'ok'])).toBe('ok');
    expect(worstLevel(['ok', 'warn'])).toBe('warn');
    expect(worstLevel(['warn', 'critical'])).toBe('critical');
    expect(worstLevel(['ok', 'unknown'])).toBe('warn');
    expect(worstLevel([])).toBe('ok');
  });
});

describe('resource-check: 判定（正常・警告・重大・取得不能）', () => {
  it('閾値内なら ok', () => {
    const result = evaluate(GOOD);
    expect(result.status).toBe('ok');
    expect(result.disk.status).toBe('ok');
    expect(result.inode.status).toBe('ok');
    expect(result.memory.status).toBe('ok');
    expect(result.load.status).toBe('ok');
    expect(result.warnings).toEqual([]);
    expect(result.criticals).toEqual([]);
    expect(result.disk.usedPercent).toBe(40);
    expect(result.memory.availablePercent).toBe(50);
    expect(result.load.perCpu).toBe(0.19);
  });

  it('ディスク 80% で警告、90% で重大', () => {
    const warn = evaluate(withDisk(80));
    expect(warn.status).toBe('warn');
    expect(warn.disk.status).toBe('warn');
    expect(warn.warnings.join('\n')).toContain('ディスク使用率が 80% 以上');
    expect(warn.criticals).toEqual([]);

    const critical = evaluate(withDisk(90));
    expect(critical.status).toBe('critical');
    expect(critical.disk.status).toBe('critical');
    expect(critical.criticals.join('\n')).toContain('ディスク使用率が 90% 以上');
  });

  it('inode 80% で警告、90% で重大', () => {
    const warn = evaluate({ ...GOOD, inode: { total: 1000, used: 800, available: 200 } });
    expect(warn.status).toBe('warn');
    expect(warn.inode.status).toBe('warn');
    const critical = evaluate({ ...GOOD, inode: { total: 1000, used: 900, available: 100 } });
    expect(critical.status).toBe('critical');
    expect(critical.inode.status).toBe('critical');
  });

  it('メモリ空き 10% で警告、5% 未満で重大（5% ちょうどは警告）', () => {
    const warn = evaluate({ ...GOOD, memory: { totalKb: 10_000, availableKb: 1_000 } });
    expect(warn.memory.availablePercent).toBe(10);
    expect(warn.memory.status).toBe('ok');
    const warnBelow = evaluate({ ...GOOD, memory: { totalKb: 10_000, availableKb: 999 } });
    expect(warnBelow.memory.status).toBe('warn');
    const atFive = evaluate({ ...GOOD, memory: { totalKb: 10_000, availableKb: 500 } });
    expect(atFive.memory.status).toBe('warn');
    const critical = evaluate({ ...GOOD, memory: { totalKb: 10_000, availableKb: 499 } });
    expect(critical.memory.status).toBe('critical');
    expect(critical.criticals.join('\n')).toContain('メモリの空きが 5% 未満');
  });

  it('load は CPU 数×2 超過で警告、×4 超過で重大', () => {
    const warn = evaluate({ ...GOOD, load: { load1: 16.5, cpus: 8 } });
    expect(warn.load.status).toBe('warn');
    const critical = evaluate({ ...GOOD, load: { load1: 33, cpus: 8 } });
    expect(critical.load.status).toBe('critical');
    expect(critical.criticals.join('\n')).toContain('CPU 数×4 を超過');
  });

  it('取得できない項目は unknown（fail-closed で warn 相当）として警告に残す', () => {
    const result = evaluate({ ...GOOD, inode: null, memory: null });
    expect(result.inode.status).toBe('unknown');
    expect(result.memory.status).toBe('unknown');
    expect(result.status).toBe('warn');
    expect(result.warnings.join('\n')).toContain('inode 使用率を確認できません');
    expect(result.warnings.join('\n')).toContain('メモリの空き（MemAvailable）を確認できません');
  });

  it('critical が 1 つあれば他が ok でも全体は critical', () => {
    const result = evaluate({ ...GOOD, disk: { totalBytes: 100, usedBytes: 90, availableBytes: 10 } });
    expect(result.status).toBe('critical');
    expect(result.criticals.length).toBe(1);
  });
});

describe('resource-check: レポートの形（JSON キー）と引数', () => {
  it('レポートのキーは固定で、値を検証済みの形にする', () => {
    const report = buildReport({ nowIso: '2026-12-09T00:00:00.000Z', metrics: GOOD });
    expect(Object.keys(report)).toEqual([
      'version',
      'tool',
      'generatedAt',
      'thresholds',
      'disk',
      'inode',
      'memory',
      'load',
      'status',
      'warnings',
      'criticals',
      'note',
    ]);
    expect(report.version).toBe(REPORT_VERSION);
    expect(report.tool).toBe(TOOL);
    expect(report.generatedAt).toBe('2026-12-09T00:00:00.000Z');
    expect(report.thresholds).toEqual(DEFAULT_THRESHOLDS);
    expect(Object.keys(report.disk)).toEqual(['mount', 'totalBytes', 'usedBytes', 'availableBytes', 'usedPercent', 'status']);
    expect(Object.keys(report.inode)).toEqual(['total', 'used', 'available', 'usedPercent', 'status']);
    expect(Object.keys(report.memory)).toEqual(['totalKb', 'availableKb', 'availablePercent', 'status']);
    expect(Object.keys(report.load)).toEqual(['load1', 'cpus', 'perCpu', 'status']);
    expect(JSON.parse(JSON.stringify(report))).toMatchObject({ status: 'ok', tool: 'resource-check', version: REPORT_VERSION });
  });

  it('JSON にホスト名を出さない', () => {
    const report = buildReport({ nowIso: '2026-12-09T00:00:00.000Z', metrics: GOOD });
    const name = hostname();
    expect(name.length).toBeGreaterThan(0);
    expect(JSON.stringify(report)).not.toContain(name);
  });

  it('引数: --json / --warn-only / --help、不明は値を出さないエラー', () => {
    expect(parseArgs([])).toEqual({ values: { json: false, warnOnly: false } });
    expect(parseArgs(['--json'])).toEqual({ values: { json: true, warnOnly: false } });
    expect(parseArgs(['--warn-only', '--json'])).toEqual({ values: { json: true, warnOnly: true } });
    expect(parseArgs(['--help'])).toEqual({ help: true });
    expect(parseArgs(['-h'])).toEqual({ help: true });
    const bad = parseArgs(['--unknown-option=secret-value']);
    expect(bad.error).toBeDefined();
    expect(bad.error ?? '').not.toContain('secret-value');
    expect(bad.error ?? '').not.toContain('unknown-option');
  });

  it('終了コード: 閾値内 0、警告/重大/unknown 1、--warn-only は常に 0', () => {
    expect(resolveExitCode('ok', false)).toBe(0);
    expect(resolveExitCode('warn', false)).toBe(1);
    expect(resolveExitCode('critical', false)).toBe(1);
    expect(resolveExitCode('unknown', false)).toBe(1);
    expect(resolveExitCode('ok', true)).toBe(0);
    expect(resolveExitCode('critical', true)).toBe(0);
  });

  it('/proc/meminfo の解析（MemTotal と MemAvailable）', () => {
    const text = ['MemTotal:        8000000 kB', 'MemFree:         1000000 kB', 'MemAvailable:    4000000 kB', ''].join('\n');
    expect(parseMeminfo(text)).toEqual({ totalKb: 8_000_000, availableKb: 4_000_000 });
    expect(parseMeminfo('MemTotal: 8000000 kB\n')).toBeNull();
    expect(parseMeminfo('not meminfo')).toBeNull();
    expect(parseMeminfo('')).toBeNull();
  });
});
