# 失敗通知の外部送信（webhook・宛先は設定で差し替え）2026-12-08

- 目的: `mirai-sf-onfailure@.service`（失敗通知）の記録を、所有者が決めた宛先へ HTTP で送れるようにする（B2-2）。
- 範囲: リポジトリ内の実装・テスト・手順のみ。**宛先の決定・実送信・実機への配備は所有者（Lead 経由）が行う。**
  本番・Staging のサービス、DB、Cloudflare、systemd unit の配置・起動は変更していない（実行もしていない）。
- 対象 main: `d40449eb`。作業: worktree `/mnt/storage/Software-Factory/wt-b2-dev`（ブランチ `auto/b2-dev`）。
- 位置づけ: `02-runbook.md` §10（失敗通知）と `64-production-hardening-result-20261207.md` §5-3（通知先の決定）の続き。
  既定の通知先は**今もローカル記録だけ**（`alerts.jsonl` と journal err）で、本書の設定を入れた場合だけ外部へ送る。

## 1. 結論サマリ

| 項目                                 | 状態                     | 根拠                                                                                      |
| ------------------------------------ | ------------------------ | ----------------------------------------------------------------------------------------- |
| 送信スクリプト `notify-webhook.mjs`  | 追加                     | `tests/unit/notify-webhook.test.ts` の 12 tests が pass                                   |
| `MIRAI_SF_NOTIFY_CMD` 用ラッパー     | 追加（**これが実設定**） | 同上 6 tests（うち notify.env を評価しないこと・CRLF・引用符・`=`/`&` を含むパス）が pass |
| 本文 → ラッパー → webhook の接続     | 実装                     | 同上 2 tests（本文を `ExecStart` と同じ形で実行し、送信と exit 0 を確認）                 |
| メール送信 `notify-mail.mjs`（B3-2） | 追加                     | `tests/unit/notify-mail.test.ts` の 28 tests が pass                                      |
| メール用ラッパー（B3-2）             | 追加                     | 同上（notify.env を評価しない・宛先/秘密を出さない・本文 → exit 4 の接続）                |
| メールの実送信（B3-2）               | **未実施**（所有者）     | 宛先と SMTP は所有者が決める（§8-6）                                                      |
| 既存の通知仕様（本文・unit・権限）   | 変更なし                 | `scripts/ops/tests/onfailure-notify.test.sh` = PASS 156 / FAIL 0                          |
| `MIRAI_SF_NOTIFY_URL` 未設定時の動作 | 実機で確認               | exit 2・送信なし（§6-2）                                                                  |
| 宛先の決定・実送信                   | **未実施**（所有者）     | 本書は宛先を既定にしない                                                                  |
| 実機への配備（コピー・notify.env）   | **未実施**（所有者）     | 手順のみ（§4）                                                                            |

## 2. 呼び出し経路（実装の事実）

```
失敗した unit（例: mirai-sf-prod-backup.service）
  → systemd が mirai-sf-onfailure@mirai-sf-prod-backup.service を起動
    → /bin/sh -c <本文>（deploy/systemd/mirai-sf-onfailure.body.sh が正本。unit の ExecStart と同じ）
      1. ~/.local/state/mirai-sf/alerts.jsonl へ 1 行追記（{"at","unit","result"}）と journal err
      2. ~/.config/mirai-sf/notify.env を権限検査（通常ファイル・本人所有・0600 以下・親 0700・symlink 不可）
      3. notify.env から MIRAI_SF_NOTIFY_CMD の行**だけ**を awk で読む
      4. `timeout 30 "<CMD>" "<unit>" "<result>" "<at>" </dev/null >/dev/null 2>&1`
         → CMD = notify-webhook-run.sh（ラッパー）
            → notify.env から MIRAI_SF_NOTIFY_URL / MIRAI_SF_NOTIFY_TIMEOUT_MS を読む
            → node notify-webhook.mjs <unit> <result> <at>
               → 宛先へ POST（2xx だけ成功）
```

**重要な事実（実装と食い違う手順を書かないための確認）**:

- 本文が notify.env から読むのは `MIRAI_SF_NOTIFY_CMD` の 1 行だけ。**notify.env を source しない**し、
  notify.env の他の値（URL・SMTP 等）を環境変数にしない。
- unit（`mirai-sf-onfailure@.service`）には `EnvironmentFile=` が無い。したがって `MIRAI_SF_NOTIFY_URL` を
  `notify.env` に書いただけでは `notify-webhook.mjs` には届かない。
- `MIRAI_SF_NOTIFY_CMD` は「引数なしの絶対パス 1 つ」でなければならない（本文が `<unit> <result> <at>` を
  引数として渡すため）。`/usr/bin/env node …` のような引数付きの値は使えない。
- したがって**実設定はラッパー経由**: `MIRAI_SF_NOTIFY_CMD=notify-webhook-run.sh` を指定し、ラッパーが
  notify.env から URL を読んで環境変数として `notify-webhook.mjs` へ渡す。秘密は notify.env だけに置く。
- 代替案として systemd の `EnvironmentFile=`（drop-in）で notify.env を読ませる方法もあるが、**本手順では
  使わない**（unit を変更せず、既存本文の検査に一元化するため）。試していないため本書では手順にしない。

### 2-1. 2 つのファイルの役割

| ファイル                            | 何をする                                                                                                 | 置き場所（例）                          |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| `scripts/ops/notify-webhook-run.sh` | notify.env を読み、`node` を解決して `notify-webhook.mjs` を exec（シェル評価はしない）                  | `~/.local/bin/mirai-sf-notify-run.sh`   |
| `scripts/ops/notify-webhook.mjs`    | `MIRAI_SF_NOTIFY_URL` を検証して `{"at","unit","result"}` を POST。結果だけを出力（URL・秘密は出さない） | 同上ディレクトリの `notify-webhook.mjs` |

ラッパーは `$(dirname "$0")/notify-webhook.mjs` を実行するので、**2 つは同じディレクトリに置く**こと。

## 3. 仕様（実装の正本はスクリプトのコメント）

### 3-1. 環境変数

| 変数                         | 必須 | 値                                                                                                  |
| ---------------------------- | ---- | --------------------------------------------------------------------------------------------------- |
| `MIRAI_SF_NOTIFY_URL`        | 必須 | `http://` または `https://`。**クエリ（`?`）・資格情報（`user:pass@`）・フラグメント（`#`）は拒否** |
| `MIRAI_SF_NOTIFY_TIMEOUT_MS` | 任意 | 1〜30000 の整数（ミリ秒）。既定 5000。本文が `timeout 30` で打ち切るため 10000 以下を推奨           |

- URL は ASCII のまま書く（空白・制御文字は拒否）。パスにトークンを置く運用は可（例: `/hooks/<乱数>`）。
  ただし**URL 自体を秘密として扱う**（クエリを使わない理由もこれ。ログ・プロキシ・履歴に出やすい）。
- 値は `KEY=value` の形で書く。`export`・引用符・行末コメントは書かない（ラッパーは引用符と CR を落とすが、
  本文の awk は CMD の値から `"` `'` `\r` を**すべて**除去するため、パスに引用符を含めないこと）。

### 3-2. 送信内容と成功条件

- `POST <URL>`、`Content-Type: application/json`、本文は `{"at":"2026-12-08T00:00:00Z","unit":"…","result":"…"}`。
- **2xx だけ成功**。3xx は追わない（失敗）。応答本文は読まない（内容・サイズに依存しない）。
- 出力（journal へ出るのは本文が捨てる前の stderr/stdout。実際は捨てられる）:
  - 成功: `[mirai-sf-notify-webhook] 送信 OK（status=200）`
  - 失敗: `…送信に失敗しました（status=500…）` / `…（5000ms でタイムアウト）` / `…（送信先へ接続できません code=ECONNREFUSED）`
  - 設定不正: `…MIRAI_SF_NOTIFY_URL が未設定です（送信しません）` など。**URL・設定値・応答本文は出さない。**

### 3-3. 終了コード

| スクリプト | 意味                                     | 本文（`mirai-sf-onfailure`）の扱い                                            |
| ---------- | ---------------------------------------- | ----------------------------------------------------------------------------- |
| 0          | 送信 OK（2xx）                           | `外部送信 OK` を journal に出して exit 0（unit は success）                   |
| 1          | 送信失敗（接続・タイムアウト・2xx 以外） | `外部送信に失敗（exit=1。ローカル記録は済み）` → **exit 4（unit は failed）** |
| 2          | 引数・設定が不正（送信しない）           | 同上 → **exit 4（unit は failed）**                                           |

**送信に失敗してもローカル記録（`alerts.jsonl`・journal err）は先に済んでいる。** exit 4 は
「通知経路の異常」であり、失敗の記録自体は残る（`systemctl --user --failed` に `mirai-sf-onfailure@…` が出る）。

## 4. 設定手順（所有者が行う。本書では実施していない）

### 4-1. 前提（本文の検査仕様。2026-12-08 時点の実装）

- `~/.config` と `~/.config/mirai-sf`: 本人所有のディレクトリ、group/other に**書込み権限なし**、本人が探索可能（x）。
  どちらも symlink 不可。`~/.config` は通常 755 でよい（group/other の書込みが無く、x があれば通る）。
- `notify.env`: **通常ファイル**（symlink・ディレクトリ不可）・本人所有・**group/other の権限ビットなし**（0600。0640/0644/0604 等は不可）・読取可。
- `MIRAI_SF_NOTIFY_CMD`: 絶対パス・実行可能（`-x`）。値とコマンド出力は journal に出さない。

```bash
# 親ディレクトリ（本人専用。既にあるなら権限だけ確認）
install -d -m 700 ~/.config/mirai-sf
stat -c '%a %U %n' ~/.config ~/.config/mirai-sf   # 例: 755 kensan … / 700 kensan …
find ~/.config ~/.config/mirai-sf -maxdepth 0 -perm /022   # 何も出なければ OK（group/other 書込みなし）
```

### 4-2. 2 つのファイルを配置（リポジトリからコピー）

```bash
# 通知経路は「壊れたとき」に動く必要があるため、git ワークツリーに依存させない。
install -d -m 700 ~/.local/bin
install -m 700 scripts/ops/notify-webhook-run.sh ~/.local/bin/mirai-sf-notify-run.sh
install -m 700 scripts/ops/notify-webhook.mjs    ~/.local/bin/notify-webhook.mjs
sha256sum scripts/ops/notify-webhook-run.sh scripts/ops/notify-webhook.mjs \
          ~/.local/bin/mirai-sf-notify-run.sh ~/.local/bin/notify-webhook.mjs
```

- **更新時は再コピー**（コピーは自動追従しない）。上の `sha256sum` でリポジトリと一致することを確認する。
- 代替: 配備済みリリースツリー（`~/.local/share/mirai-sf-prod/current/scripts/ops/`）を指定してもよいが、
  そのリリースにこのコミットが含まれる必要がある（配備・rollback でパスの中身が変わる点に注意）。

### 4-3. `notify.env` を作る（0600）

```bash
umask 077
cat > ~/.config/mirai-sf/notify.env <<'EOF'
# 失敗通知の外部送信（mirai-sf-onfailure@.service が読む。このファイルは 0600・本人所有・リポジトリへ入れない）
MIRAI_SF_NOTIFY_CMD=/home/kensan/.local/bin/mirai-sf-notify-run.sh
MIRAI_SF_NOTIFY_URL=https://alerts.example.com/hooks/mirai-sf
MIRAI_SF_NOTIFY_TIMEOUT_MS=5000
EOF
chmod 600 ~/.config/mirai-sf/notify.env
stat -c '%a %U %n' ~/.config/mirai-sf/notify.env        # 600 kensan …（644 等なら本文が送信を拒否する）
find ~/.config/mirai-sf/notify.env -maxdepth 0 -perm /077   # 何も出なければ OK
```

- `MIRAI_SF_NOTIFY_CMD` は**ラッパー**を指定する（スクリプトを直接指定すると URL が届かず exit 2 になる）。
- `https://alerts.example.com/…` は**例**。宛先は所有者が決める（このリポジトリは既定の宛先を持たない）。
- 受信側の要件: 2xx を返す・リダイレクトしない・本文は `{"at","unit","result"}` の JSON として扱う。
  Slack の Incoming Webhook は `text` を要求するため、本スクリプトの JSON をそのままは受け取れない（中継が必要）。

### 4-4. 有効化の確認（送信せずに確認する）

```bash
# 1. URL が無い状態の設定検査（送信しない。exit 2）
env -u MIRAI_SF_NOTIFY_URL ~/.local/bin/notify-webhook.mjs mirai-sf-test.service exit-code 2026-12-08T00:00:00Z
echo $?   # 2

# 2. ラッパーが notify.env を読めているかの確認（宛先 URL は表示されない）
~/.local/bin/mirai-sf-notify-run.sh mirai-sf-test.service exit-code 2026-12-08T00:00:00Z
echo $?   # 0=送信 OK（＝実際に送信される）/ 1=送信失敗 / 2=設定不正
```

- 上の 2 は**実際に宛先へ送信する**。送ってよいか（宛先の準備・周知）を確認してから実行する。
- 監視対象の unit を落とさずに、通知 unit だけを起動して経路を確認する場合（これも実送信）:
  ```bash
  systemctl --user start mirai-sf-onfailure@test.service
  journalctl --user -u 'mirai-sf-onfailure@test.service' -n 5 --no-pager   # 「外部送信 OK」なら成功
  ```
- **切り戻し（外部送信を止める）**: `rm ~/.config/mirai-sf/notify.env`（本文が「notify.env が無い」として
  exit 0・送信なしに戻る。unit は failed にならない）。ラッパーや unit の変更は不要。

## 5. 宛先の例

### 5-1. webhook（本実装の対象）

- 受信側は 2xx を返すこと。3xx は追わない（失敗扱い）。応答本文は読まない。
- 本文（例）: `{"at":"2026-12-08T00:00:00Z","unit":"mirai-sf-prod-backup.service","result":"exit-code"}`
- 認証は URL のパス（推測不能な値）で行う。クエリ・基本認証は実装が拒否する。
- 受信側は `unit`・`result` を**外部入力として検証**する（本文が形式を保証するが、受信側で長さ・文字種を確認する）。

### 5-2. メール（SMTP・実装済み）

- 実装は `scripts/ops/notify-mail.mjs`（nodemailer）とラッパー `scripts/ops/notify-mail-run.sh`。
  設定・置き場所・終了コードは **§8** を参照する。
- 秘密（SMTP のユーザー・パスワード）は `notify.env` だけに置く。コマンドライン引数・unit・リポジトリに書かない
  （`ps` で見える）。
- `MIRAI_SF_NOTIFY_CMD` をメール用ラッパーに差し替える（**webhook と排他。どちらか 1 つ**。両方送るなら
  中継スクリプトを作る）。
- **実メールの送信は未実施**（宛先と SMTP は所有者が決める。§8-6）。

## 6. 検証（実施したこと・していないこと）

### 6-1. 実施した検証

| 検証                                                                               | 結果                                                                                 |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `pnpm exec vitest run --config vitest.config.ts tests/unit/notify-webhook.test.ts` | 20 tests passed（スクリプト 12・ラッパー 6・本文接続 2）                             |
| 既存の通知仕様の回帰 `bash scripts/ops/tests/onfailure-notify.test.sh`             | PASS 156 / FAIL 0（本文・unit・権限検査は変更なし）                                  |
| 実機（Node 22.22.3）で URL 未設定実行                                              | exit 2、送信なし（§6-2）                                                             |
| systemd の既定 PATH（`/usr/local/sbin:…:/usr/bin:…`）で shebang 起動               | `/usr/bin/node` v20.20.2 で送信 OK（status=200、宛先はローカル）。本文は PATH を継承 |
| タイムアウト・接続拒否・500・302・204・設定不正・引数不正                          | テストで確認（§6-1 の vitest）                                                       |

### 6-2. 実機での確認（`MIRAI_SF_NOTIFY_URL` 未設定 → exit 2・送信なし）

```text
$ cd /mnt/storage/Software-Factory/wt-b2-dev
$ env -u MIRAI_SF_NOTIFY_URL node scripts/ops/notify-webhook.mjs mirai-sf-test.service exit-code 2026-12-08T00:00:00Z
[mirai-sf-notify-webhook] MIRAI_SF_NOTIFY_URL が未設定です（送信しません）
$ echo $?
2
```

テスト内の宛先はすべて `127.0.0.1` のローカル HTTP サーバで、**外部への送信はしていない**。

### 6-3. 実施していないこと

- 実際の宛先への送信（宛先が未決定。所有者が決めて §4-4 で確認する）。
- 実機への配備（`~/.local/bin` へのコピー、`notify.env` の作成、unit の起動）。
- メール（SMTP）の実送信（実装・テストは §8。宛先と SMTP が未決定のため、実メールは送っていない）。
- systemd の `EnvironmentFile=` を使う方式の検証（本書では採用しない。§2）。

## 7. 運用・注意

- **失敗の見え方**: 送信失敗・設定不正は本文が exit 4 にして通知 unit を failed にする。
  `systemctl --user --failed`、`journalctl --user -p err -t mirai-sf-onfailure`、
  `node scripts/ops/alerts-report.mjs`（ダイジェスト）で確認する。失敗の記録自体は `alerts.jsonl` に残る。
- **秘密の扱い**: `notify.env` は 0600・本人所有・リポジトリ/PR/ログ/画面へ出さない。URL を漏えいした可能性が
  あるときは受信側で URL（パス）をローテーションし、`notify.env` を更新する。
- **通知の重複**: 本文の再実行や `mirai-sf-onfailure@test.service` の手動起動でも同じ内容が送られる
  （受信側で重複を許容するか、`at`＋`unit` で重複排除する）。
- **対象 unit**: 通知が有効なのは `OnFailure=mirai-sf-onfailure@%n.service` を持つ unit だけ
  （`02-runbook.md` §10 の 5 unit＋今回追加分）。`Restart=always` で再起動する unit は failed にならないため
  通知されない（`64` §5-4 の残課題）。

## 8. メール通知（実装・2026-12-08 追加 / B3-2）

- 目的: `MIRAI_SF_NOTIFY_CMD` の送信先を HTTP webhook ではなくメール（SMTP）にできるようにする。
- 範囲: リポジトリ内の実装・テスト・手順のみ。**SMTP の用意・実メール送信・実機への配備は未実施**（所有者）。
- 対象 main: `054c478a`。作業: worktree `/mnt/storage/Software-Factory/wt-b3-dev`（ブランチ `auto/b3-dev`）。
- 実装の正本はスクリプトのコメント（`scripts/ops/notify-mail.mjs`）。以下は運用手順としての要約。

### 8-1. 構成

| ファイル                         | 役割                                                                                      |
| -------------------------------- | ----------------------------------------------------------------------------------------- |
| `scripts/ops/notify-mail.mjs`    | unit/result/at を受け、nodemailer で 1 通送る。`createTransport` は注入可能（テスト用）。 |
| `scripts/ops/notify-mail-run.sh` | notify.env を「値として」読み、`node notify-mail.mjs` を exec（シェル評価しない）。       |
| `scripts/ops/notify-mail.d.mts`  | 上記 .mjs の型（テストが import する）。                                                  |
| `tests/unit/notify-mail.test.ts` | 28 tests（成功・送信失敗・設定不正・宛先検証・秘密非出力・ラッパー・本文接続）。          |

### 8-2. 環境変数（notify.env にだけ書く）

| 変数                        | 必須                 | 値                                                                                                         |
| --------------------------- | -------------------- | ---------------------------------------------------------------------------------------------------------- |
| `MIRAI_SF_NOTIFY_MAIL_TO`   | 必須                 | カンマ区切りのメールアドレス（1〜20 件）。空白は区切りの前後だけ許す。                                     |
| `MIRAI_SF_NOTIFY_MAIL_FROM` | 任意                 | 既定 `mirai-sf@localhost`。                                                                                |
| `MIRAI_SF_SMTP_HOST`        | 必須（メール送信時） | SMTP ホスト。未設定は「設定なし」= 送信せず exit 2。                                                       |
| `MIRAI_SF_SMTP_PORT`        | 任意                 | 1〜65535。既定 587。                                                                                       |
| `MIRAI_SF_SMTP_SECURE`      | 任意                 | `true` / `false`。既定 `false`（STARTTLS）。                                                               |
| `MIRAI_SF_SMTP_REQUIRE_TLS` | 任意                 | `true` / `false`（`1` / `0`）。既定 `true`（STARTTLS を強制）。平文のテスト用 SMTP にだけ `0` を指定する。 |
| `MIRAI_SF_SMTP_USER`        | 任意                 | 設定するときは `MIRAI_SF_SMTP_PASS` も必要（片方だけは設定不正）。                                         |
| `MIRAI_SF_SMTP_PASS`        | 任意                 | 設定するときは `MIRAI_SF_SMTP_USER` も必要。                                                               |

### 8-3. notify.env の設定例

```bash
# 既存の notify.env（0600）に追記する。webhook を使う場合は MIRAI_SF_NOTIFY_URL 側だけを残す。
MIRAI_SF_NOTIFY_CMD=/home/kensan/.local/share/mirai-sf-prod/current/scripts/ops/notify-mail-run.sh
MIRAI_SF_NOTIFY_MAIL_TO=ops@example.com
MIRAI_SF_NOTIFY_MAIL_FROM=mirai-sf@example.com
MIRAI_SF_SMTP_HOST=smtp.example.com
MIRAI_SF_SMTP_PORT=587
MIRAI_SF_SMTP_SECURE=false
MIRAI_SF_SMTP_USER=CHANGE_ME
MIRAI_SF_SMTP_PASS=CHANGE_ME
```

- `MIRAI_SF_NOTIFY_CMD` は**ラッパー**の絶対パス（スクリプトを直接指定すると設定が届かず exit 2）。
- 秘密は notify.env だけ。値は `KEY=value` で書き、`export`・引用符・行末コメントは書かない
  （ラッパーは引用符と CR を落とすが、パスワードに引用符を含めない）。
- ログ（journal）に出るのは結果と宛先の件数だけ。アドレス全文・SMTP ユーザー・パスワード・ホストは出さない。
  件名・本文も unit/result/at だけ（スタックを入れない）。

### 8-4. ラッパーの置き方（nodemailer が解決できる位置）

- `notify-mail.mjs` は nodemailer（`package.json` の dependencies）を使うため、**node_modules が解決できる位置**に置く。
  例: `~/.local/share/mirai-sf-prod/current/scripts/ops/`（`current/node_modules` がある）。
- **2 つは同じディレクトリ**に置く（ラッパーは `$(dirname "$0")/notify-mail.mjs` を実行する）。
- `~/.local/bin` へ単体コピーすると nodemailer を解決できず exit 2（「nodemailer を解決できません」）。
  webhook は依存なしで `~/.local/bin` に置けるが、mail は置き場所が違う。
- 実機で確認したこと（2026-12-08、Node 22.22.3）:
  - node_modules を祖先に持つ一時ツリーにコピーして実行 → nodemailer を解決して SMTP 接続まで進む（接続拒否で exit 1）。
  - node_modules の無いディレクトリにコピーして実行 → exit 2・「nodemailer を解決できません」・送信なし。

### 8-5. `MIRAI_SF_NOTIFY_CMD` にどちらを指定するか

- **webhook か mail のどちらか 1 つ**。unit は `MIRAI_SF_NOTIFY_CMD` を 1 つだけ実行する。
- webhook: `.../notify-webhook-run.sh`（依存なし。`~/.local/bin` に置ける）
- mail: `.../notify-mail-run.sh`（nodemailer が解決できるリリースツリー内）
- 切り替えは notify.env の `MIRAI_SF_NOTIFY_CMD` の 1 行だけ。`MIRAI_SF_NOTIFY_URL` と `MIRAI_SF_SMTP_*` は
  同時に書いても、選んだラッパーが読む方だけを使う（両方送る仕組みは無い）。
- 外部送信を止めるとき: `rm ~/.config/mirai-sf/notify.env`（本文が「notify.env が無い」で exit 0・送信なし）。

### 8-6. 終了コード・失敗時の見え方・未実施のこと

| 終了コード | 意味                                              | 本文（`mirai-sf-onfailure`）の扱い                                            |
| ---------- | ------------------------------------------------- | ----------------------------------------------------------------------------- |
| 0          | 送信 OK                                           | `外部送信 OK` を journal に出して exit 0（unit は success）                   |
| 1          | 送信失敗（接続・認証・SMTP の拒否など）           | `外部送信に失敗（exit=1。ローカル記録は済み）` → **exit 4（unit は failed）** |
| 2          | 引数・設定が不正（送信しない。SMTP 未設定もここ） | 同上 → **exit 4（unit は failed）**                                           |

- 送信に失敗してもローカル記録（`alerts.jsonl`・journal err）は先に済んでいる。exit 4 は「通知経路の異常」で、
  `systemctl --user --failed` に `mirai-sf-onfailure@…` が出る。
- **実メールの送信は未実施**（宛先と SMTP は所有者が決める）。ラッパーを実行すると実メールが送られるので、
  送ってよいと決めてから行う。送信せずに確認できるのは次の 2 つ（どちらも exit 2・送信なし）:

```bash
env -u MIRAI_SF_NOTIFY_MAIL_TO node scripts/ops/notify-mail.mjs mirai-sf-test.service exit-code 2026-12-08T00:00:00Z
echo $?   # 2

env -u MIRAI_SF_SMTP_HOST MIRAI_SF_NOTIFY_MAIL_TO=ops@example.com \
  node scripts/ops/notify-mail.mjs mirai-sf-test.service exit-code 2026-12-08T00:00:00Z
echo $?   # 2
```

## 9. 参照

- `deploy/systemd/mirai-sf-onfailure.body.sh`（本文の正本・検査仕様・exit 0/2/3/4）
- `deploy/systemd/mirai-sf-onfailure@.service`（unit。ExecStart は本文から生成）
- `scripts/ops/notify-webhook.mjs` / `scripts/ops/notify-webhook-run.sh`
- `scripts/ops/notify-mail.mjs` / `scripts/ops/notify-mail-run.sh` / `scripts/ops/notify-mail.d.mts`（§8）
- `tests/unit/notify-webhook.test.ts`
- `tests/unit/notify-mail.test.ts`
- `scripts/ops/tests/onfailure-notify.test.sh`（既存の通知仕様の回帰）
- `72-batch3-notification-20261208.md`（メール通知の実装・検証・未実施・残課題）
- `02-runbook.md` §10、`64-production-hardening-result-20261207.md` §5-3
