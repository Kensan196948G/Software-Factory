/**
 * alerts-report / health-snapshot の共通部品（定数・時刻の厳密な解析・値の検証）。
 *
 * どちらの道具も「状態ファイルを読むだけ」「検証できないものは黙って捨てない」を守る。
 * 出力へ流す値は、ここで形を確かめたものだけにする（改行・制御文字・メールアドレス・URL のクエリを
 * そのまま出さないため）。副作用は無い。
 */

export const MINUTE_MS = 60_000;
export const DAY_MS = 24 * 60 * MINUTE_MS;

/** --days の上限（約 1 年）。 */
export const MAX_DAYS = 365;

/** 状態ファイル（healthcheck.json / secops.json）として読む JSON の上限。 */
export const JSON_MAX_BYTES = 64 * 1024;

/** alerts.jsonl として読む上限（1 行 4 KiB・20 万行の想定を超えるものは読まない）。 */
export const ALERTS_MAX_BYTES = 8 * 1024 * 1024;

/** 省略可能な秒・1〜3 桁の小数・Z または ±HH:MM のオフセットを受け付ける。 */
const ISO_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(?:Z|([+-])(\d{2}):(\d{2}))$/;

/**
 * ISO 8601（タイムゾーン必須）を厳密に解析してミリ秒を返す。不正なら null。
 *
 * `Date.parse` は `2026-02-31` を 3 月 3 日に正規化して受理するため使わない。
 * 年月日時分秒とオフセットを範囲検証し、日付は UTC で往復させて一致を確かめる。
 */
export function parseStrictIso(value) {
  if (typeof value !== 'string') return null;
  const matched = ISO_PATTERN.exec(value);
  if (!matched) return null;
  const [, y, mo, d, h, mi, s = '0', frac = '0', sign, oh, om] = matched;
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  const hour = Number(h);
  const minute = Number(mi);
  const second = Number(s);
  const millis = Number(frac.padEnd(3, '0'));
  if (year < 1970 || month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) return null;
  const wall = Date.UTC(year, month - 1, day, hour, minute, second, millis);
  const back = new Date(wall);
  if (
    back.getUTCFullYear() !== year ||
    back.getUTCMonth() !== month - 1 ||
    back.getUTCDate() !== day ||
    back.getUTCHours() !== hour ||
    back.getUTCMinutes() !== minute ||
    back.getUTCSeconds() !== second ||
    back.getUTCMilliseconds() !== millis
  ) {
    return null;
  }
  let offsetMs = 0;
  if (sign !== undefined) {
    const offsetHours = Number(oh);
    const offsetMinutes = Number(om);
    // 実在するオフセットは -12:00〜+14:00 だが、ここでは ±14:00 までを受け付ける（14 時台は 14:00 ちょうどだけ）
    if (offsetHours > 14 || offsetMinutes > 59 || (offsetHours === 14 && offsetMinutes !== 0)) return null;
    offsetMs = (sign === '+' ? 1 : -1) * (offsetHours * 60 + offsetMinutes) * MINUTE_MS;
  }
  return wall - offsetMs;
}

/** ミリ秒を ISO 8601（UTC・ミリ秒 3 桁）にする。 */
export function iso(ms) {
  return new Date(ms).toISOString();
}

/** パターンに一致した文字列だけを返す（一致しなければ null）。出力へ流す前の検証に使う。 */
export function safeToken(value, pattern) {
  return typeof value === 'string' && pattern.test(value) ? value : null;
}

/** 0 以上の整数（10 桁まで）だけを返す。それ以外は null。 */
export function nonNegativeInt(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 9_999_999_999 ? value : null;
}

/** 実在する ISO 8601 だけを、UTC・ミリ秒 3 桁の形にして返す（不正なら null）。 */
export function isoOrNull(value) {
  const ms = parseStrictIso(value);
  return ms === null ? null : iso(ms);
}
