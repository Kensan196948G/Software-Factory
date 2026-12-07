# 本番ハードニング 10ステップ 実施記録（2026-12-07）

- 目的: 本番構築の残課題を 10 ステップ（S1〜S10）として実装・検証・配備し、証跡を残す。
- 基準の実測: `docs/production/62-production-hardening-baseline-20261207.md`（2026-12-07 23:00〜23:15 JST）。
- 実行: 2026-12-07 22:56〜2026-12-08 00:20 JST。すべて証跡付き（実測していないことは「未実施」と明記）。
- 対象 main: `a65b1d6508f09dfcbf61efef2869dc83a9072036`（PR #235 の squash merge）。本番 `a65b1d6508f09dfcbf61efef2869dc83a9072036`、Staging `a65b1d6508f09dfcbf61efef2869dc83a9072036`。

## 0. 結果サマリ

| #   | ステップ                             | 結果     | 主な根拠                                                                                                            |
| --- | ------------------------------------ | -------- | ------------------------------------------------------------------------------------------------------------------- |
| S1  | 現況の実測と基準記録                 | **完了** | `62`（typecheck/lint/unit 50 files 1038 / integration 25 files 792 が exit 0）                                      |
| S2  | 未マージ文書の main への統合         | **完了** | PR #226〜#230 を確認（60/61/verification/runbook/secops）                                                           |
| S3  | SecOps 定期チェックの修復            | **完了** | unit を配備し手動実行 `Result=success`（secret-scan 441 ファイル OK）。依存監査は `unavailable`（正規ゲートは CI）  |
| S4  | 本番日次保守（prod reminders）の追加 | **完了** | `mirai-sf-prod-reminders.service/.timer` を配備・有効化、実行 `Result=success`                                      |
| S5  | Staging 追従（autofollow）の復旧     | **完了** | `%h/.local/bin` を PATH に追加（`gh` の ENOENT 解消）。Staging を `a65b1d6508f09dfcbf61efef2869dc83a9072036` へ配備 |
| S6  | 失敗監視の可視化                     | **完了** | `scripts/ops/alerts-report.mjs` + 日次ダイジェスト unit（07:00）。実データで exit 1（アラート検出）を確認           |
| S7  | 可用性の30日計測                     | **完了** | `scripts/ops/health-snapshot.mjs` + 5 分 timer。`availability/2026-12.jsonl` に追記開始                             |
| S8  | 本番ロールバックの実効性確認         | **完了** | `--check-only` 追加（実機で 54ef5d36 / 18d6dd99 とも exit 0）。本番演習は 2026-11-29 に実施済み（証跡あり）         |
| S9  | CI/unit 品質改善                     | **完了** | `StartLimitIntervalSec` の [Unit] 移動、OnFailure 全展開、e2e ステップ名修正、CI に `test:ops` 追加、DB 断耐性      |
| S10 | 本番配備・機械受入・状態正本の更新   | **完了** | `pnpm ops:prod:release a65b1d6508f09dfcbf61efef2869dc83a9072036` → `ops:prod:acceptance` **14/14 PASS**             |

## 1. 実装した主な変更（main `a65b1d6508f09dfcbf61efef2869dc83a9072036`）

- 運用: 本番日次保守 unit、ロールバック `--check-only`、unit の `OnFailure` / `PATH` / `StartLimitIntervalSec` 修正。
- 監視: `alerts-report`（日次ダイジェスト）、`health-snapshot`（5 分）と各 unit/timer。
- 信頼性: `src/api/db.ts` の `pool.on('error')`（PostgreSQL 再起動で落ちない）、`uncaughtException`/`unhandledRejection` の記録。
- CI: quality に `pnpm test:ops`、e2e のステップ名を実測（79 シナリオ + 認証セットアップ）に修正。
- 文書: `62`（基準）、`63`（運用）、`60`（10ステップの状態修正）、`57`（18d6dd99 の履歴）、`docs/testing/observability-mttd-20261207.md`。

## 2. 本番配備（S10 の実測）

| 項目             | 値                                                                                                              |
| ---------------- | --------------------------------------------------------------------------------------------------------------- |
| 配備日時         | 2026-12-08 00:13:23〜00:13:59 JST（切替 00:13:58）                                                              |
| 対象 SHA         | `a65b1d6508f09dfcbf61efef2869dc83a9072036`（PR #235 のマージ後 main）                                           |
| exact-main CI    | run `47846609514`（quality / e2e / docker = success）                                                           |
| 事前バックアップ | `mirai_sf_prod-20261207T151345Z.dump`（169422 B、30 テーブル、offsite=1）                                       |
| migration        | 適用 0 件（未適用なし。30 テーブル・0017_mirai_directory.sql まで適用済み）                                     |
| 切替             | `current`: `54ef5d369e58412bc4a82878ddba0d9f695940b4` → `a65b1d6508f09dfcbf61efef2869dc83a9072036`、unit 再起動 |
| healthz          | 200、commit=a65b1d65…、environment=production、db.ok=true、auth.status=ready（mode=access）、usersActive=5      |
| 機械受入         | `pnpm ops:prod:acceptance a65b1d6508f09dfcbf61efef2869dc83a9072036` = **14/14 PASS（exit 0）**                  |
| healthcheck      | Result=success・commit 一致・auth ready・71ms・5xx 0                                                            |
| 配備後の 5xx     | 0 件（起動以降の journal 実測）                                                                                 |
| オフサイト       | OK（直近2世代に R2 あり、最新 3.6 分前）                                                                        |

## 3. unit / timer の配備（実測）

- `deploy/systemd/*.service` と `*.timer` を `~/.config/systemd/user/` へ配備し `daemon-reload` した。repo と実機の `mirai-sf-*` unit は一致（ホスト独自の `mirai-sf-tunnel.service` とバックアップ `.pre-*` を除く）。
- 有効化した timer: `mirai-sf-health-snapshot.timer`（5 分）、`mirai-sf-alerts-digest.timer`（毎日 07:00）、`mirai-sf-prod-reminders.timer`（毎日 08:35）、`mirai-sf-autofollow.timer`（10 分）。
- `systemd-analyze --user verify` は repo 側 `mirai-sf` unit の警告 0。`StartLimitIntervalUSec=0` が有効になったことを `systemctl --user show` で確認。
- 各 timer の直近実行: autofollow 00:16:46（deployed）／health-snapshot 00:16:24（success）／alerts-digest 00:16:31（success・exit 1 を成功扱い）／prod-reminders 00:16:4x（success・queued=0・draftsPurged=0）

## 4. 検証（実測）

| 検証                                                  | 結果                                                                                                                                   |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm typecheck` / `pnpm lint`                        | exit 0                                                                                                                                 |
| `pnpm test`（unit + integration、main 68fa334b 時点） | unit 50 files / 1038 tests、integration 25 files / 792 tests、exit 0                                                                   |
| 統合ブランチの unit                                   | 54 files / 1073 tests passed（追加 4 ファイル 35 tests を含む）                                                                        |
| `pnpm test:ops`                                       | PASS 107 / FAIL 0                                                                                                                      |
| 本番 rollback `--check-only`                          | 54ef5d36 / 18d6dd99 とも exit 0（current 不変・ロック不取得）                                                                          |
| 本番 rollback `--dry-run 18d6dd99`                    | exit 0（`current: 54ef5d36 → 18d6dd99`）                                                                                               |
| 本番演習（履歴）                                      | 2026-11-29 に `54ef5d36 → 18d6dd99 → 54ef5d36`、各段 healthz OK（`~/.local/state/mirai-sf/evidence/20261129/prod-rollback-drill.txt`） |
| 切戻し先の依存                                        | `18d6dd99` に dev 依存（`node_modules/.bin/tsx`）を再導入し、日次保守が動く状態にした                                                  |

## 5. 残課題（AI だけでは完了できないもの・次バッチ）

1. **本番の業務受入（人間の OTP ログイン）**: `61` のシート（ケースS/B）は未実施。`request` は 11/20 以降 0 件で、現行 SHA の業務フローは未確認。
2. **品質工作台の門禁 v6 / リリース門禁の承認**: 所有者のみ（`43` P0-2）。
3. **通知先の決定**: `mirai-sf-onfailure@` はローカル記録のみ。外部通知の宛先（メール/Slack 等）は所有者の決定が必要（`43` P1-3）。
4. **`Restart=always` の unit のクラッシュ検知**: `OnFailure` は failed にならないと発火しない。`NRestarts` と uptime の監視を healthcheck に追加する（次バッチ）。
5. **Staging tunnel unit の repo 未収載**: 実機にのみ `mirai-sf-tunnel.service` がある（再構築時の再現性）。
6. **依存監査の systemd 実行**: registry に到達できず `unavailable`（CI が正規ゲート）。
7. **journal 保持が短い**: 30 日可用性は §S7 のスナップショットで代替する（journal の延長は未実施）。

## 6. 参照

- `docs/production/62-production-hardening-baseline-20261207.md`（基準実測）
- `docs/production/63-ops-hardening-20261207.md`（運用の実装記録）
- `docs/production/60-production-build-plan-20261129.md`（10ステップ計画の状態修正）
- `docs/testing/observability-mttd-20261207.md`（MTTD と 12/05 クラッシュの因果）
- `docs/production/26-release-status.md`（状態の正本。本記録で更新）
