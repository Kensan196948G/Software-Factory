# バッチ3 通知（メール通知の実装・B3-2）2026-12-08

- 目的: `mirai-sf-onfailure@.service`（失敗通知）の外部送信先を、HTTP webhook に加えてメール（SMTP）でも
  選べるようにする。webhook の代替であり、SMTP は `notify.env` で設定する。
- 範囲: リポジトリ内の実装・テスト・手順のみ。**実メール送信・SMTP の用意・実機への配備は未実施**（所有者）。
  本番・Staging のサービス、DB、Cloudflare、systemd unit の配置・起動は変更していない（実行もしていない）。
- 基準 main: `054c478a`（2026-12-08 時点）。作業: worktree `/mnt/storage/Software-Factory/wt-b3-dev`
  （ブランチ `auto/b3-dev`）。**main checkout のファイル・git は変更していない。push もしない**（提出は commit まで）。
- 時刻はすべて JST。**実測していないことは「未実施」「未確認」と書く**。

## 0. 結果サマリ

| 項目                                         | 状態                 | 根拠（実測は §4）                                                            |
| -------------------------------------------- | -------------------- | ---------------------------------------------------------------------------- |
| `scripts/ops/notify-mail.mjs`（メール送信）  | 追加                 | `tests/unit/notify-mail.test.ts` の 28 tests が pass                         |
| `scripts/ops/notify-mail-run.sh`（ラッパー） | 追加                 | 同上（notify.env を評価しない・CRLF/引用符・本文 → exit 4 の接続を含む）     |
| 型（`scripts/ops/notify-mail.d.mts`）        | 追加                 | `pnpm typecheck` exit 0                                                      |
| メールの実送信                               | **未実施**（所有者） | 宛先と SMTP は所有者が決める（§5）                                           |
| SMTP の用意・実機配備                        | **未実施**（所有者） | `notify.env` の作成・ファイル配置・unit 起動は行っていない（§5）             |
| 既存の通知仕様（webhook・本文・権限）        | 変更なし             | `scripts/ops/tests/onfailure-notify.test.sh` = PASS 156 / FAIL 0             |
| 全体の単体テスト                             | 回帰なし             | 57 files / 1157 tests pass（＋28 tests。ベースライン 56 files / 1129 tests） |
| package.json の変更                          | **不要**             | 新しい script 名は無い（`pnpm test:unit` が `tests/unit` を拾う）            |

## 1. 変更ファイル

| 種別 | ファイル                                      | 内容                                                                                    |
| ---- | --------------------------------------------- | --------------------------------------------------------------------------------------- |
| 追加 | `scripts/ops/notify-mail.mjs`                 | `MIRAI_SF_NOTIFY_CMD` から (unit, result, at) を受け、nodemailer でメール送信（0700）   |
| 追加 | `scripts/ops/notify-mail-run.sh`              | notify.env を「値として」読み、環境変数を export して `notify-mail.mjs` を exec（0700） |
| 追加 | `scripts/ops/notify-mail.d.mts`               | 上記 .mjs の型（テストが import する。`offsite-recover.d.mts` と同じ流儀）              |
| 追加 | `tests/unit/notify-mail.test.ts`              | 28 tests（実メールは送らない。§3-3）                                                    |
| 変更 | `docs/production/66-notification-20261208.md` | §1 表・§5-2・§6-3 を更新し、**§8「メール通知（実装）」**を追加（§9 は参照へ繰り下げ）   |

## 2. 実装（何をどう決めたか）

### 2-1. 呼び出し経路

```
失敗した unit（例: mirai-sf-prod-backup.service）
  → systemd が mirai-sf-onfailure@mirai-sf-prod-backup.service を起動
    → /bin/sh -c <本文>（deploy/systemd/mirai-sf-onfailure.body.sh が正本）
       → timeout 30 "<MIRAI_SF_NOTIFY_CMD>" "<unit>" "<result>" "<at>"
          → CMD = notify-mail-run.sh（ラッパー）
             → notify.env から MIRAI_SF_NOTIFY_MAIL_* / MIRAI_SF_SMTP_* を「値として」読む（評価しない）
             → node notify-mail.mjs <unit> <result> <at>
                → nodemailer のトランスポートを作り、1 通送る
```

本文は `notify.env` から `MIRAI_SF_NOTIFY_CMD` の 1 行だけを読み、unit には `EnvironmentFile=` が無い。
したがって **webhook と同じくラッパーが必須**（スクリプトを直接指定すると設定が届かない）。
本文・unit・権限検査（0600・親 0700・symlink 不可）は変更していない。

### 2-2. 終了コード

| 終了コード | 意味                                                                 | 本文の扱い                                       |
| ---------- | -------------------------------------------------------------------- | ------------------------------------------------ |
| 0          | 送信 OK                                                              | exit 0（unit は success）                        |
| 1          | 送信失敗（接続・認証・SMTP の拒否・トランスポート生成失敗）          | **exit 4（unit は failed。ローカル記録は済み）** |
| 2          | 引数・設定が不正（送信しない。SMTP 未設定・nodemailer 未解決もここ） | **exit 4（unit は failed）**                     |

- `MIRAI_SF_SMTP_HOST` 未設定は「設定なし」として **送信せず exit 2**（`jsonTransport` 相当の「送らない」経路。
- `MIRAI_SF_SMTP_REQUIRE_TLS`（既定 `1`）: `secure=false`（587 等）では **STARTTLS を強制**し、サーバが STARTTLS を広告しない場合に平文へフォールバックさせない。`0` で無効化できるが、その場合は SMTP サーバ側の要件（STARTTLS 必須・認証の保護）を確認する。**実接続での TLS/認証は未検証**（§9）。
  実メールは送らない）。
- 引数（unit/result/at）は本文と同じ形式を要求する（改行・シェル記号・実在しない日付を拒否）。
- SMTP が設定されていても、宛先が無い・不正なら送信前に exit 2。

### 2-3. 秘密・個人情報の扱い

- ログ（journal へ出る stderr/stdout。本文は捨てる）に出すのは**結果と宛先の件数だけ**。
  メールアドレス全文・SMTP ユーザー・パスワード・SMTP ホストは出さない。
- 送信失敗時は例外メッセージを出さず、`code=…`（`^[A-Z0-9_]{1,40}$` の安全なコードだけ）を出す。
- 件名・本文は unit/result/at だけ。スタック・設定値・秘密を入れない。
- 秘密は `notify.env`（0600）だけ。スクリプト・unit・コマンドライン・リポジトリに書かない。

### 2-4. テスト容易性（トランスポートの注入）

`run({ createTransport, env, argv, log, warn })` を export し、`createTransport` を注入できる。
テストは偽トランスポートと nodemailer の `jsonTransport: true`（送信しない）だけを使い、**実メールは送らない**。
`notify-mail.mjs` を import しても CLI は実行されない（`node <file>` で起動したときだけ実行）。

### 2-5. 置き場所（nodemailer の解決）

`notify-mail.mjs` は nodemailer（`package.json` の dependencies）を使うため、**node_modules が解決できる位置**に置く。
例: 配備済みリリースツリー `~/.local/share/mirai-sf-prod/current/scripts/ops/`。ラッパーは同じディレクトリの
`notify-mail.mjs` を実行する。`~/.local/bin` へ単体コピーすると nodemailer を解決できず exit 2 になる
（webhook は依存なしで `~/.local/bin` に置けるが、mail は置き場所が違う）。手順は `66` §8-4。

## 3. テスト（`tests/unit/notify-mail.test.ts`・28 tests）

### 3-1. 送信スクリプト

- 成功: 宛先 2 件・FROM・SMTP 設定（host/port/secure/auth/タイムアウト/TLS）が正しくトランスポートへ渡り、
  件名・本文に unit/result/at が入る。終了コード 0。出力は「宛先 2 件」だけで、宛先・ユーザー・パスワード・
  ホストを出さない。トランスポートは close される。
- 実 nodemailer の `jsonTransport: true` を注入しても、同じ件名・本文・宛先になる（実メールは送らない）。
- 送信失敗: 終了コード 1。例外メッセージ（宛先・`550`・SMTP ユーザー）を出さず、`code=EENVELOPE` だけを出す。
  失敗時も close する。
- 設定不正（終了コード 2・送信しない）: TO 未設定／SMTP 未設定（「設定なし」）／TO の形式不正（`.` の無いドメイン・
  空白・空要素・末尾カンマ・表示名つき・`;`・改行＝ヘッダ注入・長すぎる）／21 件以上／FROM 不正／
  SMTP ポート（abc・0・65536・小数）／SECURE（maybe・1）／USER と PASS の片方だけ／HOST の空白・改行。
- 引数不正（終了コード 2）: 個数違い・unit の改行やシェル記号・result の大文字・実在しない日付・時刻形式。
- `--help` は送信せず 0。nodemailer 未解決は exit 2（「nodemailer を解決できません」）。トランスポート生成の
  予期しない失敗は exit 1（詳細は出さない）。実機と同じ `node script.mjs` 起動でも TO 未設定は exit 2。
- 2 つのファイルが実行可能（`MIRAI_SF_NOTIFY_CMD` は `-x` を要求する）。

### 3-2. ラッパー

- notify.env の値を環境変数として渡す（引用符・CRLF を落とす）。
- SMTP 設定があるときは送信まで進む（テストは `127.0.0.1:9` の接続拒否で exit 1。秘密・宛先は出さない）。
- notify.env が無い・HOME が不正（未設定・相対パス）は exit 2。
- notify.env をシェルとして評価しない（`$(touch …)` は実行されない）。

### 3-3. 本文との接続

- 本文（`ExecStart` と同じ形で実行）→ ラッパー → メール（SMTP 未設定）で **exit 4**。
  ローカル記録 `alerts.jsonl` は 1 行残り、送信されない。

## 4. 検証（実施したこと・実測）

| 検証                                                                      | 結果                                                                        |
| ------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `pnpm typecheck`（tsconfig×3）                                            | exit 0                                                                      |
| `pnpm lint`（eslint . --max-warnings=0）                                  | exit 0                                                                      |
| `pnpm test:unit`                                                          | **57 files / 1157 tests passed**（新規 `notify-mail.test.ts` の 28 を含む） |
| 新規テスト単体                                                            | 28 tests passed                                                             |
| `bash scripts/ops/tests/onfailure-notify.test.sh`                         | **PASS 156 / FAIL 0**                                                       |
| `node scripts/secret-scan.mjs`                                            | OK（481 ファイル）                                                          |
| 実機: `env -u MIRAI_SF_NOTIFY_MAIL_TO node scripts/ops/notify-mail.mjs …` | **exit 2・送信なし**（§4-1）                                                |
| nodemailer が解決できる置き場所（node_modules を祖先に持つ一時ツリー）    | nodemailer を解決して SMTP 接続まで進む（127.0.0.1:9 で exit 1。§4-2）      |
| nodemailer が解決できない置き場所（node_modules の無いディレクトリ）      | **exit 2**・「nodemailer を解決できません」・送信なし（§4-2）               |

### 4-1. 実機での確認（TO 未設定 → exit 2・送信なし）

```text
$ cd /mnt/storage/Software-Factory/wt-b3-dev
$ env -u MIRAI_SF_NOTIFY_MAIL_TO node scripts/ops/notify-mail.mjs mirai-sf-test.service exit-code 2026-12-08T00:00:00Z
[mirai-sf-notify-mail] MIRAI_SF_NOTIFY_MAIL_TO が未設定です（送信しません）
$ echo $?
2
```

### 4-2. 置き場所と nodemailer 解決の確認（一時ディレクトリ。実機の配備物は変更していない）

```text
# node_modules を祖先に持つツリー（リリースツリー相当）→ nodemailer を解決して接続まで進む
$ tmp="$(mktemp -d)"; mkdir -p "$tmp/tree/scripts/ops"
$ cp scripts/ops/notify-mail.mjs "$tmp/tree/scripts/ops/"; ln -s "$PWD/node_modules" "$tmp/tree/node_modules"
$ MIRAI_SF_NOTIFY_MAIL_TO=ops@example.com MIRAI_SF_SMTP_HOST=127.0.0.1 MIRAI_SF_SMTP_PORT=9 \
    node "$tmp/tree/scripts/ops/notify-mail.mjs" mirai-sf-test.service exit-code 2026-12-08T00:00:00Z
[mirai-sf-notify-mail] 送信に失敗しました code=ESOCKET（詳細は表示しません）
$ echo $?   # 1（設定検証は通り、SMTP 接続で失敗した）

# node_modules の無いディレクトリ → nodemailer を解決できず exit 2（送信しない）
$ cp scripts/ops/notify-mail.mjs "$tmp/"
$ MIRAI_SF_NOTIFY_MAIL_TO=ops@example.com MIRAI_SF_SMTP_HOST=127.0.0.1 MIRAI_SF_SMTP_PORT=9 \
    node "$tmp/notify-mail.mjs" mirai-sf-test.service exit-code 2026-12-08T00:00:00Z
[mirai-sf-notify-mail] nodemailer を解決できません（送信しません。node_modules が解決できる位置に置いてください）
$ echo $?   # 2
```

テスト・上の確認の宛先はすべて作り物で、実在の SMTP・受信者・外部サービスへは送っていない。

## 5. 未実施（この worktree では行っていない）

- **実メール送信**（宛先と SMTP は所有者が決める）。SMTP の実接続（TLS・認証）も未検証。
- **実機配備**: `notify.env` の作成・更新、`notify-mail.mjs` / `notify-mail-run.sh` の配置、unit の起動。
- 本番・Staging のサービス・DB・Cloudflare の変更、integration / e2e テスト、`pnpm build`。
- main へのマージ・push（提出は worktree 内の commit まで）。
- webhook とメールの同時送信（`MIRAI_SF_NOTIFY_CMD` は 1 つ。両方送るなら中継スクリプトが必要）。

## 6. 残課題

1. **所有者の決定**: 宛先（`MIRAI_SF_NOTIFY_MAIL_TO`）と SMTP（`MIRAI_SF_SMTP_*`）。決まったら `66` §8-3 の例で
   `notify.env` を作り、`66` §8-4 の位置に 2 ファイルを置いて、§8-6 の「送信せずに確認」→ 実送信の順で確認する。
2. **実 SMTP での疎通**（STARTTLS / 465 の implicit TLS / 認証）は未検証。実送信時に確認する。
3. **`02-runbook.md` §10 への反映**はしていない（本書と `66` §8 が正本。runbook 更新は Lead の判断）。
4. 通知の重複排除（本文の再実行・手動起動）と、`Restart=always` で failed にならない unit は
   従来どおり通知されない（`64` §5-4 の残課題。メールでも同じ）。
5. `~/.local/bin` への単体コピーで運用したい場合は、webhook と違い nodemailer の解決が要る。
   リリースツリーの `current/scripts/ops/` を使うか、node_modules を解決できる配置にする（`66` §8-4）。

## 7. 切り戻し

- コミットの revert（`git revert <commit>`）で実装を戻せる（DB・migration・unit は変更していない）。
- 実機で外部送信を止めるだけなら `rm ~/.config/mirai-sf/notify.env`（本文が「notify.env が無い」で exit 0・
  送信なし）。webhook から mail への切り替えは `MIRAI_SF_NOTIFY_CMD` の 1 行だけ。

## 8. 参照

- `docs/production/66-notification-20261208.md`（通知の仕様。§8 がメール通知の実装・手順）
- `deploy/systemd/mirai-sf-onfailure.body.sh`（本文の正本・exit 0/2/3/4）
- `scripts/ops/notify-mail.mjs` / `scripts/ops/notify-mail-run.sh` / `scripts/ops/notify-mail.d.mts`
- `tests/unit/notify-mail.test.ts`
- `scripts/ops/tests/onfailure-notify.test.sh`（既存の通知仕様の回帰）
