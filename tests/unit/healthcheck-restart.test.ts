import { execFile } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  MAX_RESTART_EVENTS,
  buildRestartRecord,
  evaluateRestart,
  isDisabledUnitValue,
  isValidUnitName,
  parseUnitShow,
  type RestartRecord,
  type RestartSnapshot,
} from '../../scripts/ops/lib/observe/restart-watch.mjs';

// scripts/ops/healthcheck.mjs の 9.（NRestarts / ExecMainStartTimestamp による再起動の検知。B2-1）。
// 判定部品（scripts/ops/lib/observe/restart-watch.mjs）の純粋関数と、偽の systemctl・偽の /healthz を
// 使ったスクリプト全体の 2 段で確かめる。実サービス・実 DB・実 systemd には触らない。

const SCRIPT = resolve('scripts/ops/healthcheck.mjs');
const COMMIT_A = 'a'.repeat(40);
const COMMIT_B = 'b'.repeat(40);
const UNIT = 'mirai-sf-prod-api.service';

function snapshot(overrides: Partial<RestartSnapshot> = {}): RestartSnapshot {
  return {
    unit: UNIT,
    available: true,
    nRestarts: 0,
    execMainStartTimestamp: 'Tue 2026-12-08 01:00:37 JST',
    execMainStartTimestampMonotonic: 626_437_698_118,
    mainPid: 2940403,
    activeState: 'active',
    loadState: 'loaded',
    commit: COMMIT_A,
    bootId: '7e33a784-829c-4931-aea2-c3ed11401f66',
    ...overrides,
  };
}

/** 対象 unit の情報が取れなかった回の観測値。 */
function unavailable(overrides: Partial<RestartSnapshot> = {}): RestartSnapshot {
  return {
    unit: UNIT,
    available: false,
    nRestarts: null,
    execMainStartTimestamp: null,
    execMainStartTimestampMonotonic: null,
    mainPid: null,
    activeState: null,
    ...overrides,
  };
}

/** 前回の記録を「1 回観測した後」の形で作る（判定に必要な項目だけ）。 */
function recordFrom(previousSnapshot: RestartSnapshot): RestartRecord {
  return buildRestartRecord({
    previous: null,
    current: previousSnapshot,
    evaluation: evaluateRestart(null, previousSnapshot),
    nowIso: '2026-12-08T00:00:00.000Z',
  });
}

function unitShowText(values: Record<string, string>): string {
  return `${Object.entries(values)
    .map(([key, value]) => `${key}=${value}`)
    .join('\n')}\n`;
}

describe('parseUnitShow（systemctl --user show の解析）', () => {
  it('NRestarts・開始時刻・monotonic・PID・状態を取り出す', () => {
    const parsed = parseUnitShow(
      unitShowText({
        Id: UNIT,
        LoadState: 'loaded',
        ActiveState: 'active',
        NRestarts: '2',
        ExecMainStartTimestamp: 'Tue 2026-12-08 01:00:37 JST',
        ExecMainStartTimestampMonotonic: '626437698118',
        MainPID: '2940403',
      }),
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.snapshot).toMatchObject({
      unit: UNIT,
      nRestarts: 2,
      execMainStartTimestamp: 'Tue 2026-12-08 01:00:37 JST',
      execMainStartTimestampMonotonic: 626_437_698_118,
      mainPid: 2_940_403,
      activeState: 'active',
      loadState: 'loaded',
    });
  });

  it('存在しない unit（LoadState=not-found）は ok=false（名前の打ち間違いを正常として記録しない）', () => {
    const parsed = parseUnitShow(
      unitShowText({
        Id: 'nou-such-unit.service',
        LoadState: 'not-found',
        ActiveState: 'inactive',
        NRestarts: '0',
        ExecMainStartTimestampMonotonic: '0',
      }),
    );
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.reason).toContain('not-found');
  });

  it('Id が unit 名として不正なら ok=false（値をそのまま返さない）', () => {
    expect(parseUnitShow(unitShowText({ Id: '-rm -rf /', NRestarts: '0' })).ok).toBe(false);
    expect(parseUnitShow('').ok).toBe(false);
  });

  it('未起動（monotonic=0）は null にし、NRestarts だけで判定できる形にする', () => {
    const parsed = parseUnitShow(
      unitShowText({
        Id: UNIT,
        LoadState: 'loaded',
        ActiveState: 'inactive',
        NRestarts: '0',
        ExecMainStartTimestampMonotonic: '0',
        MainPID: '0',
      }),
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.snapshot.execMainStartTimestampMonotonic).toBeNull();
    expect(parsed.snapshot.mainPid).toBeNull();
    expect(parsed.snapshot.nRestarts).toBe(0);
  });

  it('数値でない NRestarts・制御文字を含む開始時刻は捨てる（状態ファイルへ素通ししない）', () => {
    const parsed = parseUnitShow(
      unitShowText({
        Id: UNIT,
        NRestarts: '-1',
        ExecMainStartTimestamp: 'Tue 2026-12-08\x0001:00:37 JST',
        ExecMainStartTimestampMonotonic: '626437698118',
      }),
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.snapshot.nRestarts).toBeNull();
    expect(parsed.snapshot.execMainStartTimestamp).toBeNull();
  });

  it('NRestarts と monotonic の両方が取れなければ ok=false（判定不能を緑にしない）', () => {
    const parsed = parseUnitShow(unitShowText({ Id: UNIT, LoadState: 'loaded', NRestarts: 'x' }));
    expect(parsed.ok).toBe(false);
  });
});

describe('evaluateRestart（同一 commit のときだけ再起動とみなす）', () => {
  it('前回の記録が無ければベースラインの記録だけ（NG にしない）', () => {
    const result = evaluateRestart(null, snapshot());
    expect(result.outcome).toBe('first-baseline');
    expect(result.failures).toEqual([]);
    expect(result.notes.length).toBe(1);
  });

  it('unit が変わったらベースラインの取り直し（NG にしない）', () => {
    const previous = recordFrom(snapshot());
    const result = evaluateRestart(previous, snapshot({ unit: 'mirai-sf-api.service' }));
    expect(result.outcome).toBe('first-baseline');
    expect(result.failures).toEqual([]);
  });

  it('同一 commit で NRestarts が増えたら NG（再起動を検知）', () => {
    const previous = recordFrom(snapshot());
    const result = evaluateRestart(previous, snapshot({ nRestarts: 1 }));
    expect(result.outcome).toBe('restarted');
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain('再起動を検知');
    expect(result.failures[0]).toContain('NRestarts が 0 → 1');
    expect(result.detection?.nRestartsBefore).toBe(0);
    expect(result.detection?.nRestartsAfter).toBe(1);
  });

  it('同一 commit で NRestarts は同じでも開始時刻（monotonic）が変われば NG（手動 restart）', () => {
    const previous = recordFrom(snapshot());
    const result = evaluateRestart(
      previous,
      snapshot({ execMainStartTimestamp: 'Tue 2026-12-08 03:00:00 JST', execMainStartTimestampMonotonic: 630_000_000_000 }),
    );
    expect(result.outcome).toBe('restarted');
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain('ExecMainStartTimestamp');
  });

  it('NRestarts も開始時刻も同じなら OK（NG を出さない）', () => {
    const previous = recordFrom(snapshot());
    const result = evaluateRestart(previous, snapshot({ mainPid: 3_000_000 }));
    expect(result.outcome).toBe('ok');
    expect(result.failures).toEqual([]);
  });

  it('commit が変わった回（配備）はベースラインの更新だけ（NG にしない）', () => {
    const previous = recordFrom(snapshot());
    const result = evaluateRestart(previous, snapshot({ commit: COMMIT_B, nRestarts: 3 }));
    expect(result.outcome).toBe('changed-commit');
    expect(result.failures).toEqual([]);
    expect(result.notes.join('')).toContain('配備');
  });

  it('healthz の commit が取れない回は判定しない（警告のみ）', () => {
    const previous = recordFrom(snapshot());
    const result = evaluateRestart(previous, snapshot({ commit: null, nRestarts: 5 }));
    expect(result.outcome).toBe('unknown-commit');
    expect(result.failures).toEqual([]);
    expect(result.warnings).toHaveLength(1);
  });

  it('対象 unit の情報が取れない回は判定しない（警告のみ。監視の欠測で落とさない）', () => {
    const previous = recordFrom(snapshot());
    const result = evaluateRestart(previous, unavailable());
    expect(result.outcome).toBe('unavailable');
    expect(result.failures).toEqual([]);
    expect(result.warnings).toHaveLength(1);
  });

  it('NRestarts が減った回（カウンタ初期化）はベースラインの取り直し（NG にしない）', () => {
    const previous = recordFrom(snapshot({ nRestarts: 3 }));
    const result = evaluateRestart(previous, snapshot({ nRestarts: 0 }));
    expect(result.outcome).toBe('counter-reset');
    expect(result.failures).toEqual([]);
    expect(result.warnings.join('')).toContain('減りました');
  });

  it('開始時刻が取れないときは手動 restart を検知できないことを警告する（NG にしない）', () => {
    const previous = recordFrom(snapshot({ execMainStartTimestampMonotonic: null, execMainStartTimestamp: null }));
    const result = evaluateRestart(previous, snapshot({ execMainStartTimestampMonotonic: null, execMainStartTimestamp: null }));
    expect(result.outcome).toBe('ok');
    expect(result.failures).toEqual([]);
    expect(result.warnings.join('')).toContain('手動 restart');
  });

  it('ホストが再起動していれば検知の説明に含める（判定は同じく NG）', () => {
    const previous = recordFrom(snapshot());
    const result = evaluateRestart(previous, snapshot({ nRestarts: 1, bootId: '11111111-2222-3333-4444-555555555555' }));
    expect(result.outcome).toBe('restarted');
    expect(result.detection?.rebooted).toBe(true);
    expect(result.failures[0]).toContain('ホスト再起動');
  });

  it('--reset-restart-baseline（reset=true）は判定せずベースラインを取り直す', () => {
    const previous = recordFrom(snapshot());
    const result = evaluateRestart(previous, snapshot({ nRestarts: 4 }), { reset: true });
    expect(result.outcome).toBe('reset');
    expect(result.failures).toEqual([]);
  });
});

describe('buildRestartRecord（状態ファイルへ書く記録）', () => {
  it('検知した回は証跡を残し、ベースラインを今の値へ進める（5 分ごとに永久 NG を出さない）', () => {
    const previous = recordFrom(snapshot());
    const current = snapshot({ nRestarts: 2, execMainStartTimestampMonotonic: 630_000_000_000 });
    const evaluation = evaluateRestart(previous, current);
    const record = buildRestartRecord({ previous, current, evaluation, nowIso: '2026-12-08T01:00:00.000Z' });
    expect(record.detections).toBe(1);
    expect(record.nRestarts).toBe(2);
    expect(record.execMainStartTimestampMonotonic).toBe(630_000_000_000);
    expect(record.lastOutcome).toBe('restarted');
    expect(record.lastDetectedAt).toBe('2026-12-08T01:00:00.000Z');
    expect(record.events).toHaveLength(1);
    expect(record.events[0]?.commit).toBe(COMMIT_A);
    // 同じ観測が続く次の回は NG にならない
    expect(evaluateRestart(record, current).outcome).toBe('ok');
  });

  it('情報が取れない回は前回のベースラインを据え置く（比較の連続性を失わない）', () => {
    const previous = recordFrom(snapshot());
    const current = unavailable({ commit: COMMIT_A });
    const evaluation = evaluateRestart(previous, current);
    const record = buildRestartRecord({ previous, current, evaluation, nowIso: '2026-12-08T01:00:00.000Z' });
    expect(record.nRestarts).toBe(0);
    expect(record.execMainStartTimestampMonotonic).toBe(626_437_698_118);
    expect(record.baselineRecordedAt).toBe(previous.baselineRecordedAt);
    expect(record.lastCheckedAt).toBe('2026-12-08T01:00:00.000Z');
  });

  it('イベントは直近 MAX_RESTART_EVENTS 件だけ残す（状態ファイルを育てない）', () => {
    let record = recordFrom(snapshot());
    let restarts = 0;
    for (let index = 0; index < MAX_RESTART_EVENTS + 3; index += 1) {
      restarts += 1;
      const current = snapshot({ nRestarts: restarts, execMainStartTimestampMonotonic: 626_437_698_118 + restarts });
      const evaluation = evaluateRestart(record, current);
      record = buildRestartRecord({ previous: record, current, evaluation, nowIso: `2026-12-08T0${index}:00:00.000Z` });
    }
    expect(record.detections).toBe(MAX_RESTART_EVENTS + 3);
    expect(record.events).toHaveLength(MAX_RESTART_EVENTS);
  });
});

describe('unit 名の検証（systemctl へ渡す値）', () => {
  it('妥当な unit 名だけを受け付ける', () => {
    expect(isValidUnitName('mirai-sf-api.service')).toBe(true);
    expect(isValidUnitName('mirai-sf-onfailure@test.service')).toBe(true);
    expect(isValidUnitName('-rm')).toBe(false);
    expect(isValidUnitName('')).toBe(false);
    expect(isValidUnitName('a b.service')).toBe(false);
    expect(isValidUnitName('a'.repeat(100))).toBe(false);
    expect(isValidUnitName(1)).toBe(false);
  });

  it('none / off / disabled で監視を止められる（大文字小文字は無視）', () => {
    expect(isDisabledUnitValue('none')).toBe(true);
    expect(isDisabledUnitValue(' OFF ')).toBe(true);
    expect(isDisabledUnitValue('mirai-sf-api.service')).toBe(false);
  });
});

// ───────── スクリプト全体（偽の systemctl と偽の /healthz） ─────────

type RunResult = { code: number; out: string };

let root = '';
let binDir = '';
let server: Server;
let healthUrl = '';
let healthCommit = COMMIT_A;
let fake: Record<string, string> = {};

function writeFakeSystemctl() {
  // systemctl --user show -p ... -- <unit> に対して、環境変数で与えた値を Key=Value で返す。
  const script = `#!/bin/sh
# 偽 systemctl（テスト専用）。実 systemd には触らない。
unit=""
for arg in "$@"; do unit="$arg"; done
if [ "\${FAKE_SYSTEMCTL_EXIT:-0}" != "0" ]; then exit "\${FAKE_SYSTEMCTL_EXIT}"; fi
echo "Id=\${unit}"
echo "LoadState=\${FAKE_LOADSTATE:-loaded}"
echo "ActiveState=\${FAKE_ACTIVESTATE:-active}"
echo "NRestarts=\${FAKE_NRESTARTS:-0}"
echo "ExecMainStartTimestamp=\${FAKE_TIMESTAMP:-Tue 2026-12-08 01:00:37 JST}"
echo "ExecMainStartTimestampMonotonic=\${FAKE_MONO:-626437698118}"
echo "MainPID=\${FAKE_MAINPID:-2940403}"
`;
  writeFileSync(join(binDir, 'systemctl'), script);
  chmodSync(join(binDir, 'systemctl'), 0o755);
}

function run(extraEnv: Record<string, string | undefined> = {}, args: string[] = []): Promise<RunResult> {
  const env: NodeJS.ProcessEnv = {
    PATH: `${binDir}:${process.env.PATH}`,
    HOME: root,
    MIRAI_SF_HEALTH_URL: healthUrl,
    MIRAI_SF_HEALTH_ENV: 'production',
    MIRAI_SF_HOME: join(root, 'home'),
    MIRAI_SF_HEALTH_STATE_FILE: join(root, 'state', 'healthcheck.json'),
    MIRAI_SF_HEALTH_SERVICE_UNIT: UNIT,
    MIRAI_SF_REPO: root,
    ...fake,
  };
  for (const [key, value] of Object.entries(extraEnv)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return new Promise((resolvePromise) => {
    // execFile（非同期）でないと、同じプロセス内の偽 /healthz が応答できない
    execFile(process.execPath, [SCRIPT, ...args], { env, cwd: root, timeout: 30_000 }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
      resolvePromise({ code, out: `${stdout}\n${stderr}` });
    });
  });
}

function readState(): Record<string, any> {
  return JSON.parse(readFileSync(join(root, 'state', 'healthcheck.json'), 'utf8')) as Record<string, any>;
}

function healthyBody() {
  return {
    status: 'ok',
    environment: 'production',
    commit: healthCommit,
    db: { ok: true },
    auth: {
      mode: 'access',
      jwtConfigured: true,
      headerTrustEnabled: false,
      allowlistConfigured: true,
      usersActive: 3,
      status: 'ready',
    },
  };
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'healthcheck-restart-'));
  binDir = join(root, 'bin');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(join(root, 'home', 'current'), { recursive: true });
  mkdirSync(join(root, 'state'), { recursive: true });
  writeFakeSystemctl();

  server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(healthyBody()));
  });
  await new Promise<void>((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
  healthUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/healthz`;
});

afterAll(async () => {
  await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  healthCommit = COMMIT_A;
  fake = {};
  writeFileSync(join(root, 'home', 'current', 'release.env'), `COMMIT_SHA=${COMMIT_A}\n`);
  rmSync(join(root, 'state'), { recursive: true, force: true });
  mkdirSync(join(root, 'state'), { recursive: true });
});

describe('healthcheck.mjs の再起動監視（B2-1）', () => {
  it('NRestarts・開始時刻・PID を healthcheck.json の restart に記録する（初回は NG にしない）', async () => {
    const result = await run();
    expect(result.code).toBe(0);
    const state = readState();
    expect(state.ok).toBe(true);
    expect(state.restart).toMatchObject({
      unit: UNIT,
      available: true,
      nRestarts: 0,
      execMainStartTimestampMonotonic: 626_437_698_118,
      mainPid: 2_940_403,
      commit: COMMIT_A,
      lastOutcome: 'first-baseline',
      detections: 0,
    });
    expect(result.out).toContain(`再起動監視: unit=${UNIT} NRestarts=0`);
  });

  it('同じ状態が続く回は exit 0（変化なし）', async () => {
    expect((await run()).code).toBe(0);
    const result = await run();
    expect(result.code).toBe(0);
    expect(readState().restart.lastOutcome).toBe('ok');
  });

  it('同一 commit で NRestarts が増えたら exit 1（再起動を検知）し、証跡を残す', async () => {
    expect((await run()).code).toBe(0);
    const result = await run({ FAKE_NRESTARTS: '1' });
    expect(result.code).toBe(1);
    expect(result.out).toContain('再起動を検知');
    const state = readState();
    expect(state.ok).toBe(false);
    expect(state.consecutiveFailures).toBe(1);
    expect(state.restart).toMatchObject({ lastOutcome: 'restarted', detections: 1, nRestarts: 1 });
    expect(state.restart.events).toHaveLength(1);
    expect(state.restart.events[0]).toMatchObject({ nRestartsBefore: 0, nRestartsAfter: 1, commit: COMMIT_A });
  });

  it('検知の次の回は exit 0（1 回の再起動で永久 NG にしない）', async () => {
    expect((await run()).code).toBe(0);
    expect((await run({ FAKE_NRESTARTS: '1' })).code).toBe(1);
    const result = await run({ FAKE_NRESTARTS: '1' });
    expect(result.code).toBe(0);
    expect(readState().restart.detections).toBe(1);
  });

  it('同一 commit で開始時刻だけが変わったら exit 1（手動 restart）', async () => {
    expect((await run()).code).toBe(0);
    const result = await run({ FAKE_MONO: '630000000000', FAKE_TIMESTAMP: 'Tue 2026-12-08 03:00:00 JST' });
    expect(result.code).toBe(1);
    expect(result.out).toContain('ExecMainStartTimestamp');
  });

  it('commit が変わった回（配備）はベースラインの更新だけで exit 0', async () => {
    expect((await run()).code).toBe(0);
    healthCommit = COMMIT_B;
    writeFileSync(join(root, 'home', 'current', 'release.env'), `COMMIT_SHA=${COMMIT_B}\n`);
    const result = await run({ FAKE_NRESTARTS: '5', FAKE_MONO: '630000000000' });
    expect(result.code).toBe(0);
    expect(readState().restart).toMatchObject({ lastOutcome: 'changed-commit', nRestarts: 5, commit: COMMIT_B });
  });

  it('--reset-restart-baseline でベースラインを取り直す（判定しない）', async () => {
    expect((await run()).code).toBe(0);
    const result = await run({ FAKE_NRESTARTS: '2' }, ['--reset-restart-baseline']);
    expect(result.code).toBe(0);
    expect(readState().restart).toMatchObject({ lastOutcome: 'reset', nRestarts: 2, detections: 0 });
    // 取り直した後は同じ値で NG にならない
    expect((await run({ FAKE_NRESTARTS: '2' })).code).toBe(0);
  });

  it('対象 unit が無い（LoadState=not-found）回は exit 0＋警告（監視の欠測で落とさない）', async () => {
    const first = await run();
    expect(first.code).toBe(0);
    const result = await run({ FAKE_LOADSTATE: 'not-found' });
    expect(result.code).toBe(0);
    const state = readState();
    expect(state.ok).toBe(true);
    expect(state.restart.available).toBe(false);
    expect(state.restart.nRestarts).toBe(0);
    expect((state.warnings as string[]).join('')).toContain('再起動情報を取得できません');
    expect(state.restart.lastCheckedAt).toBeTruthy();
  });

  it('systemctl が失敗しても exit 0（既存の確認だけは続ける）', async () => {
    const result = await run({ FAKE_SYSTEMCTL_EXIT: '1' });
    expect(result.code).toBe(0);
    expect(readState().restart.available).toBe(false);
  });

  it('MIRAI_SF_HEALTH_SERVICE_UNIT=none で監視を止める（restart キーを書かない）', async () => {
    const result = await run({ MIRAI_SF_HEALTH_SERVICE_UNIT: 'none' });
    expect(result.code).toBe(0);
    expect(existsSync(join(root, 'state', 'healthcheck.json'))).toBe(true);
    expect(readState().restart).toBeUndefined();
  });

  it('unit 名として不正な設定は exit 1（値はログへ出さない）', async () => {
    const result = await run({ MIRAI_SF_HEALTH_SERVICE_UNIT: '-rm -rf /' });
    expect(result.code).toBe(1);
    expect(result.out).toContain('MIRAI_SF_HEALTH_SERVICE_UNIT が unit 名として不正です');
    expect(result.out).not.toContain('-rm -rf /');
  });

  it('未設定なら environment から既定の unit を選ぶ（production → mirai-sf-prod-api.service）', async () => {
    const result = await run({ MIRAI_SF_HEALTH_SERVICE_UNIT: undefined });
    expect(result.code).toBe(0);
    expect(readState().restart.unit).toBe('mirai-sf-prod-api.service');
  });

  it('出力に unit の設定値や接続文字列を出さない（読むのは状態だけ）', async () => {
    const result = await run({ FAKE_NRESTARTS: '1' });
    expect(result.out).not.toContain('DATABASE_URL');
    expect(result.out).not.toContain('postgresql://');
  });
});
