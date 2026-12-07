# ops ハードニング（本番日次保守・ロールバック readiness・unit 品質）2026-12-07

対象: `deploy/systemd/` と `scripts/ops/`（リポジトリ側のみ。実機 unit の配置・有効化は Lead が行う）。
作業場所: worktree `/mnt/storage/Software-Factory/wt-b1-ops`（base `68fa334b`、ブランチ `auto/b1-ops`）。
本番・Staging のサービス起動、DB、Cloudflare の変更は行っていない。integration テストは実行していない（Lead が実行する）。

## 1. 結論サマリ

| 項目                                         | 状態                                           | 実測                                                                                     |
| -------------------------------------------- | ---------------------------------------------- | ---------------------------------------------------------------------------------------- |
| S4 本番の日次保守 unit（service＋timer）     | 追加済み                                       | `systemd-analyze --user verify` exit 0（リポジトリ外 unit の既存警告 2 件のみ）          |
| S4 Staging の reminders timer（repo 欠落分） | 追加済み（08:30 JST）                          | 同上                                                                                     |
| S8 `--check-only`（切戻し readiness 検査）   | 追加済み                                       | 新テスト PASS 37 / FAIL 0、実機の本番リリース 2 件を read-only で確認（いずれも exit 0） |
| S9 `StartLimitIntervalSec` の誤配置          | 修正済み（prod-api の 1 件）                   | verify の該当警告が消えたことを確認                                                      |
| S9 `OnFailure` 欠落                          | onfailure 自身を除く全 service に追加（14 件） | verify exit 0                                                                            |
| S9/追加指示 PATH の `gh` 不在                | `%h/.local/bin` を PATH に追加（13 unit）      | Lead の実測ログを反映。実機 unit の再配置後に有効                                        |
| 記録                                         | 本書                                           | —                                                                                        |

## 2. S4 本番の日次保守（reminders）

### 2-1. 追加した unit

- `deploy/systemd/mirai-sf-prod-reminders.service`（新規）
  - 雛形は Staging の `mirai-sf-reminders.service`。本番ホーム・本番設定・別 unit 名に分離した。
  - `MIRAI_SF_HOME=%h/.local/share/mirai-sf-prod`
  - `MIRAI_SF_ENV_FILE=%h/.config/mirai-sf/prod.conf`
  - `MAIL_OUTBOX_DIR=%h/.local/state/mirai-sf-prod/mail-outbox`（`mirai-sf-prod-api.service` と同じ場所）
  - `REMINDER_DAYS=3`、`WorkingDirectory=%h/.local/share/mirai-sf-prod/current`
  - `ExecStart=/usr/bin/env node scripts/ops/with-env.mjs tsx scripts/reminders.ts`
  - `OnFailure=mirai-sf-onfailure@%n.service`（[Unit]）
- `deploy/systemd/mirai-sf-prod-reminders.timer`（新規）
  - `OnCalendar=*-*-* 08:35:00 Asia/Tokyo`、`Persistent=true`、`Unit=mirai-sf-prod-reminders.service`、`WantedBy=timers.target`
- `deploy/systemd/mirai-sf-reminders.timer`（新規・repo 欠落分）
  - Staging 用。`OnCalendar=*-*-* 08:30:00 Asia/Tokyo`、`Persistent=true`、`Unit=mirai-sf-reminders.service`、`WantedBy=timers.target`

### 2-2. 実装で確認した変数（推測で設定していない）

- `scripts/reminders.ts`: `REMINDER_DAYS`（環境変数または argv。既定 3）を読む。`MAIL_MODE=off` でも下書きTTL（`purgeExpiredDrafts`）は実行される。
- `scripts/ops/with-env.mjs`: `MIRAI_SF_ENV_FILE`（既定 `~/.config/mirai-sf/preview.conf`）を読み、値を環境変数として子へ渡す。**設定ファイルの値は呼び出し元の環境変数より優先**される。
- `src/api/config.ts`: `MAIL_MODE`・`MAIL_OUTBOX_DIR`・`DRAFT_TTL_DAYS` を環境変数または設定ファイルから読む。`MAIL_MODE` の本番既定は `off`。
- `MIRAI_SF_HOME` は `scripts/reminders.ts` と `with-env.mjs` では直接読まれない（`scripts/ops/lib.sh` と `scripts/ops/healthcheck.mjs` が読む）。本 unit では、本番ホームを明示し prod-backup / prod-restore-drill と揃えるために設定した。この点は「reminders の挙動を変えるため」ではない。

## 3. S8 本番ロールバックの readiness 検査

### 3-1. 追加した機能

- `scripts/ops/rollback.sh` に `--check-only <commit-sha>` を追加した（既存の `[--dry-run] <commit-sha>` は後方互換）。
  - `--check-only` と `--dry-run` の同時指定は拒否する（終了コード 1）。
  - SHA の受理形式は従来どおり 16 進 7〜40 桁（短縮指定は releases/ で 1 件に特定できた場合のみ）。
  - 検査項目: `releases/` に対象 SHA が 1 件だけあること／リリース名が 40 桁 SHA であること／
    `.release-complete`・`release.env`・`node_modules/`・`dist/api/server.js` の存在／
    `release.env` の `COMMIT_SHA` がリリース名と一致すること。
  - 終了コード: 0=切戻し可能 / 1=切戻し不可（または引数エラー）。
  - 検査は read-only。`current`・サービス・DB を変更せず、`node`・`systemctl`・設定ファイル・
    `.ops.lock`・再起動フックを使わない（`ops_use_node` / `ops_guard_overrides` / `ops_lock_ops` より前に分岐して終了する）。
- `scripts/ops/prod-rollback.sh` は引数をそのまま `rollback.sh` へ渡すため、`--check-only` でも
  本番ホーム（既定 `~/.local/share/mirai-sf-prod`）を検査する。usage コメントを更新した。

### 3-2. 追加テスト

- `scripts/ops/tests/rollback-check-only.test.sh`（新規、`bash` 実行）
  - 一時 HOME に fake の `releases/` を作り、実サービス・実 DB・systemd に触らない。
  - 成功（C1, C2, C10）／失敗（C3〜C9: node_modules 欠落、`dist/api/server.js` 欠落、`release.env` 欠落、
    `COMMIT_SHA` 不一致、`.release-complete` 欠落、releases に無い SHA、曖昧な接頭辞）／
    後方互換 `--dry-run`（C11）／引数エラー（C12）を検証する。
  - `--check-only` が `current` を変えないこと、`node`・`systemctl` を呼ばないこと、ロックを取らないことも検証する。
- `package.json` の `test:ops` の末尾にこのテストを追加した。

### 3-3. 実機の本番リリースに対する read-only 確認

本番ホーム `~/.local/share/mirai-sf-prod` は既に存在するため、実データを read-only で検査した
（`systemctl` 起動・DB 接続・current の変更はなし。実行前後で `current` の symlink 先が不変であることを確認）。

- current `54ef5d369e58412bc4a82878ddba0d9f695940b4`: 全項目 OK、`切戻し可能`、exit 0。
- 直前リリース `18d6dd999cf756a7d7711d2751a69a2422dc8c44`: 全項目 OK、`切戻し可能`、exit 0。
- 実行前後の `current`: `releases/54ef5d369e58412bc4a82878ddba0d9f695940b4` で不変。

これは「切戻し先リリースの実体が揃っている」ことの確認であり、**実際の切替・再起動・healthz 確認は行っていない**（Lead が実施する）。
また、ファイル存在の検査であるため、native module の ABI 不一致など起動時エラーまでは保証しない。切替後の healthz 確認が最終判定である。

## 4. S9 unit 品質修正

### 4-1. `StartLimitIntervalSec` の [Unit] への移動

- `mirai-sf-prod-api.service` の `StartLimitIntervalSec=0` が `[Service]` にあり、systemd 255 が
  `Unknown key name 'StartLimitIntervalSec' in section 'Service', ignoring.` を出していた。`[Unit]` へ移動した。
- `mirai-sf-worker.service` は元から `[Unit]` にあった（変更なし）。
- 全 `*.service` を機械確認し、`[Service]` に残る `StartLimit*` が 0 件になったことを確認した。

### 4-2. `OnFailure` の追加

`mirai-sf-onfailure@.service` 自身を除く全 `.service` に `OnFailure=mirai-sf-onfailure@%n.service` を
`[Unit]` へ追加した（追加 7 件＋新規 prod-reminders は作成時から付与）。追加した unit:

`mirai-sf-api` / `mirai-sf-backup` / `mirai-sf-prod-api` / `mirai-sf-prod-tunnel` /
`mirai-sf-reminders` / `mirai-sf-restore-drill` / `mirai-sf-worker`

既に付いていた unit: `mirai-sf-autofollow` / `mirai-sf-healthcheck` / `mirai-sf-prod-backup` /
`mirai-sf-prod-healthcheck` / `mirai-sf-prod-restore-drill` / `mirai-sf-secops-check`。

### 4-3. PATH への `%h/.local/bin` 追加（Lead の実測共有を受けた追加）

Lead が autofollow を再実行したところ、unit の PATH に `gh` が無いため CI 照会が失敗した（実測ログ）:

```
[ci-gate] 照会エラー: gh api が失敗しました: 実行エラー（ENOENT）
exact-main CI が失敗または照会不能のため配備しません（exit 1）
```

`gh` の実体は `/home/kensan/.local/bin/gh`。PATH は
`%h/.nvm/versions/node/v22.22.3/bin:/usr/local/bin:/usr/bin:/bin` のみだった。
PATH を持つ全 unit（既存 12 件＋新規 prod-reminders）で、nvm の bin の次に `%h/.local/bin` を追加した:

```
Environment=PATH=%h/.nvm/versions/node/v22.22.3/bin:%h/.local/bin:/usr/local/bin:/usr/bin:/bin
```

`mirai-sf-prod-tunnel.service` は PATH を定義していない（cloudflared を絶対パスで起動する）ため変更していない。
この修正は実機 unit を再配置するまで反映されない（配備は Lead）。

## 5. 変更ファイル

新規:

- `deploy/systemd/mirai-sf-prod-reminders.service`
- `deploy/systemd/mirai-sf-prod-reminders.timer`
- `deploy/systemd/mirai-sf-reminders.timer`
- `scripts/ops/tests/rollback-check-only.test.sh`
- `docs/production/63-ops-hardening-20261207.md`（本書）

変更:

- `deploy/systemd/mirai-sf-api.service`
- `deploy/systemd/mirai-sf-autofollow.service`
- `deploy/systemd/mirai-sf-backup.service`
- `deploy/systemd/mirai-sf-healthcheck.service`
- `deploy/systemd/mirai-sf-prod-api.service`
- `deploy/systemd/mirai-sf-prod-backup.service`
- `deploy/systemd/mirai-sf-prod-healthcheck.service`
- `deploy/systemd/mirai-sf-prod-restore-drill.service`
- `deploy/systemd/mirai-sf-prod-tunnel.service`
- `deploy/systemd/mirai-sf-reminders.service`
- `deploy/systemd/mirai-sf-restore-drill.service`
- `deploy/systemd/mirai-sf-secops-check.service`
- `deploy/systemd/mirai-sf-worker.service`
- `scripts/ops/rollback.sh`
- `scripts/ops/prod-rollback.sh`
- `package.json`（`test:ops` に新テストを追加）

## 6. 検証コマンドと実測結果

実行環境: 2026-12-07、`TZ=Asia/Tokyo`（systemd 255.4-1ubuntu8.19）。

| コマンド                                                                                                                 | 結果                | 実測・備考                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------ | ------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `pnpm install --frozen-lockfile --prefer-offline`                                                                        | 成功                | `Done in 10.1s using pnpm v10.34.9`。lockfile は変更していない                                                           |
| `systemd-analyze --user verify deploy/systemd/*.service`（変更前）                                                       | exit 0（警告 3 件） | `mscb-cloudflared.service:11`、`mscb-api.service:19`（リポジトリ外）、**`mirai-sf-prod-api.service:18`（本件の誤配置）** |
| `systemd-analyze --user verify deploy/systemd/*.service`（変更後）                                                       | exit 0（警告 2 件） | 残る 2 件はリポジトリ外 `~/.config/systemd/user/mscb-*.service` の既存警告のみ。repo 側 unit の警告は 0 件               |
| `systemd-analyze --user verify deploy/systemd/*.timer`（変更後）                                                         | exit 0（警告 2 件） | 同上（リポジトリ外のみ）                                                                                                 |
| `systemd-analyze --user verify deploy/systemd/mirai-sf-prod-reminders.service deploy/systemd/mirai-sf-reminders.service` | exit 0              | 上記のリポジトリ外警告 2 件のみ。サービスは起動していない                                                                |
| `systemd-analyze calendar "*-*-* 08:35:00 Asia/Tokyo"`                                                                   | 成功                | `Next elapse: Tue 2026-12-08 08:35:00 JST`                                                                               |
| `systemd-analyze calendar "*-*-* 08:30:00 Asia/Tokyo"`                                                                   | 成功                | `Next elapse: Tue 2026-12-08 08:30:00 JST`                                                                               |
| `bash scripts/ops/tests/rollback-check-only.test.sh`                                                                     | 成功                | `結果: PASS 37 / FAIL 0`、exit 0                                                                                         |
| `bash scripts/ops/tests/onfailure-notify.test.sh`                                                                        | 成功（回帰確認）    | `結果: PASS 156 / FAIL 0`、exit 0（unit の ExecStart 正本一致の既存テスト）                                              |
| `bash scripts/ops/prod-rollback.sh --check-only 54ef5d36…`                                                               | exit 0（read-only） | 全項目 OK、`切戻し可能`。前後で `current` 不変                                                                           |
| `bash scripts/ops/prod-rollback.sh --check-only 18d6dd99…`                                                               | exit 0（read-only） | 全項目 OK、`切戻し可能`。前後で `current` 不変                                                                           |
| `bash -n`（rollback.sh / prod-rollback.sh / 新テスト）                                                                   | 成功                | 構文エラーなし                                                                                                           |
| `pnpm exec prettier --check package.json`                                                                                | 成功                | `All matched files use Prettier code style!`                                                                             |

機械確認（grep/awk）:

- `[Service]` 内に残る `StartLimitIntervalSec` / `StartLimitBurst`: 0 件。
- `OnFailure` を持たない `.service`: `mirai-sf-onfailure@.service` 自身を除き 0 件（全 14 件が保持）。
- `Environment=PATH` を持つ unit で `%h/.local/bin` を含まないもの: 0 件。

## 7. 未実施

実測していない項目は次のとおり。**成功として扱わない。**

- 実機 unit の配置・`systemctl --user daemon-reload`・`enable --now`（Lead が実施）。
- 新 timer の実発火（08:30 / 08:35 JST）と `reminders.ts` の本番 DB に対する実行。
- 本番ロールバックの実切替・再起動・healthz 確認（readiness 検査のみ実施）。
- `mirai-sf-secops-check.service` の再実行による依存監査の再現確認（下記の既存記録を参照）。
- integration テスト、`pnpm test`、`pnpm typecheck`、`pnpm lint`（変更が unit・bash・docs のみのため。Lead が実行）。

## 8. 残課題

1. **依存監査が systemd から registry に到達できず `unavailable` になる**
   - `scripts/ops/secops-check.sh` は `pnpm audit --json` に失敗した場合、
     `dependencyAudit: "unavailable (registry unreachable)"` と記録する（コメント: 「proxy 無しの systemd 等」）。
   - 実測（2026-12-07 の `~/.local/state/mirai-sf/secops.json` と journal）:
     `"dependencyAudit": "unavailable (registry unreachable)"`、`"ok": true`、
     journal は `dependencies: unavailable (registry unreachable)` / `result: OK`。
   - この分岐は `status` を失敗にしないため、**依存監査が実行できていないことが unit の failed / OnFailure では検知されない**。
     正規ゲートは CI（quality）だが、ホスト上の定期チェックとしては「未検査」を運用で確認する必要がある。
     対策案: systemd user 環境へ proxy（`HTTPS_PROXY` 等）を設定して registry へ到達できるようにする、
     proxy 側で registry を許可する、または `unavailable` を検知して通知する改修。今回は変更していない。
2. **`gh` PATH 修正の実機反映**は unit の再配置待ち（Lead）。また PATH は Node のバージョン
   （`v22.22.3`）を固定しており、nvm 更新時に追随が必要（既存の運用課題）。
3. **実機 unit の ExecStart が symlink 経由のパスに依存**している。journal には
   2026-12-05・12-06 の `mirai-sf-secops-check.service` が
   `/bin/bash: /home/kensan/Projects/Software-Factory-Project/scripts/ops/secops-check.sh: No such file or directory`
   で `status=127` になった記録が残っている（12-07 23:00 の実行では成功）。再配置時にパスの実在を確認する。
4. **`--check-only` はファイル存在のみの検査**であり、起動可否（native module の ABI・DB 接続・migration 状態）は保証しない。
   切戻しの最終判定は切替後の healthz（`ops_switch_and_verify`）である。
5. **リポジトリ外の user unit（`~/.config/systemd/user/mscb-*.service`）** に
   `StartLimitIntervalSec` の誤配置警告が残る。本リポジトリの管理外のため変更していない。
6. 参考: 本作業環境の `pnpm --version` は `10.34.9` だった（`docs/production/02-runbook.md` §0 は「このホストは 12.x」と記載）。
   install は成功しており本作業の支障にはなっていないが、runbook の記載との差異は別途確認が望ましい。
