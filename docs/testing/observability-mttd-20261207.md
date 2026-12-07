# 検知までの時間（MTTD）の定義案（2026-12-07）

位置づけ: **定義案であり、目標値ではない。実測値はまだ無い。** `docs/production/07-slo-and-measurement.md`（以下 `07`）の
可用性 99.5%（§4）と矛盾させない。`07` は「通知は未実装（§5）」「月間可用性は未測定（§3-3・§5）」としており、
本書もその前提のまま「どう測るか」だけを決める。`docs/production/43-readiness-review-20261118.md` §6 P1-3 の
「気づくのは人で、MTTD が定義できない」への回答の第一版である。

## 1. なぜ 1 つの数にしないか

`07` §4 の可用性は「5 分間隔の healthcheck が OK だった割合」で測る。一方で、**可用性が高いことと、失敗に気づけることは別**である。
短時間の停止は 5 分間隔の監視の位相に掛からなければ記録に現れないし、`alerts.jsonl` は `OnFailure` がある unit の失敗しか残さない。
そこで MTTD を 1 つの数にまとめず、次の 3 つに分けて測る（時刻はすべて UTC。表示は JST を併記してよい）。

| 記号         | 定義                                                  | 材料                                                                         |
| ------------ | ----------------------------------------------------- | ---------------------------------------------------------------------------- |
| `t_fail`     | 失敗が始まった時刻（unit の終了時刻、例外の発生時刻） | journal（`Main process exited` など）                                        |
| `t_ng_first` | 監視が最初に NG を観測した時刻                        | journal の最初の `healthcheck NG`（`healthcheck.json` は開始時刻を持たない） |
| `t_record`   | 失敗がローカル記録に残った時刻                        | `alerts.jsonl` の `at`（`OnFailure` がある unit のみ）                       |
| `t_digest`   | その失敗がダイジェストに載った時刻                    | `alerts-report --write` が書く `generatedAt`                                 |

- **MTTD-監視** = `t_ng_first − t_fail` … 失敗の発生から、5 分間隔の監視が NG を観測するまで。粒度の下限は 5 分。
- **MTTD-記録** = `t_record − t_fail` … 失敗の発生から、ローカル記録（`alerts.jsonl`）に残るまで。
- **MTTD-認知** = `t_digest − t_record` … 記録から、人が見るダイジェストに載るまで。通知が未実装なので、現状は「人が実行した時刻」でしか測れない。

**観測できなかった場合は「未検知」「未記録」と書き、数値を埋めない。** 平均を出すのは、同じ定義で測れた事象が複数そろってからにする。

## 2. 測り方（実装済みの道具だけで）

```bash
# 失敗の記録・healthcheck の累計・失敗中の unit（読取りのみ。--write で JSON を残す）
node scripts/ops/alerts-report.mjs --days 7 --json --write

# /healthz の成功率（5 分監視の穴は補えない。目標との比較は表示のみ）
node scripts/ops/health-snapshot.mjs --report --days 30

# 失敗時刻と最初の NG は journal から取る（保持は短い。07 §3-3・§8）
journalctl --user -u <unit> --since "<日時>" --until "<日時>" --no-pager -o short-iso
```

事象ごとに `(t_fail, t_ng_first, t_record, t_digest)` の 4 点を 1 行にし、3 つの MTTD を分（必要なら秒）で計算する。
**出典（コマンド・ファイル・行）を必ず併記し、推測で埋めない。** `t_fail` は systemd の終了時刻を使う（アプリが自分で
記録できなかった場合の代替）。`t_digest` は「人が見た時刻」ではなく「ダイジェストが生成された時刻」である。

## 3. 検知できなかった事例（2026-12-05 06:45:03 JST・本番 API）

以下は journal と状態ファイルの読取りだけによる事実である（`07` §4 の可用性の判定範囲と、記録の範囲を確かめるために残す）。

### 3-1. 何が起きたか（確定した因果）

- 2026-12-05 06:44〜06:45 の unattended-upgrade に伴い PostgreSQL 16 が再起動した（再起動の完了は 06:45:07）。
  その際に API の接続が `terminating connection due to administrator command` で切断された。
- `src/api/db.ts` の pg Pool に `pool.on('error')` が無かったため、pg-pool の `Client.idleListener` が Pool に emit した
  `error` が**未処理の 'error' イベント**になり、Node が 06:45:03 に `exit 1` した
  （`Main process exited, code=exited, status=1/FAILURE`、`Failed with result 'exit-code'`）。OOM ではない。
- 根拠: 2026-12-02 06:45:13 の本番 journal には、同じ時刻帯（unattended-upgrade）の同一経路のスタックが残っている
  （`throw er; // Unhandled 'error' event`、`error: terminating connection due to administrator command`、
  `Emitted 'error' event on BoundPool instance at: Client.idleListener`）。
  **2026-12-05 の本番 journal にはアプリ自身のスタック行が無い**（systemd の行だけ。Staging の 12/05 journal には同一スタックがある）。同一経路と判断する根拠は 12/02 の記録で、
  12/05 にアプリ側の行が残らなかった理由は特定できていない（この差も記録として残す）。
- 06:45:06 に `Scheduled restart job, restart counter is at 2` → `Started`。unit は `Restart=always`・`RestartSec=3` のため、
  ダウンタイムは約 3 秒で自動復旧した。

### 3-2. なぜ検知できなかったか

- `mirai-sf-prod-healthcheck.timer` は 5 分間隔。06:45:00 に OK（クラッシュの約 2〜3 秒前）、06:50:00 に OK（復旧後）で、
  **どちらの観測点にも掛からず NG を記録していない**（本番 `healthcheck.json` の `lastFailureAt` は 2026-12-04T01:05:00.980Z のまま）。
- `mirai-sf-prod-api.service` に `OnFailure` が無く、本番の `alerts.jsonl` も無い。**`alerts.jsonl` に記録されていない。**

この事例の MTTD: **MTTD-監視 = 未検知（∞）／MTTD-記録 = 未記録（∞）／MTTD-認知 = 記録が無いため算出不能。**
つまり `07` §4 の可用性（5 分間隔の `/healthz`）にも、ローカル記録にも現れない。気づけるのは、3 秒の再起動を人が journal で
見つけた場合に限られる。**目標値（99.5%）に対する未達ではなく、計測の分解能と記録範囲の外側の事象である。**

### 3-3. この PR での修正（原因への対処・最後の砦）

- `src/api/db.ts`: `new Pool(...)` に `pool.on('error', handlePoolError)` を追加した。接続断は
  `{level:'error', msg:'pool error', errName, errMessage}` の JSON 1 行で記録し、**プロセスは落とさない**。
  pg の Pool は次のクエリで新しい接続を作るため、DB 再起動に耐えるのが目的。**認証情報（接続文字列）は出さない**。ただし pg のエラー本文にはホスト:ポートが含まれ得る（実測例: `connect ECONNREFUSED 127.0.0.1:1`）ため、ホスト名まで秘匿する主張はしない。
- `src/api/crash.ts`・`src/api/server.ts`: それでも漏れた例外・未処理の Promise 拒否は、`errName` / `errMessage` / `stack` を
  JSON 1 行で残してから `exit(1)` する（最後の砦。fail-fast は維持。二重実行と SIGTERM の graceful close との競合を避ける）。
- `tests/unit/db-pool-error.test.ts`: Pool の `'error'` emit で落ちず、記録だけすることを回帰テストにした
  （`tests/unit/crash-handlers.test.ts` は最後の砦のテスト）。

残リスク（この修正で消えないもの）:

- **DB 再起動中のリクエストは 500 になり得る。** プロセスは落ちないが、実行中のクエリは失敗し、接続確立は
  `connectionTimeoutMillis`（5 秒）まで待つ。画面側はエラー表示・再試行で扱う（自動再試行は未実装）。
- 5 分間隔の healthcheck は、今回のような 3 秒の停止を引き続き検知しない。`OnFailure` の横展開・5 分未満を拾う外形監視・
  通知は未実施（`43` P2-5、`07` §5）。これらは MTTD-監視・MTTD-認知を短くするが、運用変更なので別の作業とする。
- プールのエラーは記録するだけで、アラートにはならない（本番 API に `OnFailure` が無いため `alerts.jsonl` にも残らない）。
  記録は `journalctl --user -u mirai-sf-prod-api` を見るまで気づけない。
- SIGTERM の graceful close 中に `app.close()` / `closePool()` が reject した場合、`isShuttingDown` が真のため握りつぶされ、
  プロセスが即座に exit しない可能性がある（systemd の `TimeoutStopSec` まで残る）。次バッチで close のエラーだけは記録して exit する形を検討する。

## 4. 限界と未決定

- 5 分間隔が MTTD-監視の下限。**3 秒の停止は原理的に取りこぼす**（監視の位相次第）。5 分未満の停止を測るには別の仕組みが要る。
- `healthcheck.json` は `consecutiveFailures` / `totalFailures` / `lastFailureAt` だけを持ち、**失敗の開始時刻を持たない**。
  最初の NG は journal から取るが、journal の保持は短い（`07` §3-3・§8）。
- `alerts.jsonl` は `OnFailure` がある unit の失敗だけを残す。`Restart=always` で数秒で復旧した停止は記録されない（本事例）。
- 通知が未実装のため、MTTD-認知は「人がダイジェストを実行した時刻」でしか測れない。人は見るまで気づかない、という前提を隠さない。
- **MTTD の目標値は未決定。** `07` §4 の決定（可用性 99.5% など）に MTTD は含まれていない。数値目標を決めるのは別の決定であり、
  本書はその材料となる定義と測り方だけを示す。
