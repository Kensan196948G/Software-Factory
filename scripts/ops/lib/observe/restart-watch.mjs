/**
 * healthcheck の「サブ 5 分の再起動」検知（B2-1）で使う判定部品。
 *
 * 目的: 外形監視は 5 分間隔なので、その間にプロセスが落ちて `Restart=always` で戻った場合、
 * `/healthz` は次の観測時点で正常に見える。`NRestarts` と `ExecMainStartTimestamp` を前回の記録と
 * 突き合わせれば、その「観測のあいだに起きた再起動」を記録に残せる。
 *
 * このモジュールは **I/O を持たない**: `systemctl --user show` の出力の解析・判定・次回記録の組み立て
 * だけを行う。systemctl の実行と状態ファイルの読み書きは呼び出し元（scripts/ops/healthcheck.mjs）が行う。
 * 秘密・接続文字列は扱わない（読むのは unit 名・再起動回数・開始時刻・PID・状態だけ）。
 *
 * 判定（同一 commit のときだけ再起動とみなす）:
 *   - NRestarts が増えた            → 再起動を検知（NG）
 *   - ExecMainStartTimestamp が変化 → 再起動を検知（NG。手動 restart は NRestarts を増やさないため）
 *   - commit が変わった            → 配備とみなし、ベースラインの更新だけ（NG にしない）
 *   - 前回の記録が無い・unit が変わった → ベースラインの記録だけ
 *   - 判定に必要な値が取れない      → 警告のみ（NG にしない。監視の欠測で緑を赤にしない）
 */

/** `MIRAI_SF_HEALTH_SERVICE_UNIT` 未設定時に使う既定の対象 unit（環境別）。 */
export const DEFAULT_RESTART_UNITS = Object.freeze({
  staging: 'mirai-sf-api.service',
  production: 'mirai-sf-prod-api.service',
});

/** 監視を明示的に止める値（`MIRAI_SF_HEALTH_SERVICE_UNIT=none`）。 */
export const DISABLED_UNIT_VALUES = Object.freeze(['none', 'off', 'disabled']);

/** unit 名の上限（systemd の unit 名として妥当な範囲に切る）。 */
export const UNIT_NAME_MAX_LENGTH = 80;

/** 履歴として残す検知イベントの件数（状態ファイルを無限に育てない）。 */
export const MAX_RESTART_EVENTS = 5;

/**
 * unit 名として受け付ける形。先頭の `-` を拒否するのは、systemctl のオプションとして解釈され得る
 * 値を引数に渡さないため（execFile なので shell は介さないが、引数の意味を変えない）。
 */
const UNIT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,79}$/;
/** `systemctl --user show` の表示用の値に含めてよい文字（制御文字を落とす）。 */
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const STATE_PATTERN = /^[a-z][a-z-]{0,20}$/;
/** ホストの起動識別子（/proc/sys/kernel/random/boot_id）の形。 */
const BOOT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TIMESTAMP_MAX_LENGTH = 64;
const SHORT_SHA_LENGTH = 8;

/** unit 名として妥当か（空・制御文字・`-` 始まり・長すぎるものを拒否する）。 */
export function isValidUnitName(value) {
  return typeof value === 'string' && UNIT_PATTERN.test(value);
}

/** 再起動監視を止める指定か（none / off / disabled。大文字小文字は無視）。 */
export function isDisabledUnitValue(value) {
  return typeof value === 'string' && DISABLED_UNIT_VALUES.includes(value.trim().toLowerCase());
}

/** commit を短く出す（ログ・状態ファイル用。40 桁でない値はそのまま出さない）。 */
export function shortCommit(value) {
  return typeof value === 'string' && /^[0-9a-f]{40}$/.test(value) ? value.slice(0, SHORT_SHA_LENGTH) : '(不明)';
}

/** 表示用の値として安全な形に落とす（制御文字・長すぎる値は捨てる）。 */
function safeText(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > TIMESTAMP_MAX_LENGTH) return null;
  return CONTROL_CHARS.test(value) ? null : value;
}

/** 0 以上の整数として読む（負数・小数・空は null）。 */
function nonNegativeInteger(value) {
  if (typeof value !== 'string' || !/^[0-9]{1,15}$/.test(value.trim())) return null;
  const parsed = Number(value.trim());
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/**
 * `systemctl --user show -p ...` の出力（`Key=Value` 行）を解析する。
 * 値は既知のキーだけを、型と形を検証して取り出す（そのまま状態ファイルへ流さない）。
 *
 * @param {string} text systemctl show の標準出力
 * @returns {{ok: true, snapshot: object} | {ok: false, reason: string, unit: string | null}}
 */
export function parseUnitShow(text) {
  if (typeof text !== 'string') return { ok: false, reason: 'systemctl の出力を読めません', unit: null };
  const properties = new Map();
  for (const line of text.split(/\r?\n/)) {
    if (line.length === 0) continue;
    const index = line.indexOf('=');
    if (index <= 0) continue;
    properties.set(line.slice(0, index), line.slice(index + 1));
  }
  const unit = properties.get('Id');
  if (!isValidUnitName(unit)) {
    return { ok: false, reason: 'unit が見つかりません（Id が空、または unit 名として不正）', unit: null };
  }
  // `systemctl show` は存在しない unit でも Id をそのまま返し exit 0 になる（LoadState=not-found）。
  // 名前の打ち間違いを「正常」として記録しないよう、LoadState で存在を確かめる。
  const loadStateRaw = (properties.get('LoadState') ?? '').trim();
  if (loadStateRaw === 'not-found') {
    return { ok: false, reason: 'unit が見つかりません（LoadState=not-found）', unit };
  }
  const activeState = properties.get('ActiveState') ?? '';
  const snapshot = {
    unit,
    available: true,
    loadState: loadStateRaw === '' ? null : loadStateRaw,
    nRestarts: nonNegativeInteger(properties.get('NRestarts') ?? ''),
    // 表示用（ロケール依存の文言）。比較には monotonic を使う
    execMainStartTimestamp: safeText(properties.get('ExecMainStartTimestamp') ?? ''),
    // 比較用（起動からのマイクロ秒。ロケールに依存せず、再起動で必ず変わる）。0 は未起動なので null
    execMainStartTimestampMonotonic: positiveInteger(properties.get('ExecMainStartTimestampMonotonic') ?? ''),
    mainPid: positiveInteger(properties.get('MainPID') ?? ''),
    activeState: STATE_PATTERN.test(activeState.trim()) ? activeState.trim() : null,
  };
  if (snapshot.nRestarts === null && snapshot.execMainStartTimestampMonotonic === null) {
    return { ok: false, reason: 'NRestarts と ExecMainStartTimestamp のどちらも取得できません', unit };
  }
  return { ok: true, snapshot };
}

/** 1 以上の整数として読む（0 は「未起動」を意味するので null にする）。 */
function positiveInteger(value) {
  const parsed = nonNegativeInteger(value);
  return parsed !== null && parsed > 0 ? parsed : null;
}

/** 比較に使う起動識別子（monotonic。無ければ null）。 */
function startMarker(snapshot) {
  return Number.isSafeInteger(snapshot?.execMainStartTimestampMonotonic) ? snapshot.execMainStartTimestampMonotonic : null;
}

function showMarker(value) {
  return Number.isSafeInteger(value) ? String(value) : '(不明)';
}

function showTimestamp(snapshot) {
  return snapshot?.execMainStartTimestamp ?? '(不明)';
}

/**
 * 前回の記録と今回の観測から再起動を判定する（純粋関数）。
 *
 * @param {object | null} previous 前回の `restart` 記録（healthcheck.json の `restart`）
 * @param {object | null} current  今回の観測（{unit, available, nRestarts, execMainStartTimestamp,
 *                                 execMainStartTimestampMonotonic, mainPid, activeState, commit, bootId}）
 * @param {{reset?: boolean}} [options] reset=true でベースラインを取り直す（判定しない）
 * @returns {{outcome: string, failures: string[], warnings: string[], notes: string[], detection: object | null}}
 *   outcome: 'reset' | 'unavailable' | 'first-baseline' | 'changed-commit' | 'unknown-commit' |
 *            'counter-reset' | 'restarted' | 'ok'
 */
export function evaluateRestart(previous, current, options = {}) {
  const failures = [];
  const warnings = [];
  const notes = [];
  const result = (outcome, detection = null) => ({ outcome, failures, warnings, notes, detection });

  if (options.reset === true) {
    notes.push(
      `再起動ベースラインを取り直しました（unit=${current?.unit ?? '(不明)'}, NRestarts=${current?.nRestarts ?? '(不明)'}, 開始=${showTimestamp(current)}）`,
    );
    return result('reset');
  }
  if (!current || current.available !== true) {
    const unit = isValidUnitName(current?.unit) ? current.unit : '(不明)';
    warnings.push(
      `対象 unit（${unit}）の再起動情報を取得できません（systemctl --user show の失敗、または unit が無い）。この回は判定しません`,
    );
    return result('unavailable');
  }
  if (!previous || previous.unit !== current.unit) {
    notes.push(
      `再起動監視のベースラインを記録しました（unit=${current.unit}, NRestarts=${current.nRestarts ?? '(不明)'}, 開始=${showTimestamp(current)}）`,
    );
    return result('first-baseline');
  }

  const previousCommit = typeof previous.commit === 'string' && /^[0-9a-f]{40}$/.test(previous.commit) ? previous.commit : null;
  const currentCommit = typeof current.commit === 'string' && /^[0-9a-f]{40}$/.test(current.commit) ? current.commit : null;
  if (previousCommit === null || currentCommit === null) {
    warnings.push(
      'healthz の commit を取得できないため、この回の再起動判定は行いません（ベースラインは据え置き。復旧後の回で判定します）',
    );
    return result('unknown-commit');
  }
  if (previousCommit !== currentCommit) {
    notes.push(
      `commit が変わったため（${shortCommit(previousCommit)} → ${shortCommit(currentCommit)}）配備とみなし、再起動の判定は行わずベースラインを更新します`,
    );
    return result('changed-commit');
  }

  // 以下は同一 commit。ここで検知したものだけを NG にする
  const reasons = [];
  const previousRestarts = Number.isSafeInteger(previous.nRestarts) ? previous.nRestarts : null;
  const currentRestarts = Number.isSafeInteger(current.nRestarts) ? current.nRestarts : null;
  if (previousRestarts !== null && currentRestarts !== null) {
    if (currentRestarts > previousRestarts) {
      reasons.push(`NRestarts が ${previousRestarts} → ${currentRestarts} に増えました`);
    } else if (currentRestarts < previousRestarts) {
      // systemd のカウンタが戻った（reset-failed・unit の再読込・ホスト再起動など）。
      // 連続性が切れているので、この回は判定せずベースラインを取り直す（NG にしない）
      warnings.push(
        `NRestarts が ${previousRestarts} → ${currentRestarts} に減りました（systemd のカウンタが初期化された・ホスト再起動など）。ベースラインを更新します`,
      );
      return result('counter-reset');
    }
  }
  const previousMarker = startMarker(previous);
  const currentMarker = startMarker(current);
  if (previousMarker !== null && currentMarker !== null) {
    if (previousMarker !== currentMarker) {
      reasons.push(
        `ExecMainStartTimestamp が ${showTimestamp(previous)} → ${showTimestamp(current)} に変わりました（開始 ${showMarker(previousMarker)} → ${showMarker(currentMarker)}µs）`,
      );
    }
  } else if (reasons.length === 0) {
    warnings.push(
      'ExecMainStartTimestamp を取得できないため、手動 restart（NRestarts が増えない再起動）は検知できません（NRestarts でのみ判定します）',
    );
  }

  if (reasons.length === 0) return result('ok');

  const rebooted =
    typeof previous.bootId === 'string' && typeof current.bootId === 'string' && previous.bootId !== current.bootId;
  const detail = `${reasons.join(' / ')}${rebooted ? '（ホスト再起動を含む）' : ''}`;
  failures.push(`再起動を検知（同一 commit ${shortCommit(currentCommit)} で稼働プロセスが入れ替わっています）: ${detail}`);
  return result('restarted', {
    reason: 'same-commit-restart',
    detail,
    commit: currentCommit,
    rebooted,
    nRestartsBefore: previousRestarts,
    nRestartsAfter: currentRestarts,
    execMainStartTimestampBefore: previous.execMainStartTimestamp ?? null,
    execMainStartTimestampAfter: current.execMainStartTimestamp ?? null,
    execMainStartTimestampMonotonicBefore: previousMarker,
    execMainStartTimestampMonotonicAfter: currentMarker,
  });
}

/**
 * 次回の `restart` 記録を組み立てる（純粋関数）。
 *
 * 検知した回は **現在の値を新しいベースラインとして保存する**（1 回の再起動で 5 分ごとに
 * 永久 NG を出さないため）。証跡は `lastDetection` と `events`（直近 MAX_RESTART_EVENTS 件）に残す。
 * 値が取れなかった回（unavailable / unknown-commit）は、前回のベースラインを据え置く
 * （監視の欠測で比較の連続性を失わないため）。
 *
 * @param {{previous: object | null, current: object | null, evaluation: object, nowIso: string}} input
 * @returns {object} 状態ファイルへ書く `restart` 記録
 */
export function buildRestartRecord({ previous, current, evaluation, nowIso }) {
  const keepBaseline = evaluation.outcome === 'unavailable' || evaluation.outcome === 'unknown-commit';
  const source =
    keepBaseline && previous ? previous : current && current.available === true ? current : (previous ?? current ?? {});
  const detections = Math.max(0, Number.parseInt(previous?.detections, 10) || 0) + (evaluation.outcome === 'restarted' ? 1 : 0);
  const events = Array.isArray(previous?.events) ? previous.events.slice(-MAX_RESTART_EVENTS) : [];
  if (evaluation.outcome === 'restarted' && evaluation.detection) {
    events.push({ at: nowIso, ...evaluation.detection });
  }
  const record = {
    unit: isValidUnitName(source.unit) ? source.unit : null,
    available: current?.available === true,
    nRestarts: Number.isSafeInteger(source.nRestarts) ? source.nRestarts : null,
    execMainStartTimestamp: typeof source.execMainStartTimestamp === 'string' ? source.execMainStartTimestamp : null,
    execMainStartTimestampMonotonic: Number.isSafeInteger(source.execMainStartTimestampMonotonic)
      ? source.execMainStartTimestampMonotonic
      : null,
    mainPid: Number.isSafeInteger(source.mainPid) ? source.mainPid : null,
    activeState: typeof source.activeState === 'string' ? source.activeState : null,
    loadState: typeof source.loadState === 'string' && STATE_PATTERN.test(source.loadState) ? source.loadState : null,
    // ホストの起動識別子。前回と違えば「ホスト再起動を含む」と説明する（判定は同じく再起動）
    bootId: typeof source.bootId === 'string' && BOOT_ID_PATTERN.test(source.bootId) ? source.bootId : null,
    commit: typeof source.commit === 'string' && /^[0-9a-f]{40}$/.test(source.commit) ? source.commit : null,
    baselineRecordedAt: keepBaseline ? (previous?.baselineRecordedAt ?? null) : nowIso,
    lastCheckedAt: nowIso,
    lastOutcome: evaluation.outcome,
    detections,
    lastDetectedAt: evaluation.outcome === 'restarted' ? nowIso : (previous?.lastDetectedAt ?? null),
    lastDetection: evaluation.outcome === 'restarted' ? evaluation.detection : (previous?.lastDetection ?? null),
    events: events.slice(-MAX_RESTART_EVENTS),
  };
  return record;
}

/** ログ用の 1 行（秘密は含まない）。 */
export function describeRestartRecord(record) {
  const unit = record.unit ?? '(不明)';
  return `再起動監視: unit=${unit} NRestarts=${record.nRestarts ?? '(不明)'} 開始=${record.execMainStartTimestamp ?? '(不明)'} MainPID=${record.mainPid ?? '(不明)'} 状態=${record.activeState ?? '(不明)'} 検知=${record.detections}`;
}
