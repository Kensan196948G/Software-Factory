# 本番業務受入の半自動化（2026-12-08）

- 目的: 本番の業務受入（`61` §3 ケースS / §4 ケースB）を、人間の OTP ログイン後の `storageState` を使って Playwright で半自動化する。
- 実装: `tests/e2e/prod-acceptance.spec.ts`（新規）。
- 状態: **準備済み・本番の業務フローは未実行**。このバッチでは依頼の作成・承認を一度も行っていない（OTP ログインも行っていない。本番への操作は healthz の読み取りのみ）。
- 関連: `61`（実施シート）、`03` §4.2/§4.3（手順の正本）、`42`（2 アカウント運用）、`51`（承認 E2E の層①/②/③）。

## 1. 何を自動化し、何を自動化しないか

| 61 の手順                        | この spec での扱い                                                           |
| -------------------------------- | ---------------------------------------------------------------------------- |
| S-1 承認者が自分の依頼を作成     | 自動（承認者アカウントで UI 登録、承認者に自分を指定）                       |
| S-2 自己承認が拒否される         | 自動（画面で試行 → トースト、さらに API で HTTP 403 / `ERR-105` を直接確認） |
| S-3 状態・版が変わらない         | 自動（API で取り直し、状態 `wait`・版・`order_version=0` を確認）            |
| B-1 利用者が依頼を作成           | 自動（受付番号 `REQ-YYYY-NNNN` を取得）                                      |
| B-2 承認者（別アカウント）が承認 | 自動（画面から青で承認。`order_version=1` をサーバと画面で確認）             |
| B-3 利用者に承認済みが見える     | 自動（一覧から開き、状態「承認済み」・注文書 版1・注文書 API を確認）        |
| B-4 監査ログの確認               | **自動化しない**（管理者の監査参照。手動で行う）                             |
| 注文書のダウンロード             | **自動化しない**（画面の注文書タブ表示まで。ダウンロードは手動で行う）       |
| OTP ログイン                     | **自動化しない**（人間が行う。この spec は OTP を受け取らない・入力しない）  |
| 取消・後片付け                   | **自動化しない**（作った依頼は削除しない。受入記録として残す。`61` §4・§6）  |

## 2. 安全弁（環境変数が無ければ全テスト skip）

| 環境変数                         | 必須 | 意味                                                                                           |
| -------------------------------- | ---- | ---------------------------------------------------------------------------------------------- |
| `MIRAI_SF_ACCEPT_BASE_URL`       | 必須 | 本番の URL。既定の許可ホストは `sf-prod.mirai-dx-platform.com`。                               |
| `E2E_ACCEPT_AUTH_DIR`            | 必須 | `requester.json` / `approver.json` を置くディレクトリ（リポジトリ外・0700、ファイルは 0600）。 |
| `E2E_NO_SERVER`                  | 推奨 | `1` で Playwright 設定のローカル API 起動を止める（本番 URL だけを使う）。                     |
| `MIRAI_SF_ACCEPT_EVIDENCE_DIR`   | 任意 | 証跡の出力先（既定 `test-results/prod-acceptance-<UTC時刻>/`）。                               |
| `MIRAI_SF_ACCEPT_ALLOW_ANY_BASE` | 任意 | `1` のときだけ本番ホスト以外を許可する（演習用。通常は使わない）。                             |

- 2 つの必須変数がどちらか欠けると、`test.skip` により **2 テストとも skip** する。通常の CI（`pnpm exec playwright test`）はこの状態なので、本番を叩かない。
- 通常の CI でも `--list` には 2 テストが載り、実行時は skip として数えられる（`82 tests in 12 files` のうち 2 件）。CI の e2e ステップ名・件数コメントは統合 PR #237 で 82 tests / 81 シナリオに更新済み。
- 必須変数が揃っていても、URL が本番ホストでなければ **テストを 1 件も作らずにエラー終了** する（誤爆防止）。
- spec は依頼を作る前に `/api/meta` で `environment=production`・`authMode=access`・`allowSelfApproval=false` を確認する。どれかが違えば依頼を作らずに失敗する（設定差異を成功扱いにしない）。
- 依頼者と承認者の利用者 ID が同じなら失敗する（別人 2 アカウントが前提。`61` §1）。

## 3. 事前準備（人間の OTP ログイン）

OTP は本人が受信して入力する。エージェントは代行しない（`42` §1・§7）。既存の `tests/e2e/approval/env/otp-login.ts` をそのまま使う。

- 作るデータは**作り物だけ**。件名の先頭は `【本番受入・架空データ】` とし、日時とケース名を付ける（`03` §4.1）。依頼本文・合格条件・対象・対象外に、実在の顧客名・個人情報・実案件の内容を入れない。

```bash
# 1) リポジトリ外に、この受入専用のディレクトリを作る（既存の承認 E2E の状態を上書きしない）
umask 077
export E2E_ACCEPT_AUTH_DIR="$HOME/.config/mirai-sf/e2e-auth-accept"
mkdir -p "$E2E_ACCEPT_AUTH_DIR"

# 2) 人間が headed ブラウザで OTP ログインする（2 アカウント分。最大 10 分待ち）
cd /mnt/storage/Software-Factory/wt-b2-qa   # 実装を含む worktree
E2E_BASE_URL=https://sf-prod.mirai-dx-platform.com \
E2E_LAYER=prod \
E2E_AUTH_DIR="$E2E_ACCEPT_AUTH_DIR" \
E2E_ADMIN_STATE="$E2E_ACCEPT_AUTH_DIR/approver.json" \
E2E_USER_STATE="$E2E_ACCEPT_AUTH_DIR/requester.json" \
pnpm -s exec tsx tests/e2e/approval/env/otp-login.ts
```

- 保存されるファイルは `approver.json`（承認者）と `requester.json`（依頼者）。`otp-login.ts` はログイン後に `#nav` と `/api/auth/me` を確認してから `storageState` を 0600 で保存する。
- 既存の `~/.config/mirai-sf/e2e-auth/{admin,user}.json` を使う場合は、リポジトリ外で `approver.json` / `requester.json` にコピーする（コピーも 0600 にする）。
- `storageState` は**生きた資格情報**である。内容を表示・チャット・文書・commit に貼らない。受入が終わったら削除するか、期限まで厳重に保管する。
- 権限の確認（内容は表示しない）:

```bash
stat -c '%a %n' "$E2E_ACCEPT_AUTH_DIR" "$E2E_ACCEPT_AUTH_DIR"/*.json
# 期待: ディレクトリ 700、ファイル 600
```

- OTP ログインが失敗した場合（`#nav` が出ない・別アカウントになる）は、認証を弱めずに中止する（`03` §3.3）。

### 実施直前に記録するもの

- 本番の commit（`61` §8 の記録票に書く）: 画面または `curl -s http://127.0.0.1:8783/healthz`（本番ホスト上・読み取りのみ）。
- 実施日時、実行者 A/B（文書にはメールアドレスを書かない。`42` §1）。

## 4. 実行コマンド

```bash
cd /mnt/storage/Software-Factory/wt-b2-qa

E2E_NO_SERVER=1 \
MIRAI_SF_ACCEPT_BASE_URL=https://sf-prod.mirai-dx-platform.com \
E2E_ACCEPT_AUTH_DIR="$HOME/.config/mirai-sf/e2e-auth-accept" \
pnpm exec playwright test tests/e2e/prod-acceptance.spec.ts \
  --project=chromium --no-deps --reporter=line
```

- `--no-deps`: 通常の E2E の `setup`（ローカル password ログイン）を走らせない。この spec は 2 役の `storageState` から自分でコンテキストを作る。
- `E2E_NO_SERVER=1`: ローカル API（`127.0.0.1:8781`）を起動しない。本番 URL だけを使う。
- 本番を叩くため、**通常の CI やローカルの `pnpm test:e2e` では実行しない**。

## 5. 判定

| ケース | PASS の条件（実測）                                                                                                     |
| ------ | ----------------------------------------------------------------------------------------------------------------------- |
| B      | B のテストが pass。受付番号が出る／承認済み／`order_version=1`（サーバ・画面）／依頼者から承認済みと注文書 版1 が見える |
| S      | S のテストが pass。自己承認が画面で通らない／API が HTTP 403・`ERR-105`／状態 `wait`・版・`order_version` が不変        |
| 全体   | 上記 2 テストが pass し、Playwright の終了コードが 0。証跡 JSON とスクリーンショットが残っている                        |

- 失敗したら**その時点で中止**し、依頼を削除しない（`61` §6）。受付番号・状態・版・スクリーンショットを記録して所有者へ報告する。
- 画面の表示だけでなく、`GET /api/requests/:id` と `GET /api/requests/:id/order` の実測で判定する（`03` §4.3 手順7）。
- 自己承認は画面の抑止ではなく、サーバの `403 / ERR-105` を直接確かめる（`03` §4.2 手順5・6）。

## 6. 証跡

実行すると、既定では `test-results/prod-acceptance-<UTC時刻>/` に次を残す（`test-results/` は `.gitignore` 済み）。

| ファイル                                     | 内容                                                                              |
| -------------------------------------------- | --------------------------------------------------------------------------------- |
| `run.json`                                   | 実行全体のサマリ（URL・開始/終了・テストごとの状態）。メール・Cookie は含めない。 |
| `B-....json` / `S-....json`                  | 受付番号、状態、版、`order_version`、画面/API の実測値。                          |
| `*-failure.png`                              | 失敗したときの依頼者・承認者の画面（フルページ）。                                |
| `test-results/.../attachments`（Playwright） | 失敗時のスクリーンショット添付。                                                  |

- `61` §8 の記録票には、実施日時・実行者・受付番号・注文書の版・判定・証跡パスを記入する。
- 個人情報・実データ・メールアドレス・`storageState` の中身はリポジトリにも文書にも入れない。

## 7. 61 との対応（未実施の明示）

- この spec は `61` §3（S-1〜S-3）と §4 の B-1〜B-3 に対応する。**B-4（監査ログ）と注文書のダウンロードは対象外**で、手動で行う。
- **2026-12-08 時点で、この spec は本番に対して一度も実行していない**。このバッチでは OTP ログインを行っておらず、`storageState` も作成していない。`61` §8 の記録票は空欄のままである。
- したがって、本番の業務受入（`43` P0-1）は**未実施のまま**であり、この spec の追加はその代替ではない。

## 8. このバッチで実行した検証（本番を叩かない範囲）

| 検証                                                                                                      | 結果                                                      |
| --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `pnpm exec playwright test --list`                                                                        | 82 tests in 12 files（この spec の 2 テストを含む）       |
| 環境変数なしで `pnpm exec playwright test tests/e2e/prod-acceptance.spec.ts --project=chromium --no-deps` | **2 skipped / exit 0**（`Running 2 tests` → `2 skipped`） |
| 本番以外の URL を指定して `--list`                                                                        | ホスト検査でエラー終了（テストを 1 件も作らない）         |
| `pnpm typecheck` / `pnpm lint`                                                                            | exit 0                                                    |
| 本番への実行                                                                                              | **未実施**（OTP が無いため）                              |

## 9. 限界・残リスク

1. **人間の OTP と承認判断の代替ではない**。OTP は本人が入力し、承認の最終判断は人が行う（`42` §1）。
2. 画面のセレクタは既存の承認 E2E（`tests/e2e/approval/fixtures/station.ts`）と同じ。画面の変更で壊れ得る。
3. Chromium のみ。Chrome/Edge の実機確認（`43` P1-8）は別途必要。
4. Cloudflare Access のセッションが実行中に切れると失敗する。その場合は OTP を取り直す。
5. 作った依頼は残る（2〜3 件）。廃止する場合は所有者と確認して理由付きで取消す（削除しない）。
6. B-4（監査）と注文書のダウンロードは未自動化。`61` の合格判定には手動確認を加える。
7. 本番 DB・監査の直接確認は行わない。判定は API と画面の実測に限る。

## 10. 参照

- `docs/production/61-production-acceptance-sheet-20261129.md`（受入シート・記録票）
- `docs/production/03-business-acceptance-and-operations.md` §4（手順の正本）
- `docs/production/42-business-acceptance-plan-20261113.md`（2 アカウント運用・合格条件）
- `docs/production/51-approval-e2e-20261118.md`（層②③の OTP ログインの仕組み）
- `tests/e2e/approval/README.md`（`otp-login.ts` / `E2E_AUTH_DIR` の既存の使い方）
- `tests/e2e/approval/env/otp-login.ts`（`E2E_ADMIN_STATE` / `E2E_USER_STATE`）
- `tests/e2e/prod-acceptance.spec.ts`（実装）
