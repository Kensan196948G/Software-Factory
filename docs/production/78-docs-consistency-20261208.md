# ドキュメント整合の監査（2026-12-08）

- 目的: `README.md`、`docs/production/README.md`（索引）、`docs/production/26-release-status.md`（§2-0 現在値・§3 承認）、`docs/production/02-runbook.md` の相互参照を監査し、**現在の状態を誤らせる記述だけ**を修正する。
- 監査日時: 2026-12-08 20:09〜20:15 JST。
- 監査時の実測: 本番 `6dd7ae96`（healthz 200、`environment=production`、`db.ok=true`、`usersActive=5`）、main `e7048713`、Staging `6dd7ae96`。
- 方針: 日付入りの履歴記録（`70`/`73`/`76` など）は書き換えない。監査対象のうち「現在」と読める記述だけを直し、判断が付かないものは未修正の理由を残す。推測は書かない。

## 1. 監査対象と方法

| 対象                                   | 見たこと                                                                   |
| -------------------------------------- | -------------------------------------------------------------------------- |
| `README.md`                            | 本番 SHA、通知・ユーザー構成などの既知の制限、検証数値の扱い               |
| `docs/production/README.md`            | 索引リンクの実在（`test -f` 相当）、主要文書の説明、全記録の網羅           |
| `docs/production/26-release-status.md` | §2-0 の現在値、§2 の「現在」と読める古い SHA、§3 の承認記録、§5 の参照説明 |
| `docs/production/02-runbook.md`        | §7/§10 の通知、§11-4 のタイマー、§12-1〜§12-6 の現在値、§13-1 の参照       |

- リンク検査: 4 ファイルの Markdown ローカルリンクを抽出し、各ファイルからの相対パスとリポジトリルートの両方で `test -f` 相当（`existsSync`）を確認した。外部 URL・アンカーは対象外。
- 相互参照: `02-runbook.md` の `§10`・`§11-4`・`§12-1`〜`§12-6`・`§13-1` の見出しの存在を確認した。
- SHA: `/healthz` の `commit`、`readlink current`、`git log -1`、`git diff --stat 6dd7ae96..e7048713` で確認した。

## 2. 実測した現在値

| 項目             | 値                                                                                                                                                     | 出典                                                                          |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| 本番 SHA         | `6dd7ae96da39814f0ff58ec3832d692258b0b69f`（healthz 200、db.ok=true、usersActive=5）                                                                   | `/healthz`（20:09）・`readlink`                                               |
| main SHA         | `e70487137711191f00b2350c1f43f3cb518c14bf`                                                                                                             | `git log -1`（20:09）                                                         |
| 本番と main の差 | 文書のみ 4 ファイル / +124 −6（README・`26`・`76`・`docs/production/README.md`）。コード差分 0                                                         | `git diff --stat 6dd7ae96..e7048713`、`-- src db deploy scripts .github` は空 |
| Staging          | `6dd7ae96`（healthz 200、usersActive=2）                                                                                                               | `/healthz`（20:11）                                                           |
| タイマー         | 14 件 active。12/9 の NEXT は secops 06:39:29、public-endpoint 06:45、alerts-digest 07:08:55、slo-report 07:30、reminders 08:30 / prod-reminders 08:35 | `systemctl --user list-timers --all 'mirai-sf*'`（20:10）                     |

## 3. 検出と修正

| #    | ファイル                    | 検出（修正前）                                                                   | 修正                                                                                                                                                                                                | 理由                                                                                 |
| ---- | --------------------------- | -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| F-01 | `26` §2-0                   | 本番と main の差が「0（配備時点）」だけで、現在の main `e7048713` に触れていない | 差の行を「配備時点は 0。2026-12-08 20:09 時点は 1 commit（文書のみ）・コード差分 0」に更新し、main `e7048713` と docs-only 方針（`73` §4）を追記                                                    | 現在の main を古い前提（配備時点の 0）と誤読させない                                 |
| F-02 | `26` §2                     | 「直近の配備は 2026-11-18」「本番と main は一致している」                        | 「（2026-11-18 時点の履歴）」と明記し、「当時、一致していた」に変更                                                                                                                                 | 2026-12-08 現在の状態と混同させない（履歴は残す）                                    |
| F-03 | `26` §2                     | 「本番の現行 SHA は `797f8a06`」                                                 | 「`6dd7ae96`（2026-12-08 20:09 実測、19:28:34 配備）」に更新                                                                                                                                        | 古い SHA を現在と読ませない                                                          |
| F-04 | `26` §2                     | 「業務受入の実施状況。実施記録が無いため、未実施」                               | 「現行 SHA では未実施（2026-11-18 の実施記録は §3・`49`）」に更新                                                                                                                                   | 実施記録は存在する。現行 SHA で未実施なだけ                                          |
| F-05 | `26` §2                     | 品質工作台の未実施項目を現在の未実施として列挙                                   | 「（2026-11-13 時点の記録）」を付記                                                                                                                                                                 | 日付入りの過去の記録であり、現在の門禁状態は `68`/`75` を参照すべき                  |
| F-06 | `26` §5                     | `35` の説明が「現行の本番（`797f8a06`）」                                        | 「2026-11-11 時点の本番（`797f8a06`）」に変更                                                                                                                                                       | 参照先の記録時点を明示し、現在 SHA と誤読させない                                    |
| F-07 | `02-runbook` §7             | 「外部通知（Slack 等）は未設定」                                                 | 「webhook / メール送信の実装はあるが、宛先未設定のため実送信は未実施（`66`/`72`/`76`）」に変更                                                                                                      | 実装済みを未実装と読ませない                                                         |
| F-08 | `02-runbook` §10            | OnFailure の対象を 5 unit だけ列挙                                               | 「onfailure 自身（`OnFailure=` 空）と alerts-digest を除く service」に更新し、**Staging の `mirai-sf-tunnel.service` には現時点で無い**ことを明記。webhook / メール / `notify-test.sh` の実装も追記 | 実装と unit の現状に合わせる。tunnel の未整備を隠さない                              |
| F-09 | `02-runbook` §11-4          | タイマー表に `mirai-sf-secops-check.timer` が無い                                | 06:30（+最大10分）の行を追加                                                                                                                                                                        | 12/9 の確認対象（06:39）を runbook から辿れるようにする                              |
| F-10 | `02-runbook` §12-1          | 定期ジョブ一覧に secops と public-endpoint が無い                                | 2 行を追加                                                                                                                                                                                          | 現在動いているジョブの一覧を実態に合わせる                                           |
| F-11 | `02-runbook` §12-4          | 通知の実装・確認コマンドに触れていない                                           | webhook / メールの実装と `notify-test.sh --dry-run` / 実送信を追記                                                                                                                                  | 実装済みの確認手段を runbook に残す                                                  |
| F-12 | `02-runbook` §12-6          | `current` の SHA が `a65b1d65` のまま                                            | 「2026-12-08 20:09 時点 `6dd7ae96`」に更新                                                                                                                                                          | 古い SHA を current と読ませない                                                     |
| F-13 | `README.md` 既知の制限 #1   | 「1ユーザー・3役の切替」「職務分離は本番の SSO まで待ち」                        | 「複数ユーザー・3役の切替（SSO は未実装）」に変更し、職務分離の現行担保（ERR-105）と限界（L-01/L-02）を記載                                                                                         | 本番は `usersActive=5`・複数ユーザーで運用しており、1 ユーザー前提は現在の状態と違う |
| F-14 | `README.md` 既知の制限 #5   | 「通知は承認依頼メール・滞留通知（催促）まで」                                   | 失敗通知の webhook / メール送信の実装と、実送信は宛先設定後であることを追記                                                                                                                         | 通知の実装が増えており、未実装と読ませない                                           |
| F-15 | `docs/production/README.md` | `26` の説明が「（2026-11-09）」だけ                                              | 「（2026-11-09 作成、2026-12-08 更新）」に変更                                                                                                                                                      | 索引から現在の更新時点が分かるようにする                                             |

- F-01 の「4 ファイル / +124 −6」と F-03 の値は 2026-12-08 20:09 の実測。main はその後も進み得るため、再確認時は `git log -1` と `/healthz` をやり直す。
- `26` §3 の承認記録は、2026-12-08 18:40 のバッチ4配備承認（main `6dd7ae96`）まで確認した。**main `e7048713` は文書のみの commit で、配備承認の対象ではない**（`73` §4 の方針）。§3 の表自体に修正は不要だった。

## 4. リンク・相互参照の確認

| 確認                                                   | 結果                                                                                                                                 |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| 4 ファイルのローカル Markdown リンク                   | **96 リンク、破損 0**（`existsSync` で確認。78 への索引リンクを追加後）                                                              |
| `docs/production/README.md` の索引                     | **77 リンク、破損 0**。`docs/production/*.md` は README を除き 77 ファイルで、索引に未掲載のファイルは無い（主要文書＋全記録の構成） |
| `02-runbook.md` の見出し                               | `## 10.` / `### 11-4.` / `### 12-1.`〜`### 12-6.` / `### 13-1.` が存在                                                               |
| `26` §5 の参照 `35-mirai-directory-deploy-20261111.md` | 実在（リンク検査に含む）                                                                                                             |
| 索引の説明と実ファイル                                 | すべて一致（`test -f` 相当）                                                                                                         |

- 索引のファイル名は `docs/production/README.md` のリンクを 1 件ずつ **`test -f`** で確認した（77 リンク、0 破損）。4 ファイル全体は `existsSync`（`test -f` 相当）で 96 リンク、0 破損。
- `76` の「72 文書」はバッチ4時点の記録であり、現在の索引は 77 文書（README 除く）をリンクしている。`76` は日付入りの実施記録なので書き換えていない（§5）。

## 5. 未修正と理由

| 項目                                                | 理由                                                                                                                                                                                                     |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `README.md` の「MVPは1人で3役を兼ねます」           | MVP の説明であり、現在の本番構成の主張ではない。現在は `26` §2-0 の `usersActive=5` と §3 の 2 アカウント運用を参照する。誤読を避けるため、既知の制限 #1 は F-13 で修正した                              |
| `README.md` の検証表（531 / 670 / 117 など）        | 「2026-10 時点の参考値であり最新ではない」と明記済み。現在値の主張ではないため変更しない                                                                                                                 |
| `26` §4 の品質状態（2026-11-13 追記）               | 日付入りの記録。品質工作台を参照する現在の正本ではなく、履歴として残す                                                                                                                                   |
| `28`〜`57` など日付入りの配備記録                   | 当時の記録。現在の SHA へ書き換えない                                                                                                                                                                    |
| `76` の「72 文書」                                  | バッチ4時点の記録。現在の索引（77 文書）と件数が違うが、日付入りの実施記録のため書き換えない                                                                                                             |
| `68` の 16:50 時点スナップショット                  | 品質門禁パッケージは時点を明記した材料。現行値は `76`/`26`/`75` を参照する。今回は監査対象外（`68` は現行値の正本ではない）                                                                              |
| `mirai-sf-tunnel.service` の `OnFailure` 欠落       | runbook に現状（未整備）を明記した。unit の変更はドキュメント整合の範囲外なので、次バッチの運用課題として残す                                                                                            |
| `alerts-digest` の `write.ok` が false で保存される | 実装（レポート書き込み前に `write` を確定する）に起因する既知の観測。ドキュメントではなくコードの課題。B5-9 の確認手順では `write.ok` を合否に使わず、`generatedAt` と journal「書き出し済み」で確認する |

## 6. B5-9: 2026-12-09 の初回自動実行の確認手順

- 実施予定: **2026-12-09（水）**。本節は手順のみで、**2026-12-08 20:10 時点では未実行**（12/9 未到来）。
- `Persistent=true` のため、停止・サスペンドしていた場合は再開後に 1 回補われる。`RandomizedDelaySec=10min` の timer（secops / digest）は、下の時刻から最大 10 分ずれる。
- 12/8 20:10 の `systemctl --user list-timers --all 'mirai-sf*' --no-pager` の NEXT は、secops **06:39:29**、public-endpoint **06:45:00**、alerts-digest **07:08:55**、slo-report **07:30:00**、reminders **08:30:00**、prod-reminders **08:35:00** だった（12/9 分）。digest の 12/8 実績は 07:02:08。

### 6-1. 共通の確認

```bash
# 12/9 の各実行後（最後は 08:35）に、NEXT/LAST と失敗 unit を見る
systemctl --user list-timers --all 'mirai-sf*' --no-pager
systemctl --user --failed
```

- 期待: すべての対象 timer が `active (waiting)`、対象 service の `LAST` が 12/9 の実行時刻になり、`systemctl --user --failed` に `mirai-sf*` が無い。
- 失敗があれば `journalctl --user -u <unit> -n 50 --no-pager` と `~/.local/state/mirai-sf/alerts.jsonl` を見る。

### 6-2. 06:39 secops（`mirai-sf-secops-check.timer`）

```bash
systemctl --user show -p Result -p ExecMainStatus -p ExecMainStartTimestamp \
  mirai-sf-secops-check.service
journalctl --user -u mirai-sf-secops-check.service --since '2026-12-09 06:30' --no-pager
jq -c '{checkedAt,ok,secretScan,dependencyAudit}' ~/.local/state/mirai-sf/secops.json
```

- 期待: `Result=success` / `ExecMainStatus=0`。`secops.json` の `checkedAt` が 12/9、`ok=true`、`secretScan.ok=true`。
- `dependencyAudit` が `unavailable (registry unreachable)` でも unit は成功扱い（既知。依存監査の正規ゲートは CI）。**`ok=true` でも依存監査が未実施であることは記録して区別する。**

### 6-3. 06:45 public-endpoint（`mirai-sf-public-endpoint.timer`）

```bash
systemctl --user show -p Result -p ExecMainStatus -p ExecMainStartTimestamp \
  mirai-sf-public-endpoint.service
journalctl --user -u mirai-sf-public-endpoint.service --since '2026-12-09 06:40' --no-pager
tail -n 1 ~/.local/state/mirai-sf/public-endpoint/2026-12.jsonl | \
  jq -c '{at,ok,public,local,tunnels}'
```

- 期待: `Result=success` / `ExecMainStatus=0`。6 月ファイルの最終行の `at` が 12/9、`ok=true`、公開 URL 2 本が `httpStatus=302` で `redirectHost` が `*.cloudflareaccess.com`、ローカル healthz 2 本が 200・`appStatus=ok`・`dbOk=true`、tunnel 2 本が `active`。
- `Persistent=true`。12/8 20:09 に 1 行の記録がある（`at=2026-12-08T11:09:15Z`）が、**12/9 06:45 の自動実行はまだ別**。`LAST` と最終行の時刻で区別する。

### 6-4. 07:02 digest（`mirai-sf-alerts-digest.timer`）

```bash
systemctl --user show -p Result -p ExecMainStatus -p ExecMainStartTimestamp \
  mirai-sf-alerts-digest.service
journalctl --user -u mirai-sf-alerts-digest.service --since '2026-12-09 07:00' --no-pager
jq -c '{generatedAt,verdict,write,reasons}' ~/.local/state/mirai-sf/alerts-report.json
```

- 期待: `Result=success`（`SuccessExitStatus=1` のため **exit 1 でも成功**）。`alerts-report.json` の `generatedAt` が 12/9、`write.requested=true`、journal に「書き出し済み」。
- **`write.ok` は 12/8 の実測で false だった**（レポートを書く前に `write` を確定する実装のため）。**`write.ok` を失敗判定に使わない**。ファイルの `generatedAt` と mtime、journal の「書き出し済み」で確認する。
- `verdict=alert` はアラートがあることの記録で、unit の失敗ではない。失敗は `Result` / `ExecMainStatus` と journal で見る。

### 6-5. 07:30 slo-report（`mirai-sf-slo-report.timer`、初回自動実行）

```bash
systemctl --user show -p Result -p ExecMainStatus -p ExecMainStartTimestamp \
  mirai-sf-slo-report.service
journalctl --user -u mirai-sf-slo-report.service --since '2026-12-09 07:25' --no-pager
jq -c '{generatedAt,dataStatus,judgement,window,environments}' \
  ~/.local/state/mirai-sf/slo/availability-2026-12-09.json
```

- 期待: `Result=success` / `ExecMainStatus=0`。`availability-2026-12-09.json` が 0600 で存在し、`generatedAt` が 12/9、`dataStatus=ok`、`judgement=not-made`、`environments.production/staging` の `samples` が 0 より大きい。
- 12/8 18:42 の手動実行では `availability-2026-12-08.json`（staging/prod 各 222 サンプル、100%）が保存された。12/9 07:30 は**初回の自動実行**（20:10 時点で `LAST` は `-`）。

### 6-6. 08:30 / 08:35 reminders（Staging / 本番）

```bash
systemctl --user show -p Result -p ExecMainStatus -p ExecMainStartTimestamp \
  mirai-sf-reminders.service mirai-sf-prod-reminders.service
journalctl --user -u mirai-sf-reminders.service --since '2026-12-09 08:30' --no-pager
journalctl --user -u mirai-sf-prod-reminders.service --since '2026-12-09 08:35' --no-pager
```

- 期待: どちらも `Result=success` / `ExecMainStatus=0`。journal の JSON が `mode="off"`・`queued=0`（`MAIL_MODE=off` のため送信しない）。`draftsPurged` は実測値（0 以上）で、0 でも失敗ではない。
- Staging は 08:30、本番は 08:35。**本番の reminders は本番 DB を対象にする**ため、実行後に `queued` と `draftsPurged` を記録する。

### 6-7. 記録

| 項目                                                                | 値         |
| ------------------------------------------------------------------- | ---------- |
| 確認日時                                                            | 2026-12-09 |
| secops の Result / checkedAt / dependencyAudit                      |            |
| public-endpoint の Result / 最終行の at / ok                        |            |
| digest の Result / generatedAt / verdict                            |            |
| slo-report の Result / generatedAt / dataStatus                     |            |
| reminders（Staging / 本番）の Result / mode / queued / draftsPurged |            |
| 失敗・異常（あれば unit と journal の要点）                         |            |

- **未実行のまま「成功」と書かない。** 12/9 の実行後に上表を埋める。

## 7. 参照

- `README.md` / `docs/production/README.md` / `docs/production/26-release-status.md` / `docs/production/02-runbook.md`（監査対象）
- `docs/production/70-batch2-result-20261208.md` / `73-batch3-result-20261208.md` / `76-batch4-result-20261208.md`（日付入りの履歴。書き換えていない）
- `docs/production/64-production-hardening-result-20261207.md`（機械受入・配備）
- `deploy/systemd/*.timer`（タイマーの正本）
- `scripts/ops/`（secops / public-endpoint / alerts / slo / reminders の実装）
