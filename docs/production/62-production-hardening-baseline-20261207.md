# 本番構築ハードニング 基準実測（2026-12-07）

- 目的: 本番構築の次の10ステップ（`docs/production/65-production-hardening-10steps-20261207.md`）を始める前の基準状態を、**実測した値だけ**で記録する。
- 作成: 2026-12-07 23:00〜23:15 JST（Lead が実測）。read-only の測定と、Staging への配備（S5）のみ実施した。
- 測定中に main・Staging が変化したため、**すべての値に時刻を付ける**。時刻のない値は使わない。
- 実測していないことは「未確認」「未測定」と書く。

## 0. 10ステップの一覧（本バッチ）

| #   | ステップ                                                      | 状態（この文書の時点） |
| --- | ------------------------------------------------------------- | ---------------------- |
| S1  | 現況の実測と基準記録（本書）                                  | 実施中                 |
| S2  | 未マージ文書の main への統合確認                              | 完了（PR #226〜#230）  |
| S3  | SecOps 定期チェックの修復（script 欠落・unit 配備・実行確認） | 一部（実行は成功）     |
| S4  | 本番の日次保守（prod reminders unit/timer）追加               | 実装中（PR #233）      |
| S5  | Staging 追従復旧（autofollow 再有効化・main へ配備）          | 一部（配備済み）       |
| S6  | 失敗監視の可視化（alerts ダイジェスト・MTTD 定義）            | 実装中                 |
| S7  | 可用性の30日計測（health snapshot・集計）                     | 実装中                 |
| S8  | 本番ロールバックの実効性確認（readiness 検査・演習）          | 実装中（PR #233）      |
| S9  | CI/unit 品質改善（StartLimitIntervalSec・OnFailure・CI 表示） | 実装中（PR #233 ほか） |
| S10 | 本番配備・機械受入 14/14・状態正本の更新                      | 未実施                 |

## 1. Git と CI（測定時刻 2026-12-07 23:01〜23:10 JST）

| 項目                | 実測値                                                                        | 採取方法                        |
| ------------------- | ----------------------------------------------------------------------------- | ------------------------------- |
| main（origin/main） | `71346e33`（23:01 に PR #231 glob bump のマージで前進）                       | `git log --oneline origin/main` |
| 直前の main         | `68fa334b`（PR #230 本番業務受入シート）                                      | 同上                            |
| ローカル作業ツリー  | `auto/b1-lead`（Lead 用 worktree）。main checkout は main のまま clean を維持 | `git status`                    |
| 68fa334b の push CI | **success**（run `46237657292`、quality / e2e / docker）                      | `gh run list --branch main`     |
| 71346e33 の push CI | 23:01 に開始（測定時点は in_progress）                                        | 同上                            |
| open PR             | 7件（dependabot #232/#224/#223/#222/#221/#137、docs #217）＋本バッチ #233     | `gh pr list`                    |

## 2. 稼働状態（測定時刻 2026-12-07 23:01〜23:05 JST）

| 項目        | Staging                                                                                                                                          | 本番                                                                                                                    |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `/healthz`  | 200、`commit=68fa334b`（23:01 に `b329f1c5` から切替）、`environment=staging`、`db.ok=true`、`auth.status=ready`（mode=access）、`usersActive=2` | 200、`commit=54ef5d36`、`environment=production`、`db.ok=true`、`auth.status=ready`（mode=access）、**`usersActive=5`** |
| `current`   | `releases/68fa334b…`                                                                                                                             | `releases/54ef5d36…`                                                                                                    |
| unit        | `mirai-sf-api` active、`NRestarts=0`、起動 23:01:22                                                                                              | `mirai-sf-prod-api` active、**`NRestarts=2`**、起動 2026-12-05 06:45:06                                                 |
| tunnel      | `mirai-sf-tunnel` active                                                                                                                         | `mirai-sf-prod-tunnel` active                                                                                           |
| main との差 | 1 commit（68fa334b → 71346e33）                                                                                                                  | 6 commit（54ef5d36 → 71346e33）                                                                                         |

- 本番 `NRestarts=2` の内訳: 2026-12-05 06:45:03 の exit 1（→ 3秒後に自動再起動）と、その前の再起動。原因は §5-1。
- Staging は S5 として `pnpm -s ops:release 68fa334b` で配備した（23:00:49 開始・23:01:24 完了、`healthz OK（commit=68fa334b, 試行 2 回目）`）。

## 3. DB（測定時刻 2026-12-07 23:02〜23:04 JST、SELECT のみ）

| 項目                 | Staging（`mirai_sf`） | 本番（`mirai_sf_prod`）                                                |
| -------------------- | --------------------- | ---------------------------------------------------------------------- |
| `request`            | **51**                | **13**                                                                 |
| `audit_log`          | （計測せず）          | **115**                                                                |
| `app_user` 有効      | 2                     | **5**（`approver`4 / `desk`1 / `requester`1）                          |
| `session`            | （計測せず）          | 22                                                                     |
| 適用済み migration   | `0017`                | `0017`                                                                 |
| 業務フローの最終実行 | 51件（検証で作成）    | **2026-11-19 の12件（取消済み）が最後**。11/20 以降の新規 request は 0 |

- 本番の `audit_log` 直近は 11/29 login / role_switch、12/5 login（12/5 のクラッシュ再起動とは別）。
- **本番の業務受入は現行 `54ef5d36` では未実施**（`61` §8 空欄、11/20 以降の request 0）。`26` の「業務受入 5/5 PASS」は `80db562a` 時点の記録である。

## 4. 定期実行（測定時刻 2026-12-07 23:02 JST）

| timer                                     | 状態                             | 直近                          |
| ----------------------------------------- | -------------------------------- | ----------------------------- |
| `mirai-sf-healthcheck.timer`              | active（5分）                    | 22:55                         |
| `mirai-sf-prod-healthcheck.timer`         | active（5分）                    | 22:55                         |
| `mirai-sf-prod-backup.timer`              | active（55分）                   | 22:28                         |
| `mirai-sf-backup.timer`                   | active（日次 02:30）             | 12-07 02:30                   |
| `mirai-sf-reminders.timer`                | active（日次 08:30）             | 12-07 08:30                   |
| `mirai-sf-restore-drill.timer`            | active（日曜 03:30）             | 12-06 03:30                   |
| `mirai-sf-prod-restore-drill.timer`       | active（日曜 04:30）             | 12-06 04:30                   |
| `mirai-sf-secops-check.timer`             | active（日次 06:30）             | 12-07 06:35（**失敗**。§5-2） |
| `mirai-sf-autofollow.timer`               | **disabled**（11/28 19:40 から） | 最終実行 11-29 09:31（no-op） |
| `mirai-sf-prod-reminders`（本番日次保守） | **unit/timer とも無い**          | —                             |

- 8 timer が active。`systemctl --user --failed | grep mirai-sf` は secops の失敗 1 件（§5-2 の修復前）。

## 5. この時点で確認できた欠陥（すべて実測）

### 5-1. 本番 API のクラッシュ（2026-12-05 06:45:03）

- `mirai-sf-prod-api`: `Main process exited, code=exited, status=1/FAILURE` → 06:45:06 に自動再起動（`NRestarts=2`）。
- 原因（reviewer の実測）: 06:44〜06:45 の `unattended-upgrade` に伴い **PostgreSQL 16 が 06:45:07 に再起動** → 接続が `terminating connection due to administrator command` で切断 → `src/api/db.ts` の Pool に `pool.on('error')` が無いため未処理の `'error'` で exit 1。12/2 06:45:13 にも同一スタック。
- **healthcheck は検知できていない**（5分間隔。06:45:00 OK → 06:50 OK）。API unit に `OnFailure` が無いため `alerts.jsonl` にも記録なし。
- 対応: S9 で `pool.on('error')` を追加（落とさない）、`uncaughtException`/`unhandledRejection` の記録、API unit への `OnFailure` 付与。

### 5-2. SecOps 定期チェックの失敗（2026-11-30〜12-07）

- `mirai-sf-secops-check.service` が **9 回連続失敗**（`status=127`、`/bin/bash: …/scripts/ops/secops-check.sh: No such file or directory`）。
- 原因: 実行元の worktree（`%h/Projects/Software-Factory-Project`）が PR #229 マージ前の状態で、スクリプトが存在しなかった。main checkout を `68fa334b` に更新後に **手動実行は成功**（2026-12-07 23:00、`result: OK`、secret-scan 441 ファイル）。
- 残課題: `pnpm audit` は systemd から registry に到達できず `unavailable`。**依存監査は未実施のまま `ok:true`（fail-open）**。

### 5-3. Staging 自動追従（autofollow）の停止

- timer は 2026-11-28 19:40:40 に停止（`Stopped`）。11/28 の失敗は `Node 22 以上が必要です（検出: 20）`。
- 2026-12-07 23:01 に再有効化して手動実行したところ、**`gh` が unit の PATH に無い**ため failure:
  `[ci-gate] 照会エラー: gh api が失敗しました: 実行エラー（ENOENT）` → `exact-main CI が失敗または照会不能のため配備しません（exit 1）`。
- 原因: `gh` は `/home/kensan/.local/bin/gh` にあり、unit の PATH は `%h/.nvm/versions/node/v22.22.3/bin:/usr/local/bin:/usr/bin:/bin` のみ。
- 対応: S9 で全 unit の PATH に `%h/.local/bin` を追加（PR #233）→ 配備後に再有効化。

### 5-4. オフサイト送信の失敗と healthcheck の連続失敗

- 12/4 09:13 の本番バックアップで R2 `put` がタイムアウト（`offsite=0`）→ 09:25〜10:05 に healthcheck が **9 回連続失敗**、10:08 の次回バックアップ成功で復旧。
- 11/29〜12/4 の **6日で7回**、offsite 送信が失敗（R2 503、`dash.cloudflare.com` への ConnectTimeout 等）。
- 本番 `healthcheck.json`: `totalFailures=79`、`consecutiveFailures=0`、`lastFailureAt=2026-12-04T01:05Z`、`lastIncidentFailures=9`、`recoveredAt=01:10Z`。
- 現在の `ops:prod:offsite-status` は **OK**（直近3世代に R2 あり、最新 39 分前）。

### 5-5. ロールバックの実効性（未演習）

- 本番の `releases/` は 29 世代あるが、**`node_modules` を持つのは `18d6dd99` と current `54ef5d36` の 2 世代のみ**。
- `previous` ポインタは両環境とも無い（切戻しは SHA 指定）。
- 本番のロールバック演習は未実施（`60` §2 も「本番 未」）。

### 5-6. 文書の不整合

- `26-release-status.md`（正本）は本番を `80db562a` / `usersActive=2` / `NRestarts=0` / Staging `b8b9427f` と記載しているが、実測は `54ef5d36` / `5` / `2` / `68fa334b`。**正本が2回の配備を反映していない**。
- `60` の10ステップ表は、step 2・5・8・9 の状態が現在と一致しない（step 8 は「未」ではなく「実装済み・失敗中」、step 9 は #228 で解消済み）。
- `PR #217`（18d6dd99 の配備記録）は未マージ。README/26 を `18d6dd99` に更新する内容で、現実（`54ef5d36`）と矛盾するため **merge 非推奨**（reviewer 判定）。

## 6. ローカル検証（測定時刻 2026-12-07 23:00〜23:15 JST）

| コマンド                                  | 結果                                                            | 備考                        |
| ----------------------------------------- | --------------------------------------------------------------- | --------------------------- |
| `pnpm typecheck`                          | **exit 0**                                                      | tsc ×3                      |
| `pnpm lint`                               | **exit 0**                                                      | `eslint . --max-warnings=0` |
| `pnpm test`（unit + integration）         | 実行中（unit は 50 files / 1038 tests passed）                  | 完了結果は §7 に追記        |
| `bash scripts/ops/secops-check.sh`        | **exit 0**（secret-scan OK 441 ファイル、audit は unavailable） | 23:00                       |
| `pnpm -s ops:release 68fa334b`（Staging） | **exit 0**、healthz OK（commit 一致）                           | 23:01                       |

## 7. 追記（作業の進行に合わせて更新）

- 2026-12-07 23:16 JST: `pnpm test`（unit + integration）が **exit 0**。unit **50 files / 1038 tests passed**、integration **25 files / 792 tests passed**（合計 1830 tests、所要 803.24 秒）。`typecheck` / `lint` も exit 0。**ローカルの完全検証は緑**。
- 2026-12-07 23:16 JST: この時点の成功は「テストが通る」ことの証拠であり、本番の業務受入（人間の OTP ログインを伴う受付→承認→注文書）の代替にはならない。

## 8. 参照

- `docs/production/26-release-status.md`（状態の正本。本バッチの S10 で更新する）
- `docs/production/43-readiness-review-20261118.md`（P0/P1/P2 の整理）
- `docs/production/60-production-build-plan-20261129.md`（10ステップ計画）
- `docs/production/61-production-acceptance-sheet-20261129.md`（業務受入シート）
- `docs/testing/full-verification-results-20261129.md`（完全テスト検証の記録）
