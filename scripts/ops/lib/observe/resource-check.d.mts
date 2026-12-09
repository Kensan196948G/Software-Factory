// scripts/ops/lib/observe/resource-check.mjs の型（tests/unit/resource-check.test.ts が使う）。
// 実装（.mjs）は判定の純粋関数。ここは形だけを宣言する。

export type ResourceStatus = 'ok' | 'warn' | 'critical' | 'unknown';

export interface Thresholds {
  diskWarnPercent: number;
  diskCriticalPercent: number;
  inodeWarnPercent: number;
  inodeCriticalPercent: number;
  memoryWarnAvailablePercent: number;
  memoryCriticalAvailablePercent: number;
  loadWarnMultiplier: number;
  loadCriticalMultiplier: number;
}

export interface DiskMetrics {
  totalBytes: number;
  usedBytes: number;
  availableBytes: number;
}

export interface InodeMetrics {
  total: number;
  used: number;
  available: number;
}

export interface MemoryMetrics {
  totalKb: number;
  availableKb: number;
}

export interface LoadMetrics {
  load1: number;
  cpus: number;
}

export interface Metrics {
  disk?: DiskMetrics | null;
  inode?: InodeMetrics | null;
  memory?: MemoryMetrics | null;
  load?: LoadMetrics | null;
}

export interface DiskCheck {
  mount: string;
  totalBytes: number | null;
  usedBytes: number | null;
  availableBytes: number | null;
  usedPercent: number | null;
  status: ResourceStatus;
}

export interface InodeCheck {
  total: number | null;
  used: number | null;
  available: number | null;
  usedPercent: number | null;
  status: ResourceStatus;
}

export interface MemoryCheck {
  totalKb: number | null;
  availableKb: number | null;
  availablePercent: number | null;
  status: ResourceStatus;
}

export interface LoadCheck {
  load1: number | null;
  cpus: number | null;
  perCpu: number | null;
  status: ResourceStatus;
}

export interface Evaluation {
  disk: DiskCheck;
  inode: InodeCheck;
  memory: MemoryCheck;
  load: LoadCheck;
  status: ResourceStatus;
  warnings: string[];
  criticals: string[];
}

export interface Report {
  version: number;
  tool: string;
  generatedAt: string;
  thresholds: Thresholds;
  disk: DiskCheck;
  inode: InodeCheck;
  memory: MemoryCheck;
  load: LoadCheck;
  status: ResourceStatus;
  warnings: string[];
  criticals: string[];
  note: string;
}

export interface ParsedArgs {
  values?: { json: boolean; warnOnly: boolean };
  help?: true;
  error?: string;
}

export function percent(used: number, total: number): number | null;
export function levelForPercent(value: number | null, warn: number, critical: number): ResourceStatus;
export function levelForMemory(availablePercent: number | null, warn: number, critical: number): ResourceStatus;
export function levelForLoad(load1: number, cpus: number, warnMultiplier: number, criticalMultiplier: number): ResourceStatus;
export function worstLevel(levels: ResourceStatus[]): ResourceStatus;
export function evaluate(metrics: Metrics, thresholds?: Thresholds): Evaluation;
export function parseMeminfo(text: string): { totalKb: number; availableKb: number } | null;
export function buildReport(args: { nowIso: string; metrics: Metrics; thresholds?: Thresholds }): Report;
export function parseArgs(argv: string[]): ParsedArgs;
export function resolveExitCode(status: ResourceStatus, warnOnly: boolean): number;
export const DEFAULT_THRESHOLDS: Thresholds;
export const TOOL: string;
export const REPORT_VERSION: number;
