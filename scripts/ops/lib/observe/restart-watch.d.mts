// scripts/ops/lib/observe/restart-watch.mjs の型（tests/unit/healthcheck-restart.test.ts が使う）。
// 実装（.mjs）は I/O を持たない判定部品。ここは形だけを宣言する。

export interface RestartSnapshot {
  unit: string;
  available: boolean;
  loadState?: string | null;
  nRestarts: number | null;
  execMainStartTimestamp: string | null;
  execMainStartTimestampMonotonic: number | null;
  mainPid: number | null;
  activeState: string | null;
  commit?: string | null;
  bootId?: string | null;
}

export type RestartOutcome =
  'reset' | 'unavailable' | 'first-baseline' | 'changed-commit' | 'unknown-commit' | 'counter-reset' | 'restarted' | 'ok';

export interface RestartEvaluation {
  outcome: RestartOutcome;
  failures: string[];
  warnings: string[];
  notes: string[];
  detection: RestartDetection | null;
}

export interface RestartDetection {
  at?: string;
  reason: string;
  detail: string;
  commit: string;
  rebooted: boolean;
  nRestartsBefore: number | null;
  nRestartsAfter: number | null;
  execMainStartTimestampBefore: string | null;
  execMainStartTimestampAfter: string | null;
  execMainStartTimestampMonotonicBefore: number | null;
  execMainStartTimestampMonotonicAfter: number | null;
}

export interface RestartRecord {
  unit: string | null;
  available: boolean;
  nRestarts: number | null;
  execMainStartTimestamp: string | null;
  execMainStartTimestampMonotonic: number | null;
  mainPid: number | null;
  activeState: string | null;
  loadState: string | null;
  bootId: string | null;
  commit: string | null;
  baselineRecordedAt: string | null;
  lastCheckedAt: string;
  lastOutcome: RestartOutcome;
  detections: number;
  lastDetectedAt: string | null;
  lastDetection: RestartDetection | null;
  events: RestartDetection[];
}

export const DEFAULT_RESTART_UNITS: Readonly<Record<string, string>>;
export const DISABLED_UNIT_VALUES: readonly string[];
export const UNIT_NAME_MAX_LENGTH: number;
export const MAX_RESTART_EVENTS: number;

export function isValidUnitName(value: unknown): boolean;
export function isDisabledUnitValue(value: unknown): boolean;
export function shortCommit(value: unknown): string;
export function parseUnitShow(
  text: string,
): { ok: true; snapshot: RestartSnapshot } | { ok: false; reason: string; unit: string | null };
export function evaluateRestart(
  previous: RestartRecord | null | undefined,
  current: RestartSnapshot | null | undefined,
  options?: { reset?: boolean },
): RestartEvaluation;
export function buildRestartRecord(input: {
  previous: RestartRecord | null | undefined;
  current: RestartSnapshot | null | undefined;
  evaluation: RestartEvaluation;
  nowIso: string;
}): RestartRecord;
export function describeRestartRecord(record: RestartRecord): string;
