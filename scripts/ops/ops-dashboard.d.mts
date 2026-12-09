/**
 * scripts/ops/ops-dashboard.mjs の型（テストが import する）。
 * 実装は .mjs のまま（単体で読める）にし、型だけをここに置く。
 */

export const TOOL: string;
export const SLO_REQUIRED_DAYS: number;
export const HEALTHZ_URLS: { staging: string; production: string };
export const MAJOR_UNITS: ReadonlyArray<{ unit: string; label: string }>;
export const USAGE: string;

export type ParseArgsResult =
  { help: true } | { error: string } | { options: { json: boolean; write: boolean; pruneDays: number } };

export function parseArgs(argv: string[]): ParseArgsResult;

export interface CommandResult {
  ok: boolean;
  stdout: string;
}

export type CommandRunner = (file: string, args: string[], timeoutMs?: number) => Promise<CommandResult>;

export interface HealthzResult {
  reachable: boolean;
  httpStatus: number;
  status: string | null;
  environment: string | null;
  commit: string | null;
  dbOk: boolean | null;
  authStatus: string | null;
  usersActive: number | null;
  error: string | null;
}

export type HealthzFetcher = (url: string, timeoutMs?: number) => Promise<HealthzResult>;

export interface EnvironmentDir {
  name: 'staging' | 'production';
  label: string;
  dir: string;
}

export function environmentDirs(homeDir?: string): EnvironmentDir[];

export interface HealthcheckState {
  exists: boolean;
  unreadable: string | null;
  ok: boolean | null;
  consecutiveFailures: number | null;
  healthCommit: string | null;
  checkedAt: string | null;
  ageMinutes: number | null;
}

export function readHealthcheck(dir: string, now: number): HealthcheckState;

export function parseJournalDiskUsage(text: string): number | null;

export function formatBytes(bytes: number): string;

export interface AppLogUsage {
  staging: AppLogEnvironment;
  production: AppLogEnvironment;
  totalBytes: number;
  totalHuman: string;
}

export interface AppLogEnvironment {
  bytes: number;
  human: string;
  files: number;
  error: string | null;
}

export function readAppLogUsage(dirs: EnvironmentDir[]): AppLogUsage;

export interface DashboardOptions {
  now?: number;
  runCommand?: CommandRunner;
  fetchHealthz?: HealthzFetcher;
  homeDir?: string;
}

export interface DashboardReport {
  version: number;
  tool: string;
  generatedAt: string;
  healthz: { staging: HealthzResult; production: HealthzResult };
  healthcheck: { staging: HealthcheckState; production: HealthcheckState };
  availability24h: {
    available: boolean;
    staging: {
      samples: number;
      successes: number;
      successRatePercent: number | null;
      maxConsecutiveFailures: number;
      invalidLines: number;
    } | null;
    production: {
      samples: number;
      successes: number;
      successRatePercent: number | null;
      maxConsecutiveFailures: number;
      invalidLines: number;
    } | null;
  };
  sloProgress: {
    available: boolean;
    requiredDays: number;
    staging: {
      daysWithSamples: number;
      requiredDays: number;
      remainingDays: number;
      spanDays: number | null;
      judgement: string;
      successRatePercent: number | null;
    } | null;
    production: {
      daysWithSamples: number;
      requiredDays: number;
      remainingDays: number;
      spanDays: number | null;
      judgement: string;
      successRatePercent: number | null;
    } | null;
  };
  backups: {
    available: boolean;
    staging: { exists: boolean; latestAt: string | null; ageMinutes: number | null; unreadable: string | null } | null;
    production: { exists: boolean; latestAt: string | null; ageMinutes: number | null; unreadable: string | null } | null;
  };
  timers: {
    available: boolean;
    count: number;
    items: Array<{ unit: string; activates: string | null; nextAt: string | null; lastAt: string | null }>;
    error: string | null;
  };
  failedUnits: { available: boolean; count: number; units: string[] };
  majorUnits: {
    available: boolean;
    items: Array<{ unit: string; label: string; result: string | null; execMainStatus: string | null; lastRun: string | null }>;
  };
  upcoming: {
    auditArchive: Array<{ unit: string; nextAt: string | null }>;
    restoreDrill: Array<{ unit: string; nextAt: string | null }>;
    securityAudit: { source: string; workflow: string; schedule: string | null; nextAt: string | null; note: string | null };
  };
  journald: {
    available: boolean;
    scope: 'system' | 'user' | null;
    bytes: number | null;
    human: string | null;
    error: string | null;
  };
  appLogs: AppLogUsage;
  warnings: string[];
}

export function defaultRunCommand(file: string, args: string[], timeoutMs?: number): Promise<CommandResult>;

export function defaultFetchHealthz(url: string, timeoutMs?: number): Promise<HealthzResult>;

export function buildDashboard(options?: DashboardOptions): Promise<DashboardReport>;

export interface DashboardDirectoryOptions {
  env?: Record<string, string | undefined>;
  homeDir?: string;
}

export function dashboardDirectory(options?: DashboardDirectoryOptions): string;

export function writeDashboardReport(report: DashboardReport, dir: string, now: number): string;

export interface PruneResult {
  scanned: number;
  deleted: number;
  errors: number;
}

export function pruneDashboardReports(
  dir: string,
  pruneDays: number,
  now: number,
  options?: { unlink?: (path: string) => void },
): PruneResult;

export interface MaintenanceOptions extends DashboardDirectoryOptions {
  now?: number;
  dir?: string;
  write?: boolean;
  pruneDays?: number;
  unlink?: (path: string) => void;
}

export interface MaintenanceResult {
  ok: boolean;
  dir: string;
  file: string | null;
  deleted: number;
  errors: string[];
}

export function maintainDashboard(report: DashboardReport, options?: MaintenanceOptions): MaintenanceResult;

export function buildUpcoming(
  timers: { items: Array<{ unit: string; nextAt: string | null }> },
  now: number,
): DashboardReport['upcoming'];

export function formatDashboard(report: DashboardReport): string;
