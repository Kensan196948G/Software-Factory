# 本番の状態・承認・用語の正本（2026-11-09）

作成: 2026-11-09 JST。更新: 2026-12-09 18:20 JST（バッチ11（`103`）として `90e61fd6289c9c975e3f49dd05ef7d0b5bcc931a` を配備し、§2-0 に現在値を追記）。2026-12-08 20:10 JST に §2-0/§2/§5 の現行値の記述を整合（B5-10）。状態: **正本**（本番の状態・承認・用語）。
時刻はすべて JST。数値と状態は実測したものだけを書き、実測していないことは「未確認」「未測定」と書く。

## 0. 位置づけ

- 本書は、このリポジトリの**本番の状態・承認・用語の正本**である。他の文書は本書を参照し、本書と矛盾する記述がある場合は本書を優先する。
- 優先順位は `AGENTS.md` → 本書 → その他の文書の順とする（`AGENTS.md` が最上位）。
- レポートの版番号・文字数のように頻繁に変わる値は本書に固定しない（品質工作台を正とする）。
- 本書は**状態の記録**であり、配備の手順書ではない。手順は `24-production-deploy-runbook.md`、数値目標と実測は `07-slo-and-measurement.md` を参照する。
- 日付つきの記録（`10`・`11`・`18`・`23` など）は、その時点の記録として残す。現在の状態は本書で示す。

## 1. 用語

| 用語                         | 定義                                                                                                                                                                                                   |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 内部 production インスタンス | このホストで動く本番用の API（`127.0.0.1:8783`、unit `mirai-sf-prod-api`）と DB（`mirai_sf_prod`）。インターネットからは直接到達できない。                                                             |
| 公開リリース                 | 公開 URL `https://sf-prod.mirai-dx-platform.com/` が Cloudflare Access 配下で応答する状態。未認証のアクセスは Access のログインへ 302 する。OTP でログインして画面を使えることの確認は業務受入で行う。 |
| 業務受入                     | 人間の OTP ログイン後に、依頼の作成者とは別の利用者が業務フロー（受付 → 承認 → 注文書）を実行し、合格を判断すること。                                                                                  |
| 配備承認                     | 所有者が「どの SHA を本番へ配備するか」を承認すること。承認の記録が無い配備は行わない。                                                                                                                |

- **「未配備」は「リリース対象 SHA（下表のマージ後 main）が未配備」の意味に限定する。** 本番そのものが動いていない、という意味では使わない（本番は `797f8a06` → `c687363d`（2026-11-13 19:03）→ `17c91f43`（同日 21:39）と更新している。21:45 時点で本番と main の差は 0。§2）。
- 「リリース」は文書によって範囲が揺れるため、本書では上の 4 語で書き分ける。

## 2. 現在の状態（2026-12-09 更新。本番は `90e61fd6289c9c975e3f49dd05ef7d0b5bcc931a`）

### 2-0. 現在値（2026-12-09 18:20 JST 更新。本番は `90e61fd6289c9c975e3f49dd05ef7d0b5bcc931a`）

バッチ11（`103`）の配備として main `90e61fd6289c9c975e3f49dd05ef7d0b5bcc931a` を本番へ配備した。

| 項目                   | 現在値（2026-12-09 18:20 実測）                                                                                                                                                     |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 本番 healthz / current | 200、`commit=90e61fd6289c9c975e3f49dd05ef7d0b5bcc931a`、`environment=production`、`db.ok=true`、`auth.status=ready`（mode=access、usersActive=5）                                   |
| 本番 unit              | `mirai-sf-prod-api` active、`NRestarts=0`、起動 2026-12-09 17:54:59                                                                                                                 |
| 本番の機械受入         | `pnpm ops:prod:acceptance 90e61fd6289c9c975e3f49dd05ef7d0b5bcc931a --wait-healthcheck 360` = **14/14 PASS**（DB: `app_user=5` / `audit_log=115` / `request=13` / migration `0017`） |
| 本番と main の差       | 0（配備時点）                                                                                                                                                                       |
| Staging                | `90e61fd6289c9c975e3f49dd05ef7d0b5bcc931a`（autofollow で追従）                                                                                                                     |
| 追加運用               | リソース監視の初回成功（18:15）、オフサイト送信の再試行と失敗分類、孤児 `.r2.json` マーカー 597 件を削除                                                                            |
| 業務受入               | **現行 `90e61fd6289c9c975e3f49dd05ef7d0b5bcc931a` では未実施**（`74-business-acceptance-checklist`。人間の OTP が必要）                                                             |
| 運用実測               | 可用性 480/480（100%）、timer 20 件、失敗 unit 0、ディスク 21% / inode 6.8% / メモリ空き 48.7%                                                                                      |

### 2-0-h1. 履歴（2026-12-09 16:00 JST 時点。本番は `2325d0f8`）

バッチ10（`99`）の配備として main `2325d0f87d57a31de7a8bc67c63b34119e27e8f9` を本番へ配備した。

| 項目                   | 現在値（2026-12-09 16:00 実測）                                                                                                                                                     |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 本番 healthz / current | 200、`commit=2325d0f87d57a31de7a8bc67c63b34119e27e8f9`、`environment=production`、`db.ok=true`、`auth.status=ready`（mode=access、usersActive=5）                                   |
| 本番 unit              | `mirai-sf-prod-api` active、`NRestarts=0`、起動 2026-12-09 15:47:00                                                                                                                 |
| 本番の機械受入         | `pnpm ops:prod:acceptance 2325d0f87d57a31de7a8bc67c63b34119e27e8f9 --wait-healthcheck 360` = **14/14 PASS**（DB: `app_user=5` / `audit_log=115` / `request=13` / migration `0017`） |
| 本番と main の差       | 0（配備時点）                                                                                                                                                                       |
| Staging                | `2325d0f87d57a31de7a8bc67c63b34119e27e8f9`（autofollow で追従）                                                                                                                     |
| 追加運用               | リソース監視（6 時間ごと）、ダッシュボードの journald・ログ表示、バックアップ保持のマーカー後始末、SLO 初回実評価は 2027-02-01                                                      |
| 業務受入               | **現行 `2325d0f87d57a31de7a8bc67c63b34119e27e8f9` では未実施**（`74-business-acceptance-checklist`。人間の OTP が必要）                                                             |
| 運用実測               | 可用性 465/465（100%）、timer 20 件、失敗 unit 0、ディスク 20.99% / inode 6.78% / メモリ空き 48.94%                                                                                 |

### 2-0-h2. 履歴（2026-12-09 14:30 JST 時点。本番は `36f22d86`）

バッチ9（`95`）の配備として main `36f22d8621edb94387f61ca2806b3ef514890762` を本番へ配備した。

| 項目                   | 現在値（2026-12-09 14:30 実測）                                                                                                                                                     |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 本番 healthz / current | 200、`commit=36f22d8621edb94387f61ca2806b3ef514890762`、`environment=production`、`db.ok=true`、`auth.status=ready`（mode=access、usersActive=5）                                   |
| 本番 unit              | `mirai-sf-prod-api` active、`NRestarts=0`、起動 2026-12-09 14:23:00                                                                                                                 |
| 本番の機械受入         | `pnpm ops:prod:acceptance 36f22d8621edb94387f61ca2806b3ef514890762 --wait-healthcheck 360` = **14/14 PASS**（DB: `app_user=5` / `audit_log=115` / `request=13` / migration `0017`） |
| 本番と main の差       | 0（配備時点）                                                                                                                                                                       |
| Staging                | `36f22d8621edb94387f61ca2806b3ef514890762`（autofollow で追従）                                                                                                                     |
| 追加運用               | 運用ダッシュボードの日次保存（毎日 08:00・30 日保持）、復元/RTO・security-audit の初回確認手順、`07`・受入・門禁の現行化                                                            |
| 業務受入               | **現行 `36f22d8621edb94387f61ca2806b3ef514890762` では未実施**（`74-business-acceptance-checklist`。人間の OTP が必要）                                                             |
| 運用実測               | 可用性 448/448（100%）、timer 19 件、失敗 unit 0                                                                                                                                    |

### 2-0-h3. 履歴（2026-12-09 11:20 JST 時点。本番は `bd9a0116`）

バッチ8（`91`）の配備として main `bd9a011632c6005479aef63f9d22fc9b4f340a56` を本番へ配備した。

| 項目                   | 現在値（2026-12-09 11:20 実測）                                                                                                                                                     |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 本番 healthz / current | 200、`commit=bd9a011632c6005479aef63f9d22fc9b4f340a56`、`environment=production`、`db.ok=true`、`auth.status=ready`（mode=access、usersActive=5）                                   |
| 本番 unit              | `mirai-sf-prod-api` active、`NRestarts=0`、起動 2026-12-09 11:27:44                                                                                                                 |
| 本番の機械受入         | `pnpm ops:prod:acceptance bd9a011632c6005479aef63f9d22fc9b4f340a56 --wait-healthcheck 360` = **14/14 PASS**（DB: `app_user=5` / `audit_log=115` / `request=13` / migration `0017`） |
| 本番と main の差       | 0（配備時点）                                                                                                                                                                       |
| Staging                | `bd9a011632c6005479aef63f9d22fc9b4f340a56`（autofollow で追従）                                                                                                                     |
| 追加運用               | 運用ダッシュボード（`ops:dashboard`）、autofollow の失敗段階・診断ログ、監査アーカイブ初回確認の手順                                                                                |
| 業務受入               | **現行 `bd9a011632c6005479aef63f9d22fc9b4f340a56` では未実施**（`74-business-acceptance-checklist`。人間の OTP が必要）                                                             |
| 運用実測               | 可用性 413/413（100%）、timer 18 件、失敗 unit 0                                                                                                                                    |

### 2-0-h4. 履歴（2026-12-09 07:50 JST 時点。本番は `4e295a11`）

バッチ7（`87`）の配備として main `4e295a1112c9c3549c905df27c3b08cbe52886c5` を本番へ配備した。

| 項目                   | 現在値（2026-12-09 07:50 実測）                                                                                                                                                     |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 本番 healthz / current | 200、`commit=4e295a1112c9c3549c905df27c3b08cbe52886c5`、`environment=production`、`db.ok=true`、`auth.status=ready`（mode=access、usersActive=5）                                   |
| 本番 unit              | `mirai-sf-prod-api` active、`NRestarts=0`、起動 2026-12-09 07:33:24                                                                                                                 |
| 本番の機械受入         | `pnpm ops:prod:acceptance 4e295a1112c9c3549c905df27c3b08cbe52886c5 --wait-healthcheck 360` = **14/14 PASS**（DB: `app_user=5` / `audit_log=115` / `request=13` / migration `0017`） |
| 本番と main の差       | 0（配備時点）                                                                                                                                                                       |
| Staging                | `4e295a1112c9c3549c905df27c3b08cbe52886c5`（autofollow で追従）                                                                                                                     |
| 追加運用               | 監査ログの日次アーカイブ（03:40 / 03:50）、SLO 月次評価（毎月 1 日 08:00）、受入の `--wait-healthcheck`、索引鮮度の CI チェック                                                     |
| 業務受入               | **現行 `4e295a1112c9c3549c905df27c3b08cbe52886c5` では未実施**（`74-business-acceptance-checklist`。人間の OTP が必要）                                                             |
| 初回自動実行           | secops 06:39 / public-endpoint 06:45 / digest 07:01 / SLO 07:30 すべて成功                                                                                                          |

### 2-0-h5. 履歴（2026-12-09 02:30 JST 時点。本番は `913ecb3e`）

バッチ6（`83`）の配備として main `913ecb3e333c55e190566d7fef3579cd810c4ee0` を本番へ配備した。

| 項目                   | 現在値（2026-12-09 02:30 実測）                                                                                                                              |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 本番 healthz / current | 200、`commit=913ecb3e333c55e190566d7fef3579cd810c4ee0`、`environment=production`、`db.ok=true`、`auth.status=ready`（mode=access、usersActive=5）            |
| 本番 unit              | `mirai-sf-prod-api` active、`NRestarts=0`、起動 2026-12-09 03:01:16                                                                                          |
| 本番の機械受入         | `pnpm ops:prod:acceptance 913ecb3e333c55e190566d7fef3579cd810c4ee0` = **14/14 PASS**（DB: `app_user=5` / `audit_log=115` / `request=13` / migration `0017`） |
| 本番と main の差       | 0（配備時点）                                                                                                                                                |
| Staging                | `913ecb3e333c55e190566d7fef3579cd810c4ee0`（autofollow で追従）                                                                                              |
| 追加運用               | Staging tunnel unit に OnFailure、メール通知の SMTP E2E、SLO 月間判定（30日未満は insufficient）、監査アーカイブの本番実行                                   |
| 業務受入               | **現行 `913ecb3e333c55e190566d7fef3579cd810c4ee0` では未実施**（`74-business-acceptance-checklist`。人間の OTP が必要）                                      |
| 運用実測               | 可用性 312/312（100%）、RTO systemd 実行 40 秒、オフサイト復元 OK、監査アーカイブ 115 行                                                                     |

### 2-0-h6. 履歴（2026-12-08 21:00 JST 時点。本番は `fc00398f`）

バッチ5（`79`）の配備として main `fc00398f1765e28334a518c9eb083a59b253e8ad` を本番へ配備した。

| 項目                   | 現在値（2026-12-08 21:00 実測）                                                                                                                              |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 本番 healthz / current | 200、`commit=fc00398f1765e28334a518c9eb083a59b253e8ad`、`environment=production`、`db.ok=true`、`auth.status=ready`（mode=access、usersActive=5）            |
| 本番 unit              | `mirai-sf-prod-api` active、`NRestarts=0`、起動 2026-12-08 20:59:34                                                                                          |
| 本番の機械受入         | `pnpm ops:prod:acceptance fc00398f1765e28334a518c9eb083a59b253e8ad` = **14/14 PASS**（DB: `app_user=5` / `audit_log=115` / `request=13` / migration `0017`） |
| 本番と main の差       | 0（配備時点）                                                                                                                                                |
| Staging                | `fc00398f1765e28334a518c9eb083a59b253e8ad`（autofollow で追従）                                                                                              |
| 追加運用               | RTO 訓練の週次 timer（日曜 05:30）、ドキュメント索引の生成/鮮度チェック、notify.env 雛形、24h 運用レポート集計                                               |
| 業務受入               | **現行 `fc00398f1765e28334a518c9eb083a59b253e8ad` では未実施**（`74-business-acceptance-checklist`。人間の OTP が必要）                                      |
| 運用実測               | 可用性 239/239（100%）、public-endpoint 実削除 1 件、RTO 訓練 41.54 秒、失敗 unit 0                                                                          |

### 2-0-h7. 履歴（2026-12-08 20:09 JST 時点。本番は `6dd7ae96`）

バッチ4（`76`）の配備として main `6dd7ae96da39814f0ff58ec3832d692258b0b69f` を本番へ配備した。

| 項目                   | 現在値（2026-12-08 19:30〜20:09 実測）                                                                                                                                           |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 本番 healthz / current | 200、`commit=6dd7ae96da39814f0ff58ec3832d692258b0b69f`、`environment=production`、`db.ok=true`、`auth.status=ready`（mode=access、usersActive=5）                                |
| 本番 unit              | `mirai-sf-prod-api` active、`NRestarts=0`、起動 2026-12-08 19:28:34                                                                                                              |
| 本番の機械受入         | `pnpm ops:prod:acceptance 6dd7ae96da39814f0ff58ec3832d692258b0b69f` = **14/14 PASS**（DB: `app_user=5` / `audit_log=115` / `request=13` / migration `0017`）                     |
| 本番と main の差       | 配備時点は 0。2026-12-08 20:09 時点は 1 commit（文書のみ: `6dd7ae96` → `e7048713`）。コード差分 0                                                                                |
| Staging                | `6dd7ae96da39814f0ff58ec3832d692258b0b69f`（autofollow が 19:30 に配備）                                                                                                         |
| 運用の変更             | RTO 訓練の SIGPIPE 修正、通知チェーン E2E と通知テストコマンド、public-endpoint 月次保持（24か月）、SLO 保持の実削除確認、ドキュメント索引、受入チェックリスト、門禁申請ドラフト |
| 業務受入               | **現行 `6dd7ae96da39814f0ff58ec3832d692258b0b69f` では未実施**（`61` のシート、`74-business-acceptance-checklist`。人間の OTP が必要）                                           |
| 運用実測               | 可用性 225/225（100%）、RTO 訓練 `result=ok` 38.781 秒、失敗 unit 0                                                                                                              |

- main `e7048713` は文書のみ 4 ファイル / +124 −6（README・`26`・`76`・`docs/production/README.md`。2026-12-08 19:57 JST の commit）。本番 `6dd7ae96` とのコード差分は 0。`73` §4 の方針（docs-only 差分は配備しない）により、本番は `6dd7ae96` のまま。

### 2-0-h8. 履歴（2026-12-08 17:40 JST 時点。本番は `a02e1ec5`）

バッチ3（`73`）の配備として main `a02e1ec50bdadb3bc05709a53b1f66164f0e6f84` を本番へ配備した。

| 項目                                | 現在値（2026-12-08 17:40 実測）                                                                                                                              |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 本番 healthz / current              | 200、`commit=a02e1ec50bdadb3bc05709a53b1f66164f0e6f84`、`environment=production`、`db.ok=true`、`auth.status=ready`（mode=access、usersActive=5）            |
| 本番 unit                           | `mirai-sf-prod-api` active、`NRestarts=0`、起動 2026-12-08 17:38:34                                                                                          |
| 本番の機械受入                      | `pnpm ops:prod:acceptance a02e1ec50bdadb3bc05709a53b1f66164f0e6f84` = **14/14 PASS**（DB: `app_user=5` / `audit_log=115` / `request=13` / migration `0017`） |
| 本番と main の差                    | 0（配備時点）                                                                                                                                                |
| Staging                             | `a02e1ec50bdadb3bc05709a53b1f66164f0e6f84`（autofollow で追従）                                                                                              |
| 追加運用                            | 外部外形監視（毎日 06:45）を有効化。SLO 日次レポート（07:30・保持 90 日）、メール通知の実装（宛先未設定）                                                    |
| 業務受入                            | **現行 `a02e1ec50bdadb3bc05709a53b1f66164f0e6f84` では未実施**（`61` のシート。人間の OTP が必要）                                                           |
| 運用実測（2026-12-08 00:20〜17:45） | 可用性 **203/203**（100%）、インシデント演習（Staging）成功、復元訓練 Staging/本番とも OK、SLO 保持・外形監視・メール通知を実装                              |

### 2-0-h9. 履歴（2026-12-08 07:42 JST 時点。本番は `42a079ca`）

バッチ2（`70`）の S10 として main `42a079ca74495b6ae4019971874bcc503e2dec2a` を本番へ配備した。

| 項目                   | 現在値（2026-12-08 07:42 実測）                                                                                                                                  |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 本番 healthz / current | 200、`commit=42a079ca74495b6ae4019971874bcc503e2dec2a`、`environment=production`、`db.ok=true`、`auth.status=ready`（mode=access、usersActive=5）                |
| 本番 unit              | `mirai-sf-prod-api` active、`NRestarts=0`、起動 2026-12-08 07:41:48                                                                                              |
| 本番の機械受入         | `pnpm ops:prod:acceptance 42a079ca74495b6ae4019971874bcc503e2dec2a` = **14/14 PASS**（DB: `app_user=5` / `audit_log=115` / `request=13` / migration `0017`）     |
| 本番と main の差       | 0（配備時点）                                                                                                                                                    |
| Staging                | `42a079ca74495b6ae4019971874bcc503e2dec2a`（autofollow が 2026-12-08 07:40 に配備）                                                                              |
| 追加運用               | SLO 日次レポート（07:30）、再起動監視（NRestarts/開始時刻）、health-snapshot（5分）、alerts-digest（07:00）、本番日次保守（08:35）。通知は宛先未設定のため未送信 |
| 業務受入               | **現行 `42a079ca74495b6ae4019971874bcc503e2dec2a` では未実施**（`61` のシート。人間の OTP が必要）                                                               |
| ロールバック           | 本番 42a079ca → 18d6dd99 → 42a079ca（各段 healthz OK、2026-12-08 07:41）                                                                                         |

### 2-0-h10. 履歴（2026-12-08 00:20 JST 時点。本番は `a65b1d65`）

2026-12-07 のハードニング10ステップ（`62`・`64`）の S10 として、main `a65b1d6508f09dfcbf61efef2869dc83a9072036` を本番へ配備した。

| 項目                   | 現在値（2026-12-08 00:17 実測）                                                                                                                              |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 本番 healthz / current | 200、`commit=a65b1d6508f09dfcbf61efef2869dc83a9072036`、`environment=production`、`db.ok=true`、`auth.status=ready`（mode=access、usersActive=5）            |
| 本番 unit              | `mirai-sf-prod-api` active、`NRestarts=0`、起動 2026-12-08 00:13:58                                                                                          |
| 本番の機械受入         | `pnpm ops:prod:acceptance a65b1d6508f09dfcbf61efef2869dc83a9072036` = **14/14 PASS**（DB: `app_user=5` / `audit_log=115` / `request=13` / migration `0017`） |
| 公開リリース           | 未認証 302 → Cloudflare Access（本記録では外部 URL を叩いていないため未確認）                                                                                |
| 本番と main の差       | 0（配備時点）                                                                                                                                                |
| Staging                | `a65b1d6508f09dfcbf61efef2869dc83a9072036`（autofollow で追従）                                                                                              |
| 業務受入               | **現行 `a65b1d6508f09dfcbf61efef2869dc83a9072036` では未実施**（`61` のシート。人間の OTP が必要）                                                           |
| 運用の追加             | 5 分の可用性スナップショット、日次アラートダイジェスト（07:00）、本番日次保守（08:35）を有効化                                                               |
| 既知の残リスク         | `Restart=always` の API/tunnel は `OnFailure` が発火しない（`NRestarts` 監視は次バッチ）、通知先は未決定                                                     |

- 下の 2026-11-19 以前の表は**履歴**である（当時の実測）。現在値はこの表を使う。

### 2-1. 履歴（2026-11-19 19:05 更新。本番は `80db562a`）

- **2026-11-19 19:03 の配備（現在値）**: 本番は `80db562a704cee6e2c4371a16a38a48ccfce2afd`（#208 の worker 修正を含む）で稼働中である（`56`）。下の 15:28 の表は当時の実測であり、**現在値は次の表を正とする**。

  | 項目                     | 現在値（2026-11-19 19:03 実測）                                                                                                                                                              |
  | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | 本番 healthz / current   | 200、`commit=80db562a704cee6e2c4371a16a38a48ccfce2afd`、`environment=production`、`db.ok=true`、`auth.status=ready`（mode=access）、`current` → 同 SHA の release                            |
  | 本番 unit                | `mirai-sf-prod-api` は active（running）、`NRestarts=0`、`Result=success`、起動 2026-11-19 19:03:22                                                                                          |
  | 本番の機械受入           | `pnpm ops:prod:acceptance 80db562a…` が **14/14 PASS**（DB: `app_user=3` / `audit_log=94` / `request=10` / `session=16` / `migration=0017_mirai_directory.sql`）。起動以降の 5xx 0           |
  | 本番の定期ヘルスチェック | `mirai-sf-prod-healthcheck` は `Result=success` / `ExecMainStatus=0`（19:03 に手動実行）。healthCommit 一致・auth ready・警告なし                                                            |
  | 公開リリース             | 未認証で `https://sf-prod.mirai-dx-platform.com/` へアクセスすると **302 → Cloudflare Access**（19:05 実測）。`80db562a` での OTP 2 役の業務受入は 19:27〜19:28 に **5/5 PASS**（`56` §5-2） |
  | 本改訂の基準 SHA（main） | `80db562a704cee6e2c4371a16a38a48ccfce2afd`（PR #213 のマージ後）。push CI run `44499621844` が success（`quality` / `e2e` / `docker`）                                                       |
  | 本番と main の差         | 0（配備時点）                                                                                                                                                                                |
  | 配備承認                 | 2026-11-19 の所有者の選択「**2**」（本番へ最新 main を配備して本番リリースにする）による。対象 `80db562a`。記録は `56` §1                                                                    |
  | 業務受入                 | `b8b9427f` では 15:49〜15:51 に OTP 2 役で 5/5 PASS（`55` §5-2）。`80db562a` でも 19:27〜19:28 に **5/5 PASS**（`56` §5-2、作った 3 件は取消済み）                                           |
  | 配備後の観察             | 19:03:22〜20:03:22 の 1 時間で healthcheck **13/13 OK**（失敗 0）、起動以降 **5xx 0**、`NRestarts=0`。定時バックアップ 19:29:52 成功（168,975 B・R2 OK）                                     |

- **2026-11-19 15:28 の配備（当時の実測）**: 本番は `b8b9427f1f33231449ac309ae599165f5d6d3ecb`（実 runner の verifying 修正 #205 を含む）で稼働した（`55`）。下の 09:24 の表は当時の実測である。

  | 項目                     | 現在値（2026-11-19 15:30 実測）                                                                                                                                                              |
  | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | 本番 healthz / current   | 200、`commit=b8b9427f1f33231449ac309ae599165f5d6d3ecb`、`environment=production`、`db.ok=true`、`auth.status=ready`（mode=access、usersActive=2）、`current` → 同 SHA の release             |
  | 本番 unit                | `mirai-sf-prod-api` は active（running）、MainPID 1996661、NRestarts 0、Result=success、起動 2026-11-19 15:28:38                                                                             |
  | 本番の機械受入           | `pnpm ops:prod:acceptance b8b9427f…` が **14/14 PASS**（DB: `app_user=3` / `audit_log=78` / `request=7` / `session=14` / `migration=0017_mirai_directory.sql`）。起動以降の 5xx 0            |
  | 本番の定期ヘルスチェック | `mirai-sf-prod-healthcheck` は `Result=success` / `ExecMainStatus=0`（15:28 に手動実行）。healthCommit 一致・auth ready・警告なし                                                            |
  | 公開リリース             | 未認証で `https://sf-prod.mirai-dx-platform.com/` へアクセスすると **302 → Cloudflare Access**（15:30 実測）。`b8b9427f` での OTP 2 役の業務受入は 15:49〜15:51 に **5/5 PASS**（`55` §5-2） |
  | 配備後の観察             | 配備 15:28:38 〜 16:28:38 の 1 時間で healthcheck **13/13 OK**（失敗 0）、起動以降 **5xx 0**、`NRestarts=0`。定時バックアップ 15:49:49 成功（165,508 B）                                     |
  | 本改訂の基準 SHA（main） | `b8b9427f1f33231449ac309ae599165f5d6d3ecb`（PR #206 のマージ後）。push CI run `44468540311` が success（`quality` / `e2e` / `docker`）                                                       |
  | 本番と main の差         | 0（配備時点）。以後の文書 commit は本番に未配備（コード差分なし）                                                                                                                            |
  | 配備承認                 | 2026-11-19 の所有者の選択「**2 → 1**」の 1（本番へ最新 main を配備する）による。対象 `b8b9427f`。記録は `55` §1                                                                              |
  | 業務受入                 | `5700fa76` では 2026-11-19 10:11〜10:13 に OTP 2 役で **5/5 PASS**（`52` §5-2）。`b8b9427f` でも 15:49〜15:51 に **5/5 PASS**（`55` §5-2、作った 3 件は取消済み）                            |
  | Staging                  | `b8b9427f1f33231449ac309ae599165f5d6d3ecb`（autofollow が 2026-11-19 15:22:37 に配備）                                                                                                       |

- **2026-11-19 09:24 の配備（現在値）**: 本番は `5700fa76bb957da14fff88bbc0947f6d77819ace`（F-1・F-2・C1・C2・F-3 の修正版）で稼働中である（`52`）。下の 2026-11-13・11-18 の表は当時の実測であり、**現在値は次の表を正とする**。

  | 項目                     | 現在値（2026-11-19 09:26 実測）                                                                                                                                                                                        |
  | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | 本番 healthz / current   | 200、`commit=5700fa76bb957da14fff88bbc0947f6d77819ace`、`environment=production`、`db.ok=true`、`auth.status=ready`（mode=access、usersActive=2）、`current` → 同 SHA の release                                       |
  | 本番 unit                | `mirai-sf-prod-api` は active（running）、MainPID 2939578、NRestarts 0、Result=success、起動 2026-11-19 09:24:17。`mirai-sf-prod-tunnel` も active                                                                     |
  | 本番の機械受入           | `pnpm ops:prod:acceptance 5700fa76…` が **14/14 PASS**（DB: `app_user=3` / `audit_log=62` / `request=4` / `session=12` / `migration=0017_mirai_directory.sql`）。起動以降の 5xx 0                                      |
  | 本番の定期ヘルスチェック | `mirai-sf-prod-healthcheck` は `Result=success` / `ExecMainStatus=0`（09:24 に手動実行）。healthCommit 一致・auth ready・警告なし                                                                                      |
  | 業務受入                 | 2026-11-19 10:11〜10:13 に OTP 2 役（承認者・利用者）で本番スモーク **5/5 PASS**（受付・承認・注文書 `order_version=1`・利用者の承認拒否 409・監査連鎖・ログアウト）。作った依頼 3 件は理由付きで取消済み（`52` §5-2） |
  | 公開リリース             | 未認証で `https://sf-prod.mirai-dx-platform.com/` へアクセスすると **302 → Cloudflare Access**（09:26 実測）。`5700fa76` での OTP ログイン後の業務受入は未実施                                                         |
  | 本改訂の基準 SHA（main） | `5700fa76bb957da14fff88bbc0947f6d77819ace`（PR #197 のマージ後）。push CI run `44422424052` が success（`quality` / `e2e` / `docker`）                                                                                 |
  | 本番と main の差         | 0（配備時点）。以後の文書 commit は本番に未配備（コード差分なし）                                                                                                                                                      |
  | 配備承認                 | 2026-11-19 09:23 の所有者の指示「続けて対応してください」を受けて `5700fa76` を配備（`52` §1）。**番号選択ではない形式のため、承認の根拠と対象 SHA を `52` §1 に明記している**                                         |
  | Staging                  | `5700fa76bb957da14fff88bbc0947f6d77819ace`。`/healthz` 200・`db.ok=true`・`environment=staging`・auth ready・usersActive=2（autofollow が 2026-11-19 00:00:51Z に配備）                                                |

- **2026-11-13 21:39 の配備（現在値）**: 本番は `17c91f4311bba16a7225db8719935790bb1e81ba`（P0・P1 修正版）で稼働中である（`40`）。下の 19:22 の表は当時の実測であり、**現在値は次の表を正とする**。

  | 項目                     | 現在値（2026-11-13 21:40 実測）                                                                                                                                                  |
  | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | 本番 healthz / current   | 200、`commit=17c91f4311bba16a7225db8719935790bb1e81ba`、`environment=production`、`db.ok=true`、`auth.status=ready`（mode=access、usersActive=3）、`current` → 同 SHA の release |
  | 本番 unit                | `mirai-sf-prod-api` は active（running）、MainPID 108526、NRestarts 0、Result=success、起動 2026-11-13 21:39:16。`mirai-sf-prod-tunnel` も active                                |
  | 本番の機械受入           | `pnpm ops:prod:acceptance 17c91f43…` が **14/14 PASS**（exit 0）。DB: `app_user=3` / `audit_log=15` / `request=0` / `session=7` / `migration=0017_mirai_directory.sql`           |
  | 本番の定期ヘルスチェック | `healthcheck OK`（21:39 に手動で 1 回実行）。警告 0（commit が main と一致）                                                                                                     |
  | main                     | `17c91f4311bba16a7225db8719935790bb1e81ba`。push CI run `43424526779` が success（`quality` / `e2e` / `docker`）                                                                 |
  | 本番と main の差         | **0**（`40` のマージ前）。`40` のマージで main が文書 1 commit 進む                                                                                                              |
  | 配備後の観察             | 起動後 NRestarts 0、5xx 0（機械受入）。1 時間の継続観察と人の業務受入は未実施（`40` §7）                                                                                         |

- **2026-11-13 19:03 の追記（当時の現在値）**: 本番は `c687363d72869cdbc884a8942ba9642dc125d658` へ同期済みだった（`39`）。下の表の「797f8a06」は 16:47〜18:33 時点の実測である。

  | 項目                     | 現在値（2026-11-13 19:22 実測）                                                                                                                                                  |
  | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | 本番 healthz / current   | 200、`commit=c687363d72869cdbc884a8942ba9642dc125d658`、`environment=production`、`db.ok=true`、`auth.status=ready`（mode=access、usersActive=3）、`current` → 同 SHA の release |
  | 本番 unit                | `mirai-sf-prod-api` は active（running）、MainPID 2729381、NRestarts 0、Result=success、起動 2026-11-13 19:03:04。`mirai-sf-prod-tunnel` も active                               |
  | 本番の機械受入           | `pnpm ops:prod:acceptance c687363d…` が **14/14 PASS**（exit 0、19:22:08）。DB: `app_user=3` / `audit_log=15` / `request=0` / `session=7` / `migration=0017_mirai_directory.sql` |
  | 本番の定期ヘルスチェック | `healthcheck OK`（19:22 に手動で 1 回実行）。警告 0（commit が main と一致）                                                                                                     |
  | main                     | `c687363d72869cdbc884a8942ba9642dc125d658`。push CI run `43404431165` が success（`quality` / `e2e` / `docker`）                                                                 |
  | 本番と main の差         | **0**（`39` のマージ前）。`39` のマージで main が文書 1 commit 進む                                                                                                              |
  | 配備後の観察             | 起動後 NRestarts 0。1 時間の継続観察と人の業務受入は未実施（`39` §6）                                                                                                            |

| 項目                           | 実測値                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | 実測日時                                   |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| 内部 production インスタンス   | `/healthz` が `200`、`commit=0fed44beef28c000324219c408544603e6e2432d`、`environment=production`、`db.ok=true`、`auth.status=ready`（mode=access、**usersActive=2**）、`current` → `releases/0fed44beef28c000324219c408544603e6e2432d`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | 2026-11-18 14:29 JST（`curl`・`readlink`） |
| 本番の unit                    | `mirai-sf-prod-api` / `mirai-sf-prod-tunnel` は active（running）。API は MainPID 1103164・NRestarts 0・Result=success・起動 2026-11-18 14:27:39                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | 2026-11-18 14:29 JST（`systemctl show`）   |
| 本番の機械受入                 | `pnpm ops:prod:acceptance 0fed44be…` が **14/14 PASS**（DB: `app_user=3`（有効 2）/ `audit_log=33` / `request=1` / `session=8` / `migration=0017_mirai_directory.sql`）。起動以降の 5xx 0                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | 2026-11-18 14:28 JST（Lead の実測）        |
| 本番の定期ヘルスチェック       | `mirai-sf-prod-healthcheck` は `healthcheck OK`（`Result=success` / `ExecMainStatus=0`）。「origin/main と一致: 0fed44be…」                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | 2026-11-18 14:28 JST（`journalctl`）       |
| 公開リリース                   | 未認証で `https://sf-prod.mirai-dx-platform.com/` へアクセスすると **302 → Cloudflare Access**。**OTP ログイン（JWT 検証を通った画面の表示）は未確認**（`docs/deployment.md`、`docs/production/18-verification-20261106.md`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | 2026-11-13 16:50 JST                       |
| 本改訂の基準 SHA（main）       | `0fed44beef28c000324219c408544603e6e2432d`（PR #185 のマージ後）。push CI run `44238109278` が success（`quality` / `e2e` / `docker`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | 2026-11-18 14:20 JST（`git` / `gh`）       |
| 本番と main の差               | **差なし**（`current` = main `0fed44be`）。healthcheck「origin/main と一致」                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | 2026-11-18 14:29 JST                       |
| リリース対象（配備承認の対象） | 2026-11-18 14:27 に `0fed44be` を配備済み（`50`）。**未配備の対象は無い**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | 2026-11-18 14:35 JST                       |
| 配備の前提（読み取りのみ）     | `ops:prod:release --dry-run 5227b080…` が exit 0（exact-main CI ゲート確認済み・未適用 migration なし）、`ops:prod:rollback --dry-run ab771376…` が exit 0、`ops:prod:offsite-status --count 2` が OK（最新 `mirai_sf_prod-20261113T063226Z`、157,141B、R2 あり）。Lead の実測。対象 SHA が変わったら取り直す                                                                                                                                                                                                                                                                                                                                                                                                                                                          | 2026-11-13 15:49 JST                       |
| 直近に配備した差分（参考）     | `ab771376..797f8a06` = **4 commit**。50 ファイル（+8,052 / −798）、`src/` 9 ファイル。**migration の追加は 1 件**（`db/migrations/0017_mirai_directory.sql`、追加のみ）。内容は `35`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | 2026-11-13 16:47 JST                       |
| Staging                        | `bb7c2426a099f56590de3c75458d431f2ab94380`。`/healthz` 200・`db.ok=true`・`environment=staging`・`auth.status=ready`・**usersActive=2**。autofollow がこの SHA を配備した時刻は未確認                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | 2026-11-18 11:17 JST（`curl`）             |
| 配備承認                       | 2026-11-18 14:20 に所有者がチャットの番号選択「1」で `0fed44be` の配備を承認（`src/web/public/station.js` を含むため再確認）。記録は `50` §1                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | 2026-11-18 14:20 JST                       |
| 業務受入                       | **実施済み（2026-11-18 12:50〜13:13）・合格（条件付き）**。承認者 `kensan1969@gmail.com`（approver）と利用者 `kenaritou@yahoo.co.jp`（requester）の 2 名。`REQ-2026-0001` が受付→内容確認中→承認待ち→承認済み（決定色 黄・`order_version=1`）。未実施は注文書の画面確認・自己承認拒否の本番再操作・CSV 画面・承認者のログアウト（`49` §4・§6）                                                                                                                                                                                                                                                                                                                                                                                                                         | 2026-11-18 13:20 JST                       |
| 品質状態                       | **実行状況（TC・不具合・門禁）は品質工作台を正とする**（`prj_mw8amy8n_026d34a4`）。不具合 11 件はすべて `closed`。レポート v6 `doc_mwlpaiy1_29f7d42a`（6,404 文字・判定「リリース可（条件付き）」）。release 門禁 `gate_mwlpbb00_2be675f6`（main / 本番 `0fed44be`）は **2026-11-18 14:54:38 に所有者が承認**（`status=approved`）。v6 の条件 4 点（注文書の確定版・拒否時の演出・CSV・承認者ログアウト・利用者の自己承認拒否）は **15:19〜15:39 に本番で実施して達成**（`49` §8）。F-2/F-6/F-8 は未修正で受容判断が未了（`47` §5）。**2026-11-19 11:23 に main / 本番 `5700fa76` の release 門禁 `gate_mwmxe1zo_3d1e8312` を申請し、11:45:12 に所有者が画面で承認（`status=approved` / `decision=approve`）**。根拠レポートは `doc_mwmxdbef_4cda2931`「v7」v2（`53`） | 2026-11-19 11:48 JST                       |

- **（2026-11-18 時点の履歴）直近の配備は 2026-11-18 11:18 に完了した（対象 `bb7c2426`。`46`）。** 当時、本番と main は一致していた。次に配備する場合は、`<現行 SHA>..<配備対象 SHA>` の差分を確認し、`src/` を含むなら配備前に所有者の承認を取る（2026-11-13 の条件付き承認と同じ扱い）。**2026-11-13 19:03 に `c687363d` へ同期済みである（差分は文書 5・テスト 1 のみ。`39`）。** **2026-11-13 21:39 に `17c91f43` へ配備した（`src/` を含むため、21:33 の番号選択「1」で再確認。`40`）。**
- **2026-11-19 09:24 に main `5700fa76` を配備した（`52`）。** F-1・F-2（`4d85c551`）・C1・C2（`ef629eb8`）・F-3（`5700fa76`）を含む。本番は `5700fa76` で稼働中、機械受入 14/14 PASS。**次の配備対象は未定**（以後の main。`src/` を含むなら配備前に所有者の承認を取る）。
- **2026-11-19 15:28 に main `b8b9427f` を配備した（`55`）。** 実 runner の verifying 修正（#205）を含む。本番は `b8b9427f` で稼働中、機械受入 14/14 PASS。**次の配備対象は未定**。
- **本番配備時に周知する挙動変更（C2-2・2026-11-19）**: 「公開承認待ち → 完了」は、①指名された承認者だけが実行でき、②配備済みで健康・スモーク確認済みの成果物（`job → release` が `merged`・`deployed_at` あり・`health`/`smoke` が true・`rolled_back_at` なし）との紐付けが必須になった。**開発ラインの配備記録を作らない経路では「完了」にできない**（409 `ERR-202`・監査 `request.transition_denied` の `diff.reason='artifact_unlinked'`）。設計どおりの fail-closed で、回避するには開発ラインで job → release の配備記録を作る。詳細は `51` §6・`docs/limitations.md` W-06。

未確認事項は次のとおりである。

- 本番の配備承認を記録した文書の有無。2026-11-05 の委任記録（`11`）は確認しているが、`2d0766b0` の配備を承認した記録は確認していない。
- 業務受入の実施状況。現行 SHA では未実施（2026-11-18 の実施記録は §3・`49`）。人間 OTP を伴う作業のため、エージェントだけでは確認できない。
- （2026-11-13 時点の記録）品質工作台の未実施項目（`TC-CATALOG-01` の期待値更新、レポート v6 の発行、現行 SHA の release 門禁の再申請）。2026-11-13 22:07 に不具合 7 件を `verify`（待验证）へ更新したが、上記 3 つは正規の更新口（UI/REST/QA ツール）が無いため未実施である（`41` §2）。

実測済みで、未確認ではないもの:

- 本番の現行 SHA は `6dd7ae96` である（2026-12-08 20:09 JST 実測。2026-12-08 19:28:34 配備）。

## 3. 承認の記録

| 日付                    | 内容                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 2026-11-05              | 所有者が「CTO に全権委譲」を記録した（`docs/production/11-production-release-20261105.md`）。この委任に基づき Lead（AI）が `07613ce` を配備し、技術受入を実施した。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 2026-11-05              | 同記録のとおり、人間 OTP 後の別人 2 名による**業務受入は未実施**である。`11` は技術受入の記録であって、業務受入の代替ではない。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 2026-11-09              | リリース対象 SHA（`e9d09787`）の配備承認は**未取得**。承認が得られるまで配備しない（`24` の前提条件 1）。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 2026-11-09（決定）      | **品質門禁の承認者は所有者本人のみ**とする（下記）。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 2026-11-09 16:12        | 所有者が品質門禁 3 件（要件分析レビュー 2・テストケースレビュー 1）を**承認**した（品質工作台の門禁、decision=approve、同日 16:12 JST。根拠は同日のセッション指示）。**API に承認者項目が無く AI が代行したため、所有者の追認記録が必要。**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 2026-11-09 20:56        | 上記 3 件の所有者追認を品質工作台の会議録 `min_mw97gsej_98e1365f` に記録した。承認は所有者の決定であり、AI は操作を代行した（自己承認ではない）。署名は所有者が後日記入する。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 2026-11-10 19:22        | 所有者が release 門禁 `gate_mwaimwjg_199ab1ff`（Software-Factory リリースゲート、main `43e07081`）を**承認**した（品質工作台、decision=approve、19:22:48 JST）。根拠はレポート v5（`doc_mw8ey304_e6321b7d`）と残P0 4件の部分被覆受容（`min_mwaillx9_8259c3e6`）。留保: 本承認は残リスクを受容したリリース可の判断であり、配備承認（`30`）・業務受入は未了。ゲート API に承認者欄が無いため、会議録 `min_mwajn4gs_e854fe46`（19:24:58 JST）と本行を承認の耐久記録とする。署名は所有者が後日記入する。                                                                                                                                                                                                                                                                                                                                                         |
| 2026-11-10 20:41        | 所有者が main `43e07081` の本番配備を**承認**した（チャットの数字選択 1）。差分は `2d0766b0..43e07081`（49 commit / 70 files / +8,434 −276 / src 7 / migration なし）。20:41:57 JST に配備完了（healthz commit=43e07081、current → releases/43e07081）。機械受入は **14/14 PASS**（healthz 200・readyz 200・auth=ready・5xx 0・R2 一致）。配備前バックアップ `mirai_sf_prod-20261110T114143Z`（137,767B、R2 あり）。会議録 `min_mwamgttl_6e896670`（20:44:03 JST）と本行を承認の耐久記録とする。人的受入（P4）は未実施。                                                                                                                                                                                                                                                                                                                                     |
| 2026-11-11 08:16        | 所有者が PR #163（文字化け修正、`19eb80b1`）について「CI 緑後にマージし、本番配備まで実施する」を選択（本番配備の承認）。2026-11-11 08:57:09 に配備完了（healthz commit=19eb80b1、current → releases/19eb80b1）。機械受入は 14/14 PASS。配備前バックアップ `mirai_sf_prod-20261110T235655Z`（138,849B、R2 あり）。詳細は `32`。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 2026-11-11 16:11        | 所有者が main `ab771376` の本番配備を**承認**した（チャットの数字選択 1）。差分は `19eb80b1..ab771376`（5 commit / 13 files / +811 −30 / src 4 / migration なし）。16:11:19 JST に配備完了（healthz commit=ab771376、current → releases/ab771376）。機械受入は **14/14 PASS**。配備前バックアップ `mirai_sf_prod-20261111T071105Z`（138,849B、R2 あり）。内容: 確認・承認画面と右端パネル（D-01/D-21 第1弾、#165）、Access ログアウトのアプリドメイン化（#167）、パネル文言の修正（#168）、unit テスト（#166）、配備記録（#164）。                                                                                                                                                                                                                                                                                                                           |
| 2026-11-11 21:46        | 所有者が main `797f8a06` の本番配備と Mirai-Info の同期を**承認**した（チャットの数字選択 1。21:46〜21:47 JST）。差分は `ab771376..797f8a06`（4 commit / 50 files / +8,052 −798 / src 9 / migration は `0017_mirai_directory.sql` の追加 1 件）。21:47:19 JST に切替（healthz commit=797f8a06、current → releases/797f8a06）。機械受入は **14/14 PASS**。配備前バックアップ `mirai_sf_prod-20261111T124702Z`（139,010B、R2 あり）。配備・同期・受入の実測は `35`。**本行は 2026-11-13 に追記した。** 配備当日は配備と受入を `35` に記録したが、承認の記録は `35` にも本書にも無く、反映が漏れていた。承認の日時と内容は Lead の伝達に基づく（品質工作台の会議録の有無は未確認）。                                                                                                                                                                            |
| 2026-11-12 05:30        | 品質工作台の子 iteration `ITER-2026-002`（`prj_mwc64sz2_cdb664eb`、「Mirai-Info 部署・社員名整合 2026-11-11（797f8a06）」）の門禁 3 件が **approved**（decision=approve）と記録されている: testcase-review `gate_mwc6dkwa_20f27399`（05:30:27 JST）、report-review `gate_mwc6dkwu_9ed6279e`（05:30:29）、release `gate_mwc6dkx5_d5b58fc8`「リリースゲート（main 5227b080 / 本番 797f8a06 / 2026-11-11）」（05:30:32）。対象を Mirai-Info 整合に限定した、本番配備（2026-11-11 21:47）の後の事後の門禁である。**門禁に承認者の欄は無く、子 iteration に会議録も無い（0 件）ため、だれが承認の操作をしたかは本書では未確認。** レポート `doc_mwc6cnp9_45d58208` v1 は「リリース可（条件付き）」で、条件のうち親 TC-CATALOG-01 の期待値更新は未達（2026-11-13 実測）。詳細と留保は §4。**本行は 2026-11-13 に追記した**（品質工作台のデータを読み取りで確認）。 |
| 2026-11-13 15:50        | 所有者がチャットの数字選択「1, 2」で次の 2 点を**承認**した（15:50〜15:57 JST の間。Lead が受けた選択を、Lead の伝達に基づいて記載）。(1) リリース準備（本書の同期、ステーション画面の回帰 E2E の補強、QA の再評価、現行 SHA での release 門禁の再申請）。(2) 本番を最新 main へ揃える配備。**(2) の対象は、(1) の PR をマージして main の CI が success した後の SHA とする。`797f8a06` からの差分が文書・テスト以外へ広がった場合は、配備前に番号選択で再確認する（条件付き）。** 配備は本行の追記時点（2026-11-13 16:58 JST）で**未実施**。記録は `36`。                                                                                                                                                                                                                                                                                                  |
| 2026-11-13 19:03        | 本番を `c687363d72869cdbc884a8942ba9642dc125d658` へ**同期した**（上の 15:50 の承認 (2) の実施）。差分は `797f8a06..c687363d` = 文書 5 ファイル・E2E 1 ファイル（+1,338 / −61）のみで、`src/`・`db/`・`deploy/`・設定・依存・migration の変更はないため、再確認の条件には当てはまらない。実行は別セッションのエージェント（19:02:36 JST に `ops:prod:release`）。切替は 19:03:04、事前バックアップ `mirai_sf_prod-20261113T100249Z`（157,141B、R2 あり）。機械受入は **14/14 PASS**（19:22）。詳細と限界は `39`。                                                                                                                                                                                                                                                                                                                                            |
| 2026-11-13 21:33        | 所有者がチャットの番号選択「1」で、本番へ `17c91f43`（P0・P1 修正版）を配備することを**承認**した。15:50 の条件付き承認は「文書・テストのみ」が条件のため、`src/` を含む今回は番号選択で再確認した。配備対象の main push CI run `43424526779` は success（quality / e2e / docker）。本書と `40` を承認の耐久記録とする（品質門禁の承認ではない）。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 2026-11-13 21:39        | `17c91f43` の本番配備が**完了**した。差分 `c687363d..17c91f43` = 17 ファイル（+2,807 / −39、`src/` 3・テスト・文書、migration なし）。事前バックアップ `mirai_sf_prod-20261113T122816Z`（157,141B、sha256 `d5d99fb0…`、R2 あり）。切替は 21:39:16、healthz commit=17c91f43。機械受入は **14/14 PASS**（exit 0）。公開 URL は 302 → Access。詳細と限界は `40`。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 2026-11-18 11:02        | 所有者がチャットで「まずログインと認証について、当分は kensan1969@gmail.com を承認者、kenaritou@yahoo.co.jp を利用者 のみとする」と**指示**した（伏字の実値は本リポジトリの記録と本番 DB から補完）。AI が本番・Staging の利用者と役割を変更し、本番のアプリ許可メールを 2 件に揃えた（実施 `45`）。監査は `local-cli`（`role=system`・`diff.source=local-cli`）で、所有者本人の ID を騙らない。**OTP によるログイン成功の実測は未実施**。                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 2026-11-18 11:18        | 所有者の既存承認（2026-11-13 15:50・21:33）の範囲で、main `bb7c2426` を本番へ**配備**した（差分は文書のみ 4 ファイル）。healthz commit=bb7c2426、機械受入 **14/14 PASS**、healthcheck「origin/main と一致」。実施は `46`。**業務受入は未実施**。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 2026-11-18 12:50〜13:13 | 業務受入を**実施**した（承認者 1 名・利用者 1 名。OTP は各本人が入力）。`REQ-2026-0001` を作成し、受付→内容確認中（13:07:32）→承認待ち（13:07:56）→承認済み（13:13:18、決定色 黄・`order_version=1`）。監査のハッシュ連鎖 33 件 OK。誤操作 5 回は `not_allowed` で拒否。判定は**合格（条件付き）**で、注文書の画面確認・本番での自己承認拒否の再操作・CSV 画面・承認者のログアウトが未実施（`49`）。                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 2026-11-18 14:20        | 所有者がチャットの番号選択「1」で、本番へ `0fed44be`（F-3・F-1 の修正版）を配備することを**承認**した。`src/` を含むため再確認。配備は 14:27:39 に切替、healthz commit=0fed44be、機械受入 **14/14 PASS**、5xx 0。詳細は `50`。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 2026-11-18 14:54        | 所有者が品質工作台の画面で release 門禁 `gate_mwlpbb00_2be675f6`（「Software-Factory リリースゲート（main 0fed44be / 本番 0fed44be / 2026-11-18）」）を**承認**した（`status=approved`・`decision=approve`・`decidedAt=2026-11-18T05:54:38.878Z`）。根拠はレポート v6 `doc_mwlpaiy1_29f7d42a`（リリース可（条件付き））。**AI は承認操作をしていない。** 門禁 API に承認者の欄が無いため、本行と `47` §5 を承認の耐久記録とする。条件は未達のまま（`47` §5）。                                                                                                                                                                                                                                                                                                                                                                                               |
| 2026-11-18 15:19〜15:39 | レポート v6 の**条件 4 点を本番で実施し、達成**した（`0fed44be` 配備後）。A-1 注文書の確定版（`schema_version: "1.0"` / `order_version: 1`）、A-2 拒否時に成功演出なし（監査 `15:32:53 dev→received denied`・version 5 のまま）、A-3 監査 CSV（40 行・`REQ-2026-0001` 5 行）、A-4 ログアウト（`15:38:22`）、B 利用者では承認済みを選べない（`15:39:20 login_access / requester`）。受入の途中で `approved→dev`（15:30:48）が発生したが許可された遷移。記録は `49` §8。**F-2/F-6/F-8 は未修正**。                                                                                                                                                                                                                                                                                                                                                             |

| 2026-12-07 22:56 | 所有者が「CTO に全権委譲」と「本番構築を目指す・自動対応」を指示した（本セッションの依頼）。この委任に基づき、Lead が main `a65b1d65` を本番へ配備した（2026-12-08 00:13:58、機械受入 14/14）。記録は `64` §2。 |
| 2026-12-08 06:29 | 所有者がチャットの数字選択「**1**」（バッチ2をこのまま自動実行する）を選択した。この指示に基づき、Lead が main `42a079ca` を本番へ配備した（2026-12-08 07:39:24、機械受入 14/14、ロールバック演習 42a079ca→18d6dd99→42a079ca）。記録は `70` §1・§2。 |
| 2026-12-08 16:44 | 所有者がチャットの数字選択「**1**」（バッチ3をこのまま自動実行する）を選択した。この指示に基づき、Lead が main `a02e1ec50bdadb3bc05709a53b1f66164f0e6f84` を本番へ配備した（2026-12-08 17:38:35、機械受入 14/14）。記録は `73` §5。 |
| 2026-12-08 18:40 | 所有者がチャットの数字選択「**1**」（バッチ4をこのまま自動実行する）を選択した。この指示に基づき、Lead が main `6dd7ae96da39814f0ff58ec3832d692258b0b69f` を本番へ配備した（2026-12-08 19:28:35、機械受入 14/14）。記録は `76` §5。 |
| 2026-12-08 20:07 | 所有者がチャットの数字選択「**1**」（バッチ5をこのまま自動実行する）を選択した。この指示に基づき、Lead が main `fc00398f1765e28334a518c9eb083a59b253e8ad` を本番へ配備した（2026-12-08 20:59:32、機械受入 14/14）。記録は `79` §5。 |
| 2026-12-09 02:10 | 所有者がチャットの数字選択「**1**」（バッチ6をこのまま自動実行する）を選択した。この指示に基づき、Lead が main `913ecb3e333c55e190566d7fef3579cd810c4ee0` を本番へ配備した（2026-12-09 03:01:17、機械受入 14/14）。記録は `83` §6。 |
| 2026-12-09 05:59 | 所有者がチャットの数字選択「**1**」（バッチ7をこのまま自動実行する）を選択した。この指示に基づき、Lead が main `4e295a1112c9c3549c905df27c3b08cbe52886c5` を本番へ配備した（2026-12-09 07:33:25、機械受入 14/14）。記録は `87` §5。 |
| 2026-12-09 10:33 | 所有者が「**続けてください**」（バッチ8の続行）と指示した。この指示に基づき、Lead が main `bd9a011632c6005479aef63f9d22fc9b4f340a56` を本番へ配備した（2026-12-09 11:27:45、機械受入 14/14）。記録は `91` §4。 |
| 2026-12-09 13:33 | 所有者が数字選択「**1**」（バッチ9を自動実行）を選択した。この指示に基づき、Lead が main `36f22d8621edb94387f61ca2806b3ef514890762` を本番へ配備した（2026-12-09 14:23:01、機械受入 14/14）。記録は `95` §4。 |
| 2026-12-09 14:56 | 所有者が数字選択「**1**」（バッチ10を実行可能な範囲で続行）を選択した。この指示に基づき、Lead が main `2325d0f87d57a31de7a8bc67c63b34119e27e8f9` を本番へ配備した（2026-12-09 15:47:02、機械受入 14/14）。記録は `99` §7。 |
| 2026-12-09 17:01 | 所有者が数字選択「**1**」（バッチ11を実行可能な範囲で続行）を選択した。この指示に基づき、Lead が main `90e61fd6289c9c975e3f49dd05ef7d0b5bcc931a` を本番へ配備した（2026-12-09 17:55:00、機械受入 14/14）。記録は `103` §7。 |
承認者ルール（2026-11-09 所有者判断。詳細と文脈は `docs/agent-team/00-operations.md` §7）:

> 品質門禁（要件レビュー・テストケースレビュー・リリース・結項）の承認は所有者本人のみが行う。エージェントおよび他の担当者は承認しない。承認記録（日時・対象・承認者）を残し、記録が無い承認は無いものとして扱う。

- このルールは、品質工作台（dsh-qa）の門禁にも、本書が扱う配備承認にも適用する。エージェントの自己申告や PR のマージ操作を承認とみなさない。

## 4. 品質状態（2026-11-10、2026-11-13 追記）

- **2026-11-13 追記（事実のみ）**: 品質工作台のデータを読み取りで確認した（2026-11-13 18:29 JST。データの最終更新は同日 09:47）。親 project と子 iteration を区別して書く。
  - **親 project**（`prj_mw8amy8n_026d34a4`、PRJ-2026-002）: release 門禁 `gate_mwaimwjg_199ab1ff` の承認対象は main `43e07081` である。その後の `43e07081..5227b080` は **15 commit**（59 files、+8,975 −772、`src/` 12 ファイル、migration `0017` の追加 1 件）で、WebUI のステーション画面への全面置き換え（#170・#171）と Mirai-Info への整合（#172）を含む。**この範囲について、親 project の広い範囲の再評価と、現行 SHA を対象にした親の release 門禁の再申請は未了である**（2026-11-13 の承認 (1) の作業。§3）。QA レポート v5 の判定は NO-GO のままである。
  - **子 iteration**（`prj_mwc64sz2_cdb664eb`、`ITER-2026-002`「Mirai-Info 部署・社員名整合 2026-11-11（797f8a06）」。親は上の project）: 対象を Mirai-Info 整合に限定した門禁が 3 件あり、いずれも status=approved / decision=approve である（testcase-review `gate_mwc6dkwa_20f27399` 2026-11-12 05:30:27、report-review `gate_mwc6dkwu_9ed6279e` 05:30:29、release `gate_mwc6dkx5_d5b58fc8`「リリースゲート（main 5227b080 / 本番 797f8a06 / 2026-11-11）」05:30:32）。レポート `doc_mwc6cnp9_45d58208` v1（工作台上の状態は draft）の判定は「リリース可（条件付き）」で、条件は (a) 門禁 3 件の承認、(b) 親 TC-CATALOG-01 の期待値更新である。レポートは、本番配備（2026-11-11 21:47）が門禁の取得前だったことを明記した事後の判定材料である。
  - **条件 (b) は未達である。** 親の TC-CATALOG-01（`tc_mw8ef0q8_f054bc4d`、reviewed）の期待値は 19 部署のままである（2026-11-13 実測。現行は Mirai-Info の 16 部署）。**子の門禁が approved でも、条件付きの判定を全条件の達成として扱わない。** 子 iteration の不具合 `bug_mwc6cass_ad4f8b7f`（minor）は open のままである。
  - 子 iteration の門禁には承認者の欄が無く、子 iteration に会議録は無い（0 件）。**だれが承認の操作をしたかは、本書では確認できていない**（承認者ルールは §3。親の門禁では会議録を承認の耐久記録にしている）。
  - **2026-11-13 の回帰探索で、保存に失敗したときの入力の消失・誤った成功表示など、新たな不具合を確認した（`36` §7）。従来の closed の状態だけをもって、既知の不具合なしとは扱わない。** 本書の更新中に品質工作台の状態が変わったので、観測した時点を分けて書く。2026-11-13 18:29 の読み取りでは、これらは品質工作台に登録されていなかった。同 18:35 の読み取りでは、親 project に同日 18:34 付けの open の不具合（`bug_mwes55w5_e29e1f64`「保存失敗でも受付成功を表示し入力が失われる」ほか。`36` §7 の 4 件に対応するものを含む）と、会議録 `min_mwes5vpu_12e4ba31` が登録されていた。**レポートは v5 のままで、再版されていない（18:35 時点）。** これらの不具合は open で、修正も受容もされていない。以後の状態は品質工作台を正とする（§0。件数は本書に固定しない）。 子 iteration の過去の承認は、これらの不具合の受容を意味しない。
  - 画面の置き換えで E2E の構成が変わった経緯と、回帰 E2E の補強は `36` に記録した。件数は本書に固定しない（§0）。
- 品質工作台（dsh-qa）の状態は**工作台を正とする**（`prj_mw8amy8n_026d34a4`。TC の件数・不具合・門禁の数を本書に固定しない。最終実測: 2026-11-10 20:44 JST）。release 門禁は 2026-11-10 19:22:48 に所有者が承認した（`gate_mwaimwjg_199ab1ff`、decision=approve）。経緯: 不具合 3 件は 16:02 の closed に修正前の根拠しか無かったため、**20:32 JST に verify → closed をやり直し、TC-DOC-01 の再実行（5/5 PASS、対象 `7ed06595`）を根拠にした**。draft 2 件は 2026-11-09 21:49 に解消（TC-COMPAT-01 を executed・TC-PERF-01 を reviewed）。読込中の表示なしは PR #154 で修正し、E2E pass を確認して closed にした。**QA レポート v5 の判定は NO-GO のまま**（残リスクは P1 の部分被覆受容・配備承認・業務受入）。所有者は残リスクを受容して release 門禁を承認した。
- **正本は品質工作台である。** TC の状態・不具合・門禁は品質工作台のデータを正とし、レポート本文はその時点の解釈を記録したものである。**レポート本文の最新版は品質工作台を正とする**（`doc_mw8ey304_e6321b7d`。版番号・文字数は工作台で確認する。過去版は保持される）。本書は要約だけを載せる。
- 実行済みの範囲・不具合の内容は、ここには転記しない。品質工作台と `27-runtime-p0-evidence-20261109.md` を参照する（本書で要約を作り直さない）。
- TC 期待値の改訂（G1・G3・G4）は 2026-11-10 17:44 に実施済み（`31` §5。データファイル直接更新）。レポートの最新版は工作台を参照（現在 v5）。
- ランタイム P0 19 件の実行証跡は `27-runtime-p0-evidence-20261109.md` に記録した（2026-11-09）。**証跡であり、TC を executed にするかどうかは品質工作台で判断する。**
- **2026-11-13 21:45 追記（事実のみ）**: 2026-11-13 に確認した不具合（`36` §7 と品質工作台の open 7 件）のうち、不具合 1・2 は PR #176、3 は PR #178、4（devMerge の二重定義）は PR #180 で修正し、5（信号理由の迂回）は PR #179 で修正した。修正版は `17c91f43` として本番へ配備した（`40`）。**品質工作台（`prj_mw8amy8n_026d34a4`）の不具合の状態・レポート・門禁は本書の更新時点で未更新であり、closed 化・レポート v6・`TC-CATALOG-01` の期待値更新・現行 SHA の release 門禁の再申請は別作業である。** 配備はリリース可の判定（NO-GO → GO）を意味しない。

## 5. 参照関係

| 文書                                                        | 本書との関係                                                                       |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `07-slo-and-measurement.md`                                 | SLO の実測と、目標値（2026-11-09 所有者決定）。目標値の正本は `07` §4。            |
| `24-production-deploy-runbook.md`                           | 本番配備の手順と前提条件。前提条件 1（配備承認）の現在値を本書で示す。             |
| `11-production-release-20261105.md`                         | 2026-11-05 の技術受入の記録。現在の状態は本書を正とする。                          |
| `22-batch2-plan-20261106.md` / `25-batch3-plan-20261107.md` | 計画と追跡。P0-1（本番配備）の状態は本書を正とする。                               |
| `27-runtime-p0-evidence-20261109.md`                        | ランタイム P0 19 件の実行証跡（2026-11-09）。                                      |
| `docs/agent-team/00-operations.md` §7                       | 品質門禁の承認者ルール。                                                           |
| `docs/limitations.md`                                       | 既知の制限・残存リスク。                                                           |
| `35-mirai-directory-deploy-20261111.md`                     | 2026-11-11 時点の本番（`797f8a06`）の配備記録。                                    |
| `36-release-readiness-20261113.md`                          | 2026-11-13 のリリース準備の実測（本番・main の差、E2E の現状と回帰 E2E、未被覆）。 |
| `39-production-sync-20261113.md`                            | 2026-11-13 19:03 の本番同期（文書・テストのみ、`c687363d`）の記録。                |
| `40-release-17c91f43-20261113.md`                           | 2026-11-13 21:39 の本番配備（P0・P1 修正版 `17c91f43`）の承認・配備・受入。        |
| `41-qa-update-20261113.md`                                  | 品質工作台の更新記録（不具合 7 件を `verify` へ）と、更新口が無く未実施の項目。    |
| `42-business-acceptance-plan-20261113.md`                   | 業務受入の実施計画（役割・手順・合格条件・候補日）。                               |

## 6. 画面（「8 ビュー」と SCR 番号）

- `README.md` の「8 ビュー」は、**コンソールのトップレベル 8 画面**を指す（ホーム／新しい依頼／ボード／一覧／運用／DevOps／SecOps／データ）。
- 仕様書の SCR 番号は複数の表にまたがり、8 画面と 1:1 に対応しない（`SCR-01`〜`SCR-08`・`SCR-21` など、番号の飛びもある）。
- **画面対応の正本は `docs/design/msf-intake-design.html`** とする。本書では推測の対応表を作らない。
- 画面の状態（実装済み・見本・未接続）は `README.md` の機能表と `docs/limitations.md` §2-2 を参照する。
- **2026-11-11 以降の画面は `docs/design/station-ui.md` を参照する。** 同日の PR #170 で WebUI をステーション画面へ置き換えたため、上の「8 画面」と `docs/design/msf-intake-design.html` は旧コンソールの記述である。現行の画面構成・データ接続・許容する偏差の正本と移行記録は `docs/design/station-ui.md` にある。旧 8 画面と現行の画面の対応表は、本書では作らない。
