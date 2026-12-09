# 本番（Production）運用手順

対象: 本番環境の構築・リリース・バックアップ・復元・ロールバック・監視。

ログイン・2人目の登録・自己承認拒否・注文書までの限定受入と運用残課題の対応案は [本番業務受入と運用残課題の実施計画](03-business-acceptance-and-operations.md) を参照する。
前提: `docs/production/00-adr.md`（案A）と `01-staging-acceptance.md`。**公開（DNS / Access）は最後**に行う。

> 本書は手順書であり、実施の許可ではない。公開ホスト名の作成と本番DBの作成は、
> ADR §8 の決定（Y/N）を記録してから行う。

## 1. 構成（Staging との分離）

| 項目         | Staging（現行）                   | 本番（この手順）                                   |
| ------------ | --------------------------------- | -------------------------------------------------- |
| ホーム       | `~/.local/share/mirai-sf`         | `~/.local/share/mirai-sf-prod`                     |
| 設定         | `~/.config/mirai-sf/preview.conf` | `~/.config/mirai-sf/prod.conf`（0600）             |
| DB           | `mirai_sf`                        | `mirai_sf_prod`                                    |
| 待受         | `127.0.0.1:8782`                  | `127.0.0.1:8783`                                   |
| systemd      | `mirai-sf-api` ほか               | `mirai-sf-prod-api` / `-backup` / `-restore-drill` |
| healthz      | `http://127.0.0.1:8782/healthz`   | `http://127.0.0.1:8783/healthz`                    |
| worker       | 動かす（Sandbox のみ）            | **動かさない**（ADR §8-10）                        |
| 公開ホスト名 | `sf.mirai-dx-platform.com`        | `sf-prod.mirai-dx-platform.com`（決定後）          |

本番の値は `prod.conf` だけに置く。Staging の `preview.conf` と共用しない。

## 2. 事前準備（1回だけ）

```bash
# 1. 本番DB（additive migration のみ。破壊的操作はしない）
createdb -O "$USER" mirai_sf_prod
DATABASE_URL='postgresql:///mirai_sf_prod?host=/var/run/postgresql' \
MIGRATION_DATABASE_URL='postgresql:///mirai_sf_prod?host=/var/run/postgresql' \
  pnpm exec tsx scripts/db.ts migrate
# 見本データ（`seed`）は本番では実行しない。ただしマスタは必須（依頼の dept_code が
# department への FK のため、空だと受付できない）。マスタと管理者だけを登録する:
MIRAI_SF_ENV_FILE=~/.config/mirai-sf/prod.conf node scripts/ops/with-env.mjs pnpm exec tsx scripts/db.ts seed:master
MIRAI_SF_ENV_FILE=~/.config/mirai-sf/prod.conf node scripts/ops/with-env.mjs pnpm exec tsx scripts/db.ts seed:admin
MIRAI_SF_ENV_FILE=~/.config/mirai-sf/prod.conf node scripts/ops/with-env.mjs pnpm exec tsx scripts/db.ts verify

# 2. 設定（0600。値をシェルの履歴・ログへ出さない）
install -m 600 /dev/null ~/.config/mirai-sf/prod.conf
$EDITOR ~/.config/mirai-sf/prod.conf
```

`prod.conf` の必須項目（例。値はここに書かない）:

```
NODE_ENV=production
APP_ENV=production
PORT=8783
HOST=127.0.0.1
APP_BASE_URL=https://sf-prod.mirai-dx-platform.com
DATABASE_URL=postgresql:///mirai_sf_prod?host=/var/run/postgresql
SESSION_SECRET=<32 バイト以上の乱数>
ORIGIN_SHARED_SECRET=<Cloudflare Worker 経由の確認に使う値>
REQUIRE_ORIGIN_SECRET=1
COOKIE_SECURE=1
TRUST_PROXY=1
AUTH_MODE=access
ACCESS_ALLOWED_DOMAIN=mirai-const.co.jp
ACCESS_ALLOWED_EMAILS=<公開承認者のメール（ドメインで足りない場合）>
ALLOW_SELF_APPROVAL=0
ALLOW_IMPORT=0
MAIL_MODE=off
SEED_ADMIN_EMAIL=<管理者メール>
SEED_ADMIN_PASSWORD=<初期パスワード>
APP_VERSION=0.1.0
GITHUB_REPO=Kensan196948G/Software-Factory
# オフサイト（ADR §8-7: Cloudflare R2）。dump と manifest を非公開バケットへ送る
MIRAI_SF_OFFSITE_CMD=scripts/ops/offsite-r2.mjs
MIRAI_SF_R2_BUCKET=mirai-sf-prod-backups
MIRAI_SF_R2_PREFIX=mirai_sf_prod
```

- 本番の決定は `docs/production/00-adr.md` §8.1（2026-11-03）にある。**公開の直前に「公開前に再確認」の項目を 1 行で確認する**。
- `AUTH_MODE=access` を使う場合、`ACCESS_TEAM_DOMAIN` / `ACCESS_AUD` を設定すると JWT 検証が必須になる（`docs/deployment.md` §3-1）。**公開前に必ず設定する**。
- `ALLOW_SELF_APPROVAL=0` は本番の統制（ERR-105）。承認者を別ユーザーで用意する。
- `ALLOW_IMPORT=0`（全件置換の取込を本番で許可しない）。必要になった時だけ一時的に許可し、監査に残す。
- `MIRAI_SF_OFFSITE_CMD` は `backup.sh` の送信フック。未設定ならローカルのみ（RPO 1 時間の決定に反するため、本番では必ず設定する）。

## 3. リリース

```bash
cd /mnt/storage/Software-Factory/Software-Factory
git switch main && git pull --ff-only
SHA=$(git rev-parse HEAD)

# 0. 前提: pnpm の版（このホストは 12.x）。ビルドスクリプトの許可は
#    pnpm-workspace.yaml の allowBuilds（pnpm 11 以降）と package.json の
#    pnpm.onlyBuiltDependencies（pnpm 10 以前）の両方で管理する。
#    失敗時は docs/production/21-staging-autofollow-pnpm12-20261106.md を参照。
pnpm --version

# 1. 計画の確認（リリース成果物・DB・サービスを変更しない。fetch による refs 更新のみ）
pnpm ops:prod:release --dry-run "$SHA"

# 2. 展開・ビルド・事前バックアップ・migration・current 作成（再起動しない）
pnpm ops:prod:release --no-restart "$SHA"

# 3. unit の配置（初回だけ）
cp deploy/systemd/mirai-sf-prod-api.service deploy/systemd/mirai-sf-prod-backup.service \
   deploy/systemd/mirai-sf-prod-backup.timer deploy/systemd/mirai-sf-prod-restore-drill.service \
   deploy/systemd/mirai-sf-prod-restore-drill.timer ~/.config/systemd/user/
systemctl --user daemon-reload

# 4. 切替（current を指す unit で再起動し、healthz の commit を確認）
systemctl --user enable --now mirai-sf-prod-api.service
systemctl --user restart mirai-sf-prod-api.service
curl -fsS http://127.0.0.1:8783/healthz

# 5. 定期ジョブ
systemctl --user enable --now mirai-sf-prod-backup.timer mirai-sf-prod-restore-drill.timer
systemctl --user start mirai-sf-prod-backup.service
systemctl --user start mirai-sf-prod-restore-drill.service
journalctl --user -u mirai-sf-prod-backup -u mirai-sf-prod-restore-drill -n 40 --no-pager
```

2 回目以降は `pnpm ops:prod:release "$SHA"` だけでよい。`/healthz` が失敗すると**前のリリースへ自動で戻る**（DB は戻さない）。

**本番 release は exact-main CI 成功が必須**（2026-11-05 追加）。`prod-release.sh`（→ `release.sh`）は main に含まれることを確認した後、解決した 40 桁 SHA で `scripts/ops/check-release-ci.mjs` を実行し、その SHA の push/main `ci.yml` の最新 attempt と必須 job（quality / e2e / docker）が成功していなければ、リリース成果物・DB・サービスを変更せずに終了する（変更は `git fetch` による refs 更新のみ）。

| ゲートの結果                                                      | 本番 release の終了コード | 対応                                                     |
| ----------------------------------------------------------------- | ------------------------- | -------------------------------------------------------- |
| 0（確認済み）                                                     | 展開へ進む                | —                                                        |
| 75（run 未作成・実行中・attempt が cancelled/stale・再 run race） | 75（配備しない）          | CI の完了を待って同じ SHA で再実行する                   |
| 1（失敗・必須 job 欠落/skipped・API 情報不足・照会エラー）        | 1（配備しない）           | CI を直して main へ入れ直す。`gh auth status` も確認する |

- `--dry-run` でもゲートを照会し、結果を `[dry-run] exact-main CI ゲート: …` として表示するだけ（終了コードには反映しない）。配備前の確認に使う。
- override / bypass のフラグ・環境変数は無い（fail-closed）。`MIRAI_SF_RELEASE_CI_GATE=0` を渡しても、`prod-release.sh` と本番ホーム（`*-prod`）では無効化できない。
- Staging の `release.sh` 単独利用（手動）は従来どおりゲートを実行しない。Staging 自動配備は `staging-autofollow.sh` が同じゲートを通してから `release.sh` を呼ぶ（`06-staging-parity-and-autofollow.md`）。
- 検証: `pnpm test:ops`（`scripts/ops/tests/prod-release-ci-gate.test.sh`。偽 gh で 0 / 75 / 1・dry-run・Staging 非適用を確認）。

## 4. 受入チェックリスト（本番切替後）

**機械的に確認できる項目（1・2・9 の一部）は `pnpm ops:prod:acceptance <SHA>` でまとめて検証できる**（2026-11-06 追加）。healthz/readyz・commit 一致・unit 状態・起動以降の 5xx・healthcheck の状態・R2 の直近世代を一度に確認し、全項目 PASS なら exit 0、FAIL があれば exit 1、引数不正は exit 2 を返す。下表の 4〜8（人の操作・業務フロー）は従来どおり個別に実施する。

**デプロイ直後の `healthCommit` の 5 分窓**: healthcheck は 5 分間隔のため、切替直後は `healthcheck.json` の `healthCommit` が旧 SHA のことがある。`ops:prod:acceptance` は healthCommit 一致を検査するので、healthcheck を 1 回実行するか次の 5 分実行を待つ（詳細は `03` §4.5）。バッチ7で `--wait-healthcheck <秒>` を追加済み（15 秒間隔・既定 0。`pnpm ops:prod:acceptance <sha> --wait-healthcheck 360`）。バッチ7の ops 追記（§15-2）も参照。

**Staging でも同じ検査を使える**（本番前の事前確認。Staging は R2 送信の対象外なので `--skip-offsite`）:

```bash
pnpm ops:prod:acceptance <SHA> --base-url http://127.0.0.1:8782 --db mirai_sf \
  --unit mirai-sf-api.service --state-dir ~/.local/state/mirai-sf \
  --expect-environment staging --skip-offsite
```

| #   | 確認                                       | 期待                                                        |
| --- | ------------------------------------------ | ----------------------------------------------------------- |
| 1   | `GET /healthz`                             | 200 / `status=ok` / `db.ok=true` / `environment=production` |
| 2   | `commit`                                   | リリースした SHA と一致                                     |
| 3   | `GET /`（未認証）                          | Access のログインへ 302（公開後）                           |
| 4   | `Cf-Access-Authenticated-User-Email` 偽装  | `/api/auth/me` が 401（JWT 検証が有効なとき）               |
| 5   | 受付 1 件の登録 → 承認 → 注文書YAML        | 画面で完了し、監査ログに残る                                |
| 6   | 自己承認                                   | 依頼者と同一ユーザーの承認が ERR-105 で拒否される           |
| 7   | `pnpm ops:prod:backup`                     | dump と manifest が作られる                                 |
| 8   | `pnpm ops:prod:restore-drill`              | 復元・件数照合・ハッシュ連鎖照合・一時DB削除が成功          |
| 9   | `journalctl --user -u mirai-sf-prod-api`   | 5xx / ERROR が出ていない                                    |
| 10  | `pnpm ops:prod:rollback --dry-run <前SHA>` | 戻し先が表示される                                          |

## 5. バックアップ・復元・保持

- **RPO 1 時間**: `mirai-sf-prod-backup.timer`（前回実行から 55 分、起動 2 分後。RPO 1 時間 = ADR §8-6 の決定）が `pg_dump -Fc` + 同一スナップショットの manifest を `~/.local/state/mirai-sf-prod/backups/` へ出す（0700/0600）。旧「毎時 :05」は timer の 1 分精度で最大間隔が 60 分を超えたため、2026-11-04 に 55 分間隔へ変更した（`docs/production/07` §3-4）。
- 週次: `mirai-sf-prod-restore-drill.timer`（日曜 04:30）が一時DBへ復元して件数と監査ハッシュ連鎖を照合し、必ず消す。
- **オフサイト（Cloudflare R2、ADR §8-7 の決定）**: `prod.conf` の `MIRAI_SF_OFFSITE_CMD=scripts/ops/offsite-r2.mjs` で、毎時の dump と manifest を非公開バケット `mirai-sf-prod-backups`（APAC）へ送り、置いた実体を読み戻して **サイズと SHA-256 の一致**を確かめる。成功すると dump の隣に送信記録 `<dump>.r2.json`（バケット・キー・ハッシュ、0600）を残す。送信は 1 ファイルあたり最大 3 回まで再試行し（2 秒・4 秒待機）、失敗理由は wrangler の stderr から HTTP ステータス・API code・既知の文言だけを journal に出す（URL・ID・認証情報は出さない）。それでも失敗すると backup ユニットは **failed（終了コード 4）** になり、ローカルの dump は残る（次回は新しい dump を送る。**失敗した dump の自動再送はしない**。B11-3。`100`）。認証は wrangler のログイン（OAuth）に依存する。R2 の S3 アクセスキーを用意できたら `rclone copyto` へ差し替える（`MIRAI_SF_OFFSITE_CMD` を差し替えるだけ）。
- **オフサイトからの復元訓練**: `pnpm ops:prod:offsite-drill`。最新の送信記録の dump と manifest を **R2 から取り寄せ**、記録した SHA-256 と照合してから、`restore-drill.sh` と同じ手順（一時DBへ復元 → 件数・監査ハッシュ照合 → 一時DB削除）を実行する。「送れた」ではなく「R2 から復元できる」を確かめるための訓練。
  - 2026-11-03 実測: 取得・SHA-256 一致 → 復元 → 28 テーブル・件数一致・監査連鎖 verify 成功 → 一時DB削除。
- 保持: DB の監査行は削除しない（追記のみ）。**ローカルの**ファイルの世代管理は `MIRAI_SF_BACKUP_RETENTION_DAYS`（既定14日。毎時だと最大 336 世代 = 約 43 MB）。保持で dump を消すときは、対応する R2 送信マーカー（`<dump>.r2.json`）も、dump が無いことを確かめてから消す（B10-6。既存の孤児マーカーの一括削除は別判断）。
- **セッション失効**: 旧セッションを条件つきで削除し、同じトランザクションで `audit_log` に記録する手順は [`19-ops-session-revoke.md`](19-ops-session-revoke.md)。`session` を直接 SQL で消さない（[`17`](17-staging-access-jwt-rollout-20261106.md) §3 の「監査の空白」を繰り返さない）。
- **R2 側の保持規則は未設定として記録中**（アプリからは削除しない。最新のクラウド設定は適用前に再取得する）。毎時 128 KB として概算 **約 1.1 GB/年**。**保持日数と対象プレフィックスの承認後**に R2 ライフサイクル規則（例: 90 日で失効）を設定する。S3 アクセスキーは必須ではなく、[公式手順](https://developers.cloudflare.com/r2/buckets/object-lifecycles/)に従い Dashboard / Wrangler / Cloudflare API でも管理できる。期限超過の既存オブジェクトも削除対象になるため、未承認のまま有効化しない。

## 6. ロールバック

```bash
pnpm ops:prod:rollback --dry-run <戻し先SHA>
pnpm ops:prod:rollback <戻し先SHA>
```

- DB は戻さない（migration は additive のみ）。戻す必要がある場合は「別DBへ復元 → 検証 → 切替」。
- 直前のリリースが残っていることを確認する（自動削除はしない）。
- **戻し先の `node_modules` が揃っていることを必ず確認する**（2026-11-29 の演習で判明）。
  依存ディレクトリが失われたリリースへ戻すと `Cannot find package 'fastify'` で起動しない。
  不足している場合は `cd <release> && pnpm install --frozen-lockfile --prod` で復旧してから切り替える。
- `previous` ポインタは常に存在するとは限らない。切戻し先は **SHA を明示**して指定する。
- 演習は Staging で先に実施し、`healthz` の commit が戻し先と一致することを確認する。

## 7. 監視

- **本番の外形監視**: `mirai-sf-prod-healthcheck.timer`（5 分間隔）。`scripts/ops/healthcheck.mjs` を
  `MIRAI_SF_HEALTH_URL=http://127.0.0.1:8783/healthz`・`MIRAI_SF_HEALTH_ENV=production`・
  `MIRAI_SF_HOME=~/.local/share/mirai-sf-prod` で動かす。確認項目は
  `/healthz` 200・`status=ok`・`db.ok=true`・`environment=production`・`commit` と `current/release.env` の一致
  （＋任意で `origin/main` との比較。ずれは warning で失敗にしない）。状態は
  `~/.local/state/mirai-sf-prod/healthcheck.json`（Staging の状態ファイルとは別）。
- **バックアップの鮮度も監視する**（RPO が黙って破れないように）: `MIRAI_SF_HEALTH_BACKUP_DIR` と
  `MIRAI_SF_HEALTH_BACKUP_MAX_AGE_MIN`（既定 90。RPO 1 時間に対する余裕）を設定すると、最新の `*.dump` が
  無い・または指定分より古いときに healthcheck が失敗する。2026-11-03 実測: 正常時
  `最新バックアップ: …（3 分前）`、空ディレクトリと 3 時間前の dump でいずれも NG（終了コード 1）。
- **オフサイト（R2）送信記録も監視する**（`MIRAI_SF_HEALTH_OFFSITE_MAX_AGE_MIN` 設定時。本番 unit は 90 分）:
  最新の送信記録が指定分より古い場合に加え、最新のローカル dump に対応する `<dump名>.r2.json` が無いまま
  dump の経過が猶予（`MIRAI_SF_HEALTH_OFFSITE_GENERATION_GRACE_MIN`、既定 10 分）を超えると healthcheck が失敗する。
  dump 直後（送信完了前）は猶予内なので誤検知しない。判定できない状態は fail-closed で NG。
  記録の中身（バケット・キー・ハッシュ）と保存先のフルパスは出力しない。
- **再起動（サブ 5 分のクラッシュ）も監視する**（2026-12-08 追加。B2-1）: healthcheck は対象 unit
  （Staging `mirai-sf-api.service` / 本番 `mirai-sf-prod-api.service`。`MIRAI_SF_HEALTH_SERVICE_UNIT`）の
  `NRestarts`・`ExecMainStartTimestamp`・`MainPID` を `systemctl --user show` から読み、状態ファイルの
  `restart` に記録する。**前回の記録と同じ commit なのに** `NRestarts` が増えた、または
  `ExecMainStartTimestamp` が変わった場合に「再起動を検知」として失敗（exit 1）にする。5 分間隔では
  観測できない `Restart=always` による復帰を記録に残すのが目的。commit が変わった回（配備）は
  ベースラインの更新だけで失敗にしない。`/healthz` が取れない回・unit の情報が取れない回は判定しない
  （警告のみ。監視の欠測で緑を赤にしない）。NG 時の見方と意図的な再起動の扱いは §12-2。
- 設定ファイル `prod.conf` は読まない（release.env の COMMIT_SHA だけを照合）。秘密は出力しない。
- 失敗は `systemctl --user --failed` と `journalctl --user -u mirai-sf-prod-healthcheck` で見る。
  失敗はローカル記録（`alerts.jsonl`＋journal err）へ残る（§10）。外部通知は webhook / メール送信の実装があるが、宛先未設定のため実送信は未実施（`66`/`72`/`76`。§10・§12-4）。通知送信自体に Access サービストークンは不要。Access 認証付きの公開経路監視は別課題であり、最小権限の機械認証を設計してから追加する。現行のサービストークン認証は ACCESS_ALLOWED_EMAILS の先頭（なければ seed 管理者メール）の利用者へマッピングし、その権限を引き継ぐため、本番監視用として安易に有効化しない。
- Staging は従来どおり `mirai-sf-healthcheck.timer`（8782・`environment=staging`）。本番と混在させない。
- **Staging 自動追従（autofollow）の失敗時の見方**（2026-12-09 追加。B8-3）: `mirai-sf-autofollow` が失敗すると、
  journal に「失敗段階」（fetch・exact-main CI ゲート・release.sh・配備後の healthz/current の確認・rollback）と
  release.sh の終了コード、release.sh 側ログの固定分類の行（`[release] …`。URL・メール・接続文字列は伏字）が出る。
  まず `autofollow 終了: action=failed exit=… 失敗段階=…` の行で段階を見て、詳細は
  `journalctl --user -u mirai-sf-autofollow --since '-30min' --no-pager` で確認する。**リトライはしない**
  （fail-closed。次の 10 分の実行で再確認する）。成功・skip（exit 75）の出力と挙動は従来どおり。

```bash
# 設置・確認（初回だけ。ユニットは deploy/systemd/ から複製）
cp deploy/systemd/mirai-sf-prod-healthcheck.{service,timer} ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user enable --now mirai-sf-prod-healthcheck.timer
systemctl --user start mirai-sf-prod-healthcheck.service                   # 手動で1回
systemctl --user show -p Result -p ExecMainStatus mirai-sf-prod-healthcheck.service
cat ~/.local/state/mirai-sf-prod/healthcheck.json                          # ok=true / consecutiveFailures=0
```

## 8. 公開（最後・人の承認が必要）

> **公開は不可逆に近い。** 手順 4（DNS 作成）の前に、必ず所有者へ Y/N を取る（SC-03）。
> **2026-11-03 18:13 JST に公開済み**（所有者の Y を得て実施）。1〜5 は完了。以降の再公開・切替も同じく Y/N を取る。

1. ✅ ADR §8 の決定を `docs/production/00-adr.md` §8.1 と `docs/devline/assessment/source-conflicts.md`（SC-02 / SC-03）に記録する。
2. ✅ Cloudflare Zero Trust に本番用 Access アプリを作成する。
   - ホスト名 `sf-prod.mirai-dx-platform.com` / session 12h / auto_redirect_to_identity / OTP
   - ポリシー: `email_domain = mirai-const.co.jp` または `email = kensan1969@gmail.com`
   - **AUD は `prod.conf` の `ACCESS_AUD` と一致させる**（2026-11-03 作成: `7f7129ce…`）。
3. ✅ 本番専用トンネルを作成し、ingress を設定して接続を確認する（Staging のトンネルとは分離）。

   ```bash
   cloudflared tunnel create mirai-sf-prod                 # id: 1007198e-1214-47a4-86a3-09cd542d7cd4
   # ~/.cloudflared/mirai-sf-prod-config.yml に
   #   sf-prod.mirai-dx-platform.com → http://127.0.0.1:8783 と 404 の最終規則を書く
   cloudflared tunnel --config ~/.cloudflared/mirai-sf-prod-config.yml ingress validate   # → OK
   systemctl --user enable --now mirai-sf-prod-tunnel.service                             # 4 コネクションを確認
   cloudflared tunnel info 1007198e-1214-47a4-86a3-09cd542d7cd4
   ```

4. ✅ **（人の承認後）DNS を CNAME で張る。**（2026-11-03 実施）

   ```bash
   # 注意: `cloudflared tunnel route dns <name>` は ~/.cloudflared/config.yml の tunnel を
   # 既定として解決するため、別トンネルに向くことがある（実際に一度 onegate へ向いた）。
   # 必ずトンネル ID を明示し、--overwrite-dns を使う。
   cloudflared tunnel route dns --overwrite-dns 1007198e-1214-47a4-86a3-09cd542d7cd4 sf-prod.mirai-dx-platform.com
   dig +short sf-prod.mirai-dx-platform.com            # → Cloudflare の anycast IP
   ```

   確認: `curl -sS -o /dev/null -w '%{http_code} %{redirect_url}' https://sf-prod.mirai-dx-platform.com/`
   → `302 https://winter-lake-f4c9.cloudflareaccess.com/cdn-cgi/access/login/sf-prod.mirai-dx-platform.com…`
   （`kid` / `aud` が Access アプリの AUD `7f7129ce…` と一致すること）。

5. 公開後、受入チェックリスト（§4）を再実行する。API では Access JWT を持てないため、**5（受付→承認→注文書）と 6（自己承認 ERR-105）はブラウザで人が実施**する。
6. 切り戻し: DNS レコードを消し、`systemctl --user stop mirai-sf-prod-tunnel`（アプリ自体は止めない。止めるなら `stop mirai-sf-prod-api` も）。
7. 公開・切り戻しのたびに、下の記録を残す（監査）。

### 8.1 公開記録

| 日時 (JST)       | 操作                        | 承認（Y/N と決定者） | commit  | 結果・実測                                                                                                                                                                                                                                |
| ---------------- | --------------------------- | -------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-11-03 18:13 | DNS CNAME 作成（公開）      | **Y**（所有者）      | 66ea4a3 | `302` → Access ログイン（aud `7f7129ce…` 一致）。`/`・`/login`・`/api/auth/me`・`/healthz` のすべてで未認証は 302。tunnel 4 コネクション。                                                                                                |
| 2026-11-03 18:13 | 誤トンネルへの CNAME を修正 | —                    | 66ea4a3 | 初回 `route dns mirai-sf-prod` が既定 config の `onegate`（a423aa88…・0 コネクション）を指した。24 秒後に `--overwrite-dns` + トンネル ID 明示で本番へ修正。onegate は接続が無く到達不能、Access はホスト名単位で有効のため情報露出なし。 |

### 8.2 公開前の最終確認（1 行で取る）

- ADR §8.1 の「公開前に再確認」項目: 2（DB名）・5（同一ホスト）・8（Access OTP）・9（職務分離）・10（worker なし）・11（mail off）・12（可用性）・13（保持）・14（公開承認者）を、準備した推奨案のまま進めてよいか。

## 9. 障害時の一次対応

| 症状                     | 一次対応                                                                                   |
| ------------------------ | ------------------------------------------------------------------------------------------ |
| `/healthz` が 5xx / 停止 | `systemctl --user status mirai-sf-prod-api`、journal を確認。直近の正常リリースへ rollback |
| DB 接続エラー            | PostgreSQL の起動・接続数・ディスクを確認。復元は「別DBへ」                                |
| 認証できない             | `AUTH_MODE` と `ACCESS_TEAM_DOMAIN` / `ACCESS_AUD`、Access アプリの AUD を確認             |
| リリース後に画面が古い   | `dist` の版（`asset-version`）とブラウザのキャッシュを確認                                 |
| バックアップが失敗       | `journalctl --user -u mirai-sf-prod-backup`、空DBでは失敗する（仕様）                      |

## 10. 失敗通知

監視・バックアップ・復元訓練・自動配備の unit が failed になったら、`mirai-sf-onfailure@.service` で記録する（2026-11-05 追加。配置・有効化は Lead が行う）。

- **対象**: `mirai-sf-onfailure@.service` 自身（`OnFailure=` 空）と `mirai-sf-alerts-digest`（自己ループ回避で意図的に無し）は対象外。それ以外の service には `OnFailure=mirai-sf-onfailure@%n.service` がある（`63` §4-2、`deploy/systemd/*.service` が正本）。Staging の `mirai-sf-tunnel.service` にも付けた（2026-12-09、本番と対称にするため。実機への配備は Lead）。ただし `Restart=always` のため、**実行時のクラッシュでは unit が failed にならず OnFailure は発火しない**（起動失敗・start limit 到達などに限る。通常の再起動・停止は journal と healthcheck（§7）で見る）。
- **既定の通知先はローカル記録だけ**（外部へは勝手に送らない）:
  1. `~/.local/state/mirai-sf/alerts.jsonl` へ 1 行追記（`{"at","unit","result"}` のみ。0600。秘密は書かない）
  2. journal へ priority=err で 1 行（`journalctl --user -p err -t mirai-sf-onfailure`）
- **送信の実装**: webhook（`scripts/ops/notify-webhook.mjs` + `notify-webhook-run.sh`）とメール（`scripts/ops/notify-mail.mjs` + `notify-mail-run.sh`）がある。宛先は `notify.env` で設定し、`scripts/ops/notify-test.sh --dry-run`（設定検証のみ）→ `scripts/ops/notify-test.sh`（実送信）で疎通確認できる（`76`）。**12/8 時点で `notify.env` は未作成、実送信は未実施**。
- **任意の外部送信**: `~/.config/mirai-sf/notify.env` に `MIRAI_SF_NOTIFY_CMD=<絶対パス>` があるときだけ、そのコマンドを `<unit> <result> <at>` の引数で実行する（30 秒で打ち切り）。値・コマンドの出力は表示しない。ファイルや変数が無ければスキップして exit 0。`notify.env` は読む前に検査し、通常ファイル（symlink・ディレクトリ不可）・本人所有・group/other の権限ビットなし（`chmod 600`。0640/0644/0604 等は不可）・読取可能のいずれかを満たさなければ送信せず exit 4。外部送信先の追加は所有者の承認後に行う。
- **終了コード**: 0=記録済み（外部送信なし／OK）、2=unit 名が不正（改行・記号。記録しない）、3=ローカル記録に失敗、4=外部送信の設定不正・失敗（ローカル記録は済み）。2〜4 では通知 unit 自身が failed になる（`systemctl --user --failed` に `mirai-sf-onfailure@…` が出ていれば、通知経路の異常）。
- ExecStart は `/bin/sh` と coreutils だけで完結し、git ワークツリーのスクリプトに依存しない（ツリーが壊れているときこそ通知が要るため）。正本は `deploy/systemd/mirai-sf-onfailure.body.sh`。unit の ExecStart 行は手で書かず、`node scripts/ops/tests/onfailure-execstart.mjs` で生成する。`pnpm test:ops` が正本と unit の一致を検証する。

```bash
# 配置（Lead。初回だけ。監視対象の .service も OnFailure 付きの版へ更新する）
cp deploy/systemd/mirai-sf-onfailure@.service \
   deploy/systemd/mirai-sf-prod-{healthcheck,backup,restore-drill}.service \
   deploy/systemd/mirai-sf-{healthcheck,autofollow}.service ~/.config/systemd/user/
systemctl --user daemon-reload

# 疎通確認（監視対象を落とさずに通知 unit だけ起動する）
systemctl --user start mirai-sf-onfailure@test.service
systemctl --user show -p Result -p ExecMainStatus mirai-sf-onfailure@test.service   # success / 0
tail -n 1 ~/.local/state/mirai-sf/alerts.jsonl                                      # {"at":…,"unit":"test","result":"unknown"}
journalctl --user -p err -t mirai-sf-onfailure -n 5 --no-pager

# 日常の確認
tail -n 20 ~/.local/state/mirai-sf/alerts.jsonl
systemctl --user --failed
```

`alerts.jsonl` に記録が増えていたら、記録された unit の journal を見て §9 の一次対応へ進む。疎通確認で書いた `test` の行は残してよい（記録は追記のみ。消す場合は手で編集する）。

## 11. Access・ロール・タイマーと RTO 訓練の運用（2026-11-29 追加、2026-12-08 統合）

Cloudflare Access の許可と、アプリ内の利用者・ロール、監視タイマーの正本と手順、RTO 訓練の手順をまとめる。
もとは `## 11` が 2 つ（RTO 訓練と Access・ロール・タイマー）に分かれていたため、番号の重複を解消して
1 つにまとめた。**Access・ロール・タイマーは §11-1〜§11-4、RTO 訓練は §11-5**。既存の参照
（§11-4・§12-1〜§12-6・「runbook §10」）は変えていない。
秘密値（トークン・パスワード）とメールアドレスは**画面・ログ・リポジトリに出さない**。

### 11-1. Access の許可（ログインできる人）

- 正本は Cloudflare Access のアプリケーションポリシー（本番 `sf-prod` / Staging `sf`）。
- 対象者はメールの個別指定のみ。`@mirai-const.co.jp` のドメイン全体許可は**使わない**。
- 変更は次の順で行う（作業端末のローカルスクリプト。値は 0600 のファイルからのみ読む）:

```bash
# 1) 許可する5名（本番3承認者+責任者+利用者）を 0600 で定義
node ~/.local/share/mirai-sf/ops/setup-access-emails.mjs
# 2) 差分確認 → 適用
node ~/.local/share/mirai-sf/ops/apply-access-emails.mjs --check
node ~/.local/share/mirai-sf/ops/apply-access-emails.mjs --apply
```

- API トークンは `~/.config/mirai-sf/cloudflare-access-token`（0600、`Access: Apps and Policies: Edit`）に置く。
- 適用後は**許可リスト外の社内アカウントがログインできなくなる**。変更前に必ず対象者を確認する。

### 11-2. アプリ側の許可リスト（二重ゲート）

- `~/.config/mirai-sf/{preview,prod}.conf` の `ACCESS_ALLOWED_EMAILS` と `ACCESS_ALLOWED_DOMAIN`。
- Access と**同じ集合**に揃える。ドメイン許可は空にする。変更後は API を再起動する。

```bash
node ~/.local/share/mirai-sf/ops/align-app-allowlist.cjs --env prod --check
node ~/.local/share/mirai-sf/ops/align-app-allowlist.cjs --env prod --apply
systemctl --user restart mirai-sf-prod-api
```

### 11-3. 利用者とロール（アプリ内）

- ロールは `requester`（利用者）/ `desk`（管理）/ `approver`（承認）。
- 棚卸し（読み取りのみ・メールは伏字）:

```bash
NODE_PATH=<repo>/node_modules node ~/.local/share/mirai-sf/ops/db-role-inventory.cjs --env prod
```

- 整備（作成・有効化・ロール付与。既存の対象外利用者は無効化する）:

```bash
NODE_PATH=<repo>/node_modules node ~/.local/share/mirai-sf/ops/provision-roles.cjs --env prod --check
NODE_PATH=<repo>/node_modules node ~/.local/share/mirai-sf/ops/provision-roles.cjs --env prod --apply
```

### 11-4. タイマー（2026-11-29 に有効化、2026-12-08 に追記）

| タイマー                                                         | 周期                    | 内容                                                                      |
| ---------------------------------------------------------------- | ----------------------- | ------------------------------------------------------------------------- |
| `mirai-sf-healthcheck.timer` / `mirai-sf-prod-healthcheck.timer` | 5 分                    | 外形監視（healthz・DB・バックアップ鮮度）                                 |
| `mirai-sf-prod-backup.timer`                                     | 毎時                    | 本番バックアップ＋オフサイト送信                                          |
| `mirai-sf-backup.timer`                                          | 毎日 02:30              | Staging バックアップ                                                      |
| `mirai-sf-restore-drill.timer`                                   | 毎週 日曜 03:30         | Staging 復元訓練                                                          |
| `mirai-sf-prod-restore-drill.timer`                              | 毎週 日曜 04:30         | 本番復元訓練                                                              |
| `mirai-sf-health-snapshot.timer`                                 | 5 分                    | 可用性の記録（`/healthz` ×2 を 1 行追記）                                 |
| `mirai-sf-secops-check.timer`                                    | 毎日 06:30（+最大10分） | 秘密情報スキャン・依存監査（`secops.json`）                               |
| `mirai-sf-alerts-digest.timer`                                   | 毎日 07:00              | 失敗監視の日次ダイジェスト                                                |
| `mirai-sf-slo-report.timer`                                      | 毎日 07:30              | 可用性（SLO）の日次レポート                                               |
| `mirai-sf-prod-reminders.timer`                                  | 毎日 08:35              | 本番の日次保守（滞留通知・下書き TTL）                                    |
| `mirai-sf-autofollow.timer`                                      | 10 分                   | Staging の origin/main 追従（ゲート後）                                   |
| `mirai-sf-public-endpoint.timer`                                 | 毎日 06:45              | 外部外形監視（公開 URL の 302/Access・ローカル healthz・トンネル。§13-1） |
| `mirai-sf-prod-rto-drill.timer`                                  | 毎週 日曜 05:30         | 本番の RTO 訓練（復元・検証・切替判断の計測。§14-1）                      |
| `mirai-sf-audit-archive.timer`                                   | 毎日 03:40              | 監査ログの日次アーカイブ（Staging。§15-1）                                |
| `mirai-sf-prod-audit-archive.timer`                              | 毎日 03:50              | 監査ログの日次アーカイブ（本番。§15-1）                                   |
| `mirai-sf-slo-monthly.timer`                                     | 毎月 1 日 08:00         | SLO の月次評価（前月。§15-3）                                             |
| `mirai-sf-dashboard.timer`                                       | 毎日 08:00              | 運用ダッシュボードの日次保存（§16-1）                                     |
| `mirai-sf-resource-check.timer`                                  | 6 時間ごと（00/6:15）   | リソース監視（ディスク/inode/メモリ/load。B10-2）                         |

- `health-snapshot` / `alerts-digest` / `slo-report` / `prod-reminders` / `autofollow` の 5 行は 2026-12-08 にこの表へ追記した（`mirai-sf-autofollow.timer` は既存の運用、`mirai-sf-slo-report.timer` は同日追加）。時刻と記録の詳細は §12-1、可用性レポートは §12-3。`mirai-sf-public-endpoint.timer` はバッチ3（同日）に追加した（§13-1）。
- `mirai-sf-prod-rto-drill.timer` はバッチ5（同日）に追加した（§14-1）。
- `mirai-sf-audit-archive.timer`・`mirai-sf-prod-audit-archive.timer`・`mirai-sf-slo-monthly.timer` は 2026-12-09（バッチ7）に追加した（§15）。
- `mirai-sf-dashboard.timer` は 2026-12-09（バッチ9）に追加した（§16-1。`--write` の実装が main に入ってから有効化）。
- `mirai-sf-resource-check.timer` は 2026-12-09（バッチ10）に追加した（B10-2。`96`）。
- いずれも `Persistent=true` のため、**長期間止めた後に有効化すると即時実行される**。有効化前に負荷と時間帯を確認する。
- 有効・次回時刻は `systemctl --user list-timers --all` で見る（unit の配備・有効化は Lead が行う）。

### 11-5. RTO 訓練（2026-11-05 追加。実施は Lead）

`scripts/ops/rto-drill.sh`（`pnpm ops:prod:rto-drill`）は、本番を止めずに「検知→判断→別DBへ最新の R2 dump を復元→検証→切替判断」までの所要時間を段階ごとに計測するリハーサル。

週次 timer（`mirai-sf-prod-rto-drill.timer`、毎週日曜 05:30 JST）でも同じ訓練を実行する（§14-1）。

| 段階              | 内容                                                                                                                                                                                            |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `detect`          | 監視の状態（prod の `healthcheck.json`・`alerts.jsonl`）を読む。訓練では実行開始（宣言）を検知時刻とする                                                                                        |
| `decide`          | current リリース・最新の R2 送信記録・一時ポート・一時DB名（`mirai_sf_rto_<ts>`）を確定。前提が欠けていればここで止まる                                                                         |
| `fetch`           | R2 から dump と manifest を取得し、送信記録の SHA-256・サイズと照合（`offsite-drill` と同等）。`--local` ならローカルの最新 dump                                                                |
| `restore`         | 一時DBを作って `pg_restore`                                                                                                                                                                     |
| `verify`          | manifest（件数・監査ログ末尾ハッシュ）との完全一致と `scripts/db.ts verify`（ハッシュ連鎖）                                                                                                     |
| `api`             | current リリースの API を一時DB・`127.0.0.1:8789`（`MAIL_MODE=off`）で起動し、`/healthz` が `status=ok`・`db.ok=true`・commit 一致・`environment=production` になるまで（プロキシを経由しない） |
| `switch_decision` | 切替判断の記録だけ（本番の切替・DNS・Access・サービスは変更しない）                                                                                                                             |
| `cleanup`         | 一時 API を停止し、一時DBを削除（名前が `mirai_sf_rto_` で始まり本番DB名と異なることを検査してから DROP）                                                                                       |

```bash
cd /mnt/storage/Software-Factory/Software-Factory

# 1. 前提の確認（R2 取得・DB 作成・API 起動はしない。レポートも書かない）
pnpm ops:prod:rto-drill --dry-run

# 2. 実施（標準出力に JSON。進行ログは標準エラー。レポートは ~/.local/state/mirai-sf-prod/rto-drill/ に 0600 で保存）
pnpm --silent ops:prod:rto-drill > /tmp/rto-drill.json
node -e 'const r=require("/tmp/rto-drill.json"); console.log(r.result, r.totalSeconds, r.withinTarget); for (const s of r.stages) console.log(s.name, s.seconds, s.ok)'

# R2 の認証（wrangler login）が使えないときの代替（ローカルの最新 dump を使う）
pnpm ops:prod:rto-drill --local
```

- 出力 JSON: `result`（ok/failed）、`totalSeconds`、`targetMinutes`（既定 30。`MIRAI_SF_RTO_TARGET_MIN`）、`withinTarget`、`stages[]`（`name`・`startedAt`・`endedAt`・`seconds`・`ok`・`note`）、`release.commit`、`backup.file`・`ageMinutes`、`tempDb`、`tempDbRemaining`（一時DBが残ったら true）、`reportSaved`。
- レポートファイルの保存は任意。保存できなかった場合も終了コードは変えず、JSON の `reportSaved=false` と標準エラーの注意で示す（標準出力の JSON が正本なので、上の例のようにリダイレクトして控える）。dry-run は保存しないので `reportSaved=null`。
- prod.conf の値は `with-env.mjs` 経由で読むだけで表示しない。一時 API には `DATABASE_URL`（一時DB）・`PORT`・`HOST=127.0.0.1`・`MAIL_MODE=off` を上書きして渡す。API と wrangler の出力本文は表示しない。
- 終了コード: 0=成功、1=失敗（一時DBは削除済み）、2=一時DBを削除できなかった（`tempDbRemaining=true`。ログと JSON の `tempDb` の名前で `dropdb --maintenance-db=postgres --force mirai_sf_rto_…` を手動で実行する）。
- 一時ポートは既定 8789（`MIRAI_SF_RTO_PORT`）。8781/8782/8783 と使用中のポートは拒否する。
- **範囲**: これは「復元して検証し、切替できると判断するまで」の計測。本番の受付停止・切替・Access 確認・受付再開は含まない。全体の RTO（検知から受付再開まで）は、この結果に切替手順（§6 の rollback・§3 の切替）の実測を足して見積もる。結果は `docs/production/07-slo-and-measurement.md` の RTO 欄へ記録する。
- 検証: `pnpm test:ops`（`scripts/ops/tests/rto-drill.test.sh`。偽 pg クライアント・偽 wrangler・偽 API で、DB 名ガード・dry-run・各段階・失敗時の後片付けを確認）。

## 12. 2026-12-08 時点の運用（バッチ2）

外形監視の再起動検知・可用性レポート・通知先の決定・切戻しの順序を追記する。§7（監視）と §10（失敗通知）を
置き換えるものではなく、追記である。

### 12-1. 定期ジョブの一覧（2026-12-08 時点）

| ジョブ                     | unit / timer                                             | 時刻・周期              | 記録・出力                                                                  |
| -------------------------- | -------------------------------------------------------- | ----------------------- | --------------------------------------------------------------------------- |
| 外形監視（Staging / 本番） | `mirai-sf-healthcheck` / `mirai-sf-prod-healthcheck`     | 5 分                    | `~/.local/state/mirai-sf{,-prod}/healthcheck.json`（失敗は `alerts.jsonl`） |
| 可用性の記録               | `mirai-sf-health-snapshot`                               | 5 分                    | `~/.local/state/mirai-sf{,-prod}/availability/YYYY-MM.jsonl`（1 行/回）     |
| 秘密情報・依存監査         | `mirai-sf-secops-check`                                  | 毎日 06:30（+最大10分） | `~/.local/state/mirai-sf/secops.json`                                       |
| 外部外形監視               | `mirai-sf-public-endpoint`                               | 毎日 06:45              | `~/.local/state/mirai-sf/public-endpoint/YYYY-MM.jsonl`                     |
| 失敗監視のダイジェスト     | `mirai-sf-alerts-digest`                                 | 毎日 07:00              | `~/.local/state/mirai-sf/alerts-report.json`（exit 1 も成功扱い）           |
| 可用性（SLO）レポート      | `mirai-sf-slo-report`                                    | 毎日 07:30              | `~/.local/state/mirai-sf/slo/availability-YYYY-MM-DD.json`（0600）          |
| 本番の日次保守             | `mirai-sf-prod-reminders`                                | 毎日 08:35              | journal（滞留通知・下書き TTL。`MAIL_MODE=off` でも TTL は動く）            |
| Staging 追従               | `mirai-sf-autofollow`                                    | 10 分                   | journal（75=一時 skip は成功扱い）                                          |
| 本番バックアップ           | `mirai-sf-prod-backup`                                   | 毎時                    | `~/.local/state/mirai-sf-prod/backups/`（R2 送信記録付き）                  |
| 復元訓練                   | `mirai-sf-restore-drill` / `mirai-sf-prod-restore-drill` | 毎週 日曜               | journal                                                                     |

```bash
systemctl --user list-timers --all                 # 有効・次回時刻
systemctl --user --failed                          # 失敗した unit（OnFailure の記録は §10）
```

### 12-2. 再起動の検知（NRestarts / uptime）の意味と NG 時の見方

- **何を検知するか**: `Restart=always` はプロセスが落ちても自動で戻すため、`/healthz` が 5 分ごとの観測で
  正常に見えることがある。healthcheck は対象 unit の `NRestarts`（systemd が数える自動再起動の回数）と
  `ExecMainStartTimestamp`（今のプロセスの開始時刻）を前回の記録と比べ、**同じ commit のまま**プロセスが
  入れ替わっていれば「再起動を検知」として失敗にする。
- **判定**: 同じ commit で (a) `NRestarts` が増えた、または (b) `ExecMainStartTimestamp`（比較は
  `ExecMainStartTimestampMonotonic`。ロケール非依存）が変わった → **NG（exit 1）**。
  (b) を併せて見るのは、`systemctl --user restart` による手動再起動が `NRestarts` を増やさないため。
- **NG にしない回**: commit が変わった回（配備）はベースラインの更新のみ。`/healthz` が取れない回・
  unit の情報が取れない回は判定しない（警告を状態ファイルへ残す）。`NRestarts` が減った回
  （カウンタ初期化・ホスト再起動）もベースラインの更新のみ。
- **1 回の再起動で永久 NG にしない**: 検知した回にベースラインを更新する。証跡は `healthcheck.json` の
  `restart.lastDetection` と `restart.events`（直近 5 件）、`restart.detections`（累計）に残る。
- **NG 時の見方**:

```bash
# 何が変わったか（restart.lastDetection / events / 累計）
node -e 'const s=require(process.env.HOME+"/.local/state/mirai-sf/healthcheck.json"); console.log(JSON.stringify(s.restart,null,2))'
# 本番は ~/.local/state/mirai-sf-prod/healthcheck.json
systemctl --user show -p NRestarts -p ExecMainStartTimestamp -p ActiveEnterTimestamp -p MainPID mirai-sf-api.service
journalctl --user -u mirai-sf-api --since '-30min'      # 落ちた理由（OOM・例外・終了コード）
journalctl --user -u mirai-sf-healthcheck -n 40 --no-pager
```

- **意図した再起動のあと**: 手動 `restart` やホスト再起動の後に同じ commit で動かすと、次の healthcheck が
  1 回だけ NG になる。意図したものだと分かっているときは、次回の確認の前にベースラインを取り直す:

```bash
cd /mnt/storage/Software-Factory/Software-Factory
node scripts/ops/healthcheck.mjs --reset-restart-baseline     # 本番は MIRAI_SF_HEALTH_ENV=production など unit と同じ環境変数で
```

- **限界**: 検知できるのは「プロセスが入れ替わった」ことだけ。プロセスが生きたままの一時的な DB 断や
  5 分未満で復旧しない障害は、`/healthz` の確認（5 分間隔）と可用性の記録（`--report` の連続失敗の最大）で見る。

### 12-3. 可用性（SLO）の日次レポート

- `scripts/ops/slo-report.sh`（`mirai-sf-slo-report.timer` が毎日 07:30 JST に実行）が
  `node scripts/ops/health-snapshot.mjs --report --days 30 --json` の出力を
  `~/.local/state/mirai-sf/slo/availability-YYYY-MM-DD.json` へ保存する（ディレクトリ 0700・ファイル 0600、
  一時ファイル → `mv` で原子的に置き換え）。`--days N`（既定 30）で期間を変えられる。
  保存に成功した回に、**既定 90 日より古いレポートを削除**する（バッチ3で追加。`--keep-days N` で変更、
  `--keep-days 0` で無効。対象は `availability-YYYY-MM-DD.json` の通常ファイルだけで、シンボリックリンクは消さない）。
- 中身は `health-snapshot --report` の JSON そのまま: 環境別の `samples`・`successes`・`successRatePercent`・
  `maxConsecutiveFailures`・`lastSuccessAt`・`distinctCommits`、全体の `dataStatus`（`ok` / `incomplete`）と
  `reasons`。**目標 99.5% との比較は表示のみで、合否は判定しない**（`judgement: "not-made"`）。
- 成功の定義は「HTTP 200 かつ appStatus=ok かつ db.ok≠false」。記録は healthcheck とは別の 5 分間隔の
  スナップショットで、**監視間隔の穴（実行されなかった時間）は反映されない**（レポートの `note` に明記）。
- 終了コード: 0=保存できた / 1=保存できなかった、集計が不完全（サンプル 0・読めない行がある）、または古いレポートの削除に失敗。
  不完全な場合も**ファイルは残す**（証跡を捨てない）。失敗は `OnFailure` で `alerts.jsonl` に残る（§10）。
- 手動で見る:

```bash
bash scripts/ops/slo-report.sh                 # 直近 30 日（保存して要約を出す）
node -e 'const r=require(process.env.HOME+"/.local/state/mirai-sf/slo/availability-"+require("node:child_process").execSync("TZ=Asia/Tokyo date +%F").toString().trim()+".json"); console.log(r.dataStatus, r.environments)'
```

### 12-4. 通知（notify.env）の宛先は所有者が決める

- 既定は**ローカル記録だけ**（`~/.local/state/mirai-sf/alerts.jsonl` と journal err）。外部へは送らない（§10）。
- 外部通知は `~/.config/mirai-sf/notify.env` の `MIRAI_SF_NOTIFY_CMD`（絶対パス）を設定したときだけ動く。
  **宛先（Slack・メール・チャット等）と手段は所有者が決める**。AI・自動処理が勝手に決めない／有効化しない。
- `notify.env` は通常ファイル・本人所有・group/other の権限なし（`chmod 600`）でないと送信しない（exit 4）。
  設定を変えたら `systemctl --user start mirai-sf-onfailure@test.service` で疎通を確認する（§10）。
- 送信の実装は webhook（`notify-webhook.mjs` / `notify-webhook-run.sh`）とメール（`notify-mail.mjs` / `notify-mail-run.sh`）。設定後は `scripts/ops/notify-test.sh --dry-run`（検証のみ）→ `scripts/ops/notify-test.sh`（実送信）で疎通確認できる（`76`）。

### 12-5. 切戻しの順序（`--check-only` → `--dry-run` → 実施）

何も変えない確認を先に通す。実体（リリースディレクトリ・`node_modules`）の不足は `--check-only` で分かり、
`--dry-run` は「どこからどこへ戻すか」を表示するだけ（`current`・サービス・DB を変えない）。

```bash
cd /mnt/storage/Software-Factory/Software-Factory
pnpm ops:prod:rollback --check-only <戻し先SHA>   # 切戻し先の実体と依存を確認（変更しない）
pnpm ops:prod:rollback --dry-run <戻し先SHA>     # 何を戻すかを表示（変更しない）
pnpm ops:prod:rollback <戻し先SHA>               # 実施（healthz が通らなければ元へ戻す）
```

- Staging も同じ順で `pnpm ops:rollback --check-only / --dry-run / 実施`。演習は Staging を先に行う（§6）。
- `--check-only` と `--dry-run` は同時に指定できない。`previous` ポインタに頼らず **SHA を明示**する（§6）。

### 12-6. 切戻し先の dev 依存（`18d6dd99` は再導入済み）

- 2026-12-08 時点で、切戻し先の `18d6dd99` には **dev 依存（`node_modules/.bin/tsx`）を再導入済み**で、
  本番の日次保守（`mirai-sf-prod-reminders`。`with-env.mjs tsx scripts/reminders.ts` を実行）が動く状態にある。
- §6 の復旧手順 `pnpm install --frozen-lockfile --prod` は **API の起動には足りるが、`tsx` は dev 依存なので
  入らない**。日次保守も動かす切戻し先では dev 依存まで入れる:

```bash
cd <release>
pnpm install --frozen-lockfile            # dev 依存も含める（--prod を付けない）
pnpm exec tsx --version                   # tsx が入ったことの確認
```

- 他の SHA へ戻す場合も同じ。`--check-only` が見るのは `node_modules` の**有無**までで、`tsx` の有無は見ない。
  日次保守まで動かす切戻し先では、次のように `tsx` の実体を直接確かめる:

```bash
ls -l <release>/node_modules/.bin/tsx     # 無ければ pnpm install --frozen-lockfile（--prod を付けない）
```

- 実測（2026-12-08、読み取りのみ）: `releases/18d6dd999cf756a7d7711d2751a69a2422dc8c44/node_modules/.bin/tsx`
  と `current`（2026-12-08 20:09 時点 `6dd7ae96…`）の同ファイルの存在を確認した。§6 の 2026-11-29 の演習は、依存ディレクトリが
  失われたリリースで起動できなかった例（`Cannot find package 'fastify'`）である。

## 13. 2026-12-08 時点の運用（バッチ3）

バッチ3で追加した外部外形監視をまとめる（SLO 日次レポートの保持期間は §12-3 に追記した）。
§7・§10・§11-4・§12 への追記であり、既存の手順を置き換えるものではない。

### 13-1. 外部外形監視（公開 URL・ローカル healthz・トンネル）

- `scripts/ops/public-endpoint-check.mjs` を `mirai-sf-public-endpoint.timer` が毎日 06:45 JST に実行する
  （`Persistent=true`。有効化は Lead）。
- 確認する内容: (1) 公開 URL 2 本（`sf.mirai-dx-platform.com` / `sf-prod.mirai-dx-platform.com`）が
  未認証で **HTTP 302** を返し、`location` が `*.cloudflareaccess.com` であること（**リダイレクトは追わない**。
  記録するのは `location` のホストだけ）、(2) ローカルの `/healthz`（`127.0.0.1:8782` / `8783`）が
  200・`status=ok`・`db.ok=true`、(3) `mirai-sf-tunnel.service` / `mirai-sf-prod-tunnel.service` が active。
- 記録: `~/.local/state/mirai-sf/public-endpoint/YYYY-MM.jsonl`（JST の月。ディレクトリ 0700・ファイル 0600、
  1 行 1 回の追記）。クエリ・パス・本文・Cookie は記録しない（秘密・トークンは扱わない）。
- 保持期間（バッチ4で追加）: 既定 **24 か月**（`--keep-months N`、0 で無効）。記録ディレクトリ直下の
  `YYYY-MM.jsonl` の**通常ファイルだけ**を対象に、基準月（今日 − N か月）より古い月を削除する
  （24 か月前ちょうどは残す）。シンボリックリンク・別名・サブディレクトリは削除しない。
  `--dry-run` は削除せず対象件数だけを出す。削除に失敗した回は exit 1（記録自体は行う）。
- 到達できない・タイムアウト・期待外の応答・トンネル停止・記録失敗は **exit 1**（`reachable:false` も記録し、
  失敗を隠さない）。失敗は `OnFailure` で `alerts.jsonl` に残る（§10）。
- 手動で見る:

```bash
cd /mnt/storage/Software-Factory/Software-Factory
node scripts/ops/public-endpoint-check.mjs --dry-run          # 確認だけ（記録しない）
node scripts/ops/public-endpoint-check.mjs --keep-months 24 --dry-run   # 保持期間の削除対象を確認（削除しない）
node scripts/ops/public-endpoint-check.mjs --json             # 記録して JSON を出す
tail -n 1 ~/.local/state/mirai-sf/public-endpoint/"$(TZ=Asia/Tokyo date +%Y-%m)".jsonl
```

## 14. 2026-12-08 時点の運用（バッチ5）

バッチ5で追加した RTO 訓練の週次 timer と、運用の確認手段（ドキュメント索引・通知の疎通・記録の保持）を
まとめる。§7・§10・§11-4・§11-5・§13 への追記であり、既存の手順を置き換えるものではない。

### 14-1. RTO 訓練の週次 timer（日曜 05:30）

- `mirai-sf-prod-rto-drill.timer` が `mirai-sf-prod-rto-drill.service` を毎週日曜 05:30 JST に実行する
  （`Persistent=true`。有効化は Lead）。service は oneshot で、`WorkingDirectory` は常設のチェックアウト
  （`%h/Projects/Software-Factory-Project`）。失敗は `OnFailure` で `alerts.jsonl` に残る（§10）。
- 実行内容は §11-5 のとおり。**本番 DB・サービス・Cloudflare は変更しない**（一時 DB `mirai_sf_rto_*` を
  作って復元・検証し、名前を検査してから削除する。切替は「判断の記録」だけ）。
- 結果は journal（`SyslogIdentifier` = `mirai-sf-prod-rto-drill`）と
  `~/.local/state/mirai-sf-prod/rto-drill/rto-drill-YYYYMMDDTHHMMSSZ.json`（0600）に残る。見る項目:
  `result`（ok/failed）・`totalSeconds`・`withinTarget`（目標 30 分）・`tempDbRemaining`（true なら一時 DB が
  残っている。手動で削除する）・`reportSaved`。
- 手動で同じことをする: §11-5 の `pnpm ops:prod:rto-drill`（`--dry-run` は前提確認だけ）。
- 状態: `systemctl --user list-timers --all | grep rto`、`systemctl --user status mirai-sf-prod-rto-drill.timer`。

### 14-2. ドキュメント索引（docs/production/README.md）

- `docs/production/README.md` は `docs/production/*.md` の H1 見出しから作る索引（「主要文書」と「全記録」）。
  **手で編集しない**（次の生成で上書きされる）。
- 文書を追加・改名・見出しを変えたら、**生成スクリプト**で索引を作り直す（スクリプト名・実行方法・
  `--check` の有無は Lead が確定する。生成の注記（生成日）は生成スクリプトが持つ）。
- 索引に載るのは `docs/production/*.md` だけ（`docs/devline/` などは対象外）。

### 14-3. 通知の疎通確認（notify-test.sh）

- `scripts/ops/notify-test.sh` で、`~/.config/mirai-sf/notify.env` の `MIRAI_SF_NOTIFY_CMD` が実際に送れるかを
  1 件だけ試せる（§10・§12-4）。
- 引数なし: 合成の unit 名 `test`・result `test`・実行時刻で**実送信**する。`--dry-run`: 送らずに設定の検査だけ。
  `--help`: 使い方。
- 終了コード: 0=送信成功（`--dry-run` は検証成功）/ 1=送信失敗 / 2=設定なし・不正（送信しない）。
- 設定の検査条件は通知本文（`deploy/systemd/mirai-sf-onfailure.body.sh`）と同じ（`~/.config` と
  `~/.config/mirai-sf` が本人所有・group/other に書込み不可・symlink でない、`notify.env` は通常ファイル・
  本人所有・0600・読取可）。**値（URL・SMTP・宛先・CMD のパス）は表示しない**。CMD の stdout/stderr も捨てる。
- 実送信するので、送ってよいか確認してから実行する（宛先にテスト通知が届く）。宛先の決定は所有者（§12-4）。

```bash
cd /mnt/storage/Software-Factory/Software-Factory
bash scripts/ops/notify-test.sh --dry-run   # 設定の検査だけ（送らない）
bash scripts/ops/notify-test.sh             # 1 件送る（宛先に届く）
```

### 14-4. public-endpoint の記録の保持（実削除の確認）

- `mirai-sf-public-endpoint.timer` の記録（§13-1）は既定 24 か月で古い月を削除する（`--keep-months N`、
  0 で無効。通常ファイルだけが対象）。
- バッチ5で**実機の実削除**を確認した（2026-12-08。ダミーの `2020-01.jsonl` が削除され、対象外の
  `.bak` は残り、当日の `2026-12.jsonl` は 0600 で追記された）。詳細は
  `docs/production/77-batch5-ops-20261208.md`。
- 手動で対象を確認する（削除しない）:

```bash
cd /mnt/storage/Software-Factory/Software-Factory
node scripts/ops/public-endpoint-check.mjs --keep-months 24 --dry-run   # 削除対象の件数だけを出す
```

### 14-5. 24h 運用レポート（日次ダイジェストの拡張）

- 既存の日次ダイジェスト（`scripts/ops/alerts-report.mjs`、`mirai-sf-alerts-digest.service`、毎日 07:00
  実行。timer は 07:00 に起動し最大 10 分のランダム遅延）を拡張し、**直近 24 時間の可用性とバックアップ鮮度**
  を表示する（dev 担当の変更）。
- 実行方法は既存と同じ: `node scripts/ops/alerts-report.mjs [--days N] [--json] [--write]`
  （新しいコマンド名は無い。日次 unit は `--days 7 --write` を実行する）。
  既定は標準出力（テキスト）、`--json` は JSON、`--write` は
  `~/.local/state/mirai-sf/alerts-report.json`（0600・ディレクトリ 0700）へ書く。
- 追加される内容: `availability24h`（各環境の直近 24 時間のサンプル数・成功率・連続失敗の最大）と
  `backups`（各環境の最新 dump の経過分）。既存の alerts・失敗 unit・healthcheck・secops はそのまま。
- **合否は判定しない**（表示のみ。可用性の目標 99.5% との合否は判定しない。既存の終了コード 0/1/2 は
  変えない）。可用性・バックアップの読取りが失敗しても参考情報の警告に留め、終了コードは変えない。
- 秘密・個人情報は出さない（unit 名・件数・成功率・時刻・経過分のみ。URL・メール・パスは出さない）。
- 見る: 標準出力の各環境の「可用性24h」「バックアップ」行、または `--json` の `availability24h`・`backups`。
  日次 unit の結果は journal（`journalctl --user -u mirai-sf-alerts-digest`）で確認する。

## 15. 2026-12-09 時点の運用（バッチ7）

バッチ7で追加した監査ログの日次アーカイブ、受入の待機フラグ、SLO の月次評価をまとめる。
§11-4・§14 への追記であり、既存の手順を置き換えるものではない。

### 15-1. 監査ログの日次アーカイブ（03:40 / 03:50）

- `mirai-sf-audit-archive.timer`（毎日 03:40 JST）と `mirai-sf-prod-audit-archive.timer`（毎日 03:50 JST）が、
  それぞれ `mirai-sf-audit-archive.service` / `mirai-sf-prod-audit-archive.service` を実行する（oneshot。
  2026-12-09 に実機へ配備・有効化済み）。`WorkingDirectory` は常設のチェックアウト（`%h/Projects/Software-Factory-Project`）。
- 実行内容は `scripts/audit-archive.ts`（`scripts/ops/audit-archive-run.sh` 経由）。**audit_log は追記のみで
  DB の行は消さない**。前回までに出した最大 id（アーカイブ先の `state.json` の `lastId`）以降の**差分だけ**を
  `audit-YYYY-MM-DD.jsonl.gz`（**UTC の日付**。同日の再実行は追記）として `AUDIT_ARCHIVE_DIR` へ出す。
  365 日（`AUDIT_RETENTION_DAYS`、既定）より古いアーカイブだけを消す。実行の前後でハッシュ連鎖を検証し、
  壊れていれば exit 2。出力は JSON 1 行（`ok`・`archived`・`lastId`・`dir`・`removedOldArchives`・
  `retentionDays`・`checked`）。
- 出力先: `AUDIT_ARCHIVE_DIR`。未設定なら `~/.local/state/mirai-sf/audit`（本番 unit は
  `~/.local/state/mirai-sf-prod/audit` を指定）。**設定ファイル（`preview.conf` / `prod.conf`）に
  `AUDIT_ARCHIVE_DIR` がある場合はそちらが優先される**（`with-env.mjs` の仕様）。2026-12-09 の実測では
  Staging は設定ファイルの値により `~/.local/state/mirai-sf/audit-staging` へ出力された
  （`archived=526`・`lastId=526`・`checked=526`・`ok=true`。詳細は `84`）。
- 失敗した unit は `OnFailure` で `alerts.jsonl` に残る（§10）。設定ファイル・`node_modules/.bin/tsx`・
  `node` が無い場合、またはリポジトリ root 以外で実行した場合は exit 2（ラッパーが標準エラーへ理由を出す。
  設定値・接続文字列・秘密は出さない）。
- 手動で同じことをする（リポジトリ root）:

```bash
cd /mnt/storage/Software-Factory/Software-Factory
bash scripts/ops/audit-archive-run.sh        # Staging（既定は preview.conf。出力先は設定/既定に従う）
MIRAI_SF_ENV_FILE="$HOME/.config/mirai-sf/prod.conf" bash scripts/ops/audit-archive-run.sh   # 本番
```

#### 初回自動実行の確認（2026-12-10 03:40 / 03:50）

- 対象: Staging 03:40（`mirai-sf-audit-archive.timer`）と本番 03:50（`mirai-sf-prod-audit-archive.timer`）。
  有効化後の**初回**は、次の順で「実行された・壊していない」を確認する。**アーカイブは追記と古いファイルの
  削除だけで、DB の行は消さない**。
- 出力先は §15-1 の優先順位どおり（Staging は設定ファイルの値がある場合はそのディレクトリ。実測では
  `~/.local/state/mirai-sf/audit-staging`、本番は `~/.local/state/mirai-sf-prod/audit`）。

```bash
# 1. timer の有効・前回/次回時刻
systemctl --user list-timers --all | grep -E 'audit-archive'

# 2. 実行結果（Result=success / ExecMainStatus=0）と JSON 1 行
journalctl --user -u mirai-sf-audit-archive -n 30 --no-pager
journalctl --user -u mirai-sf-prod-audit-archive -n 30 --no-pager

# 3. アーカイブ（0600・サイズ>0）。ファイル名は UTC の日付（03:40 JST = 前日 18:40 UTC）
ls -l ~/.local/state/mirai-sf/audit-staging/audit-*.jsonl.gz
ls -l ~/.local/state/mirai-sf-prod/audit/audit-*.jsonl.gz
stat -c '%a %s %n' ~/.local/state/mirai-sf/audit-staging/audit-*.jsonl.gz   # 600 であること（同様に本番も）

# 4. state.json の lastId が進んでいること（新しい行が無い回は archived=0・lastId 不変で正常）
cat ~/.local/state/mirai-sf/audit-staging/state.json
cat ~/.local/state/mirai-sf-prod/audit/state.json

# 5. audit_log の件数が減っていないこと（読み取りのみ。接続文字列は表示しない）
node scripts/ops/with-env.mjs bash -c 'psql "$DATABASE_URL" -X -At -c "select count(*) from audit_log"'
MIRAI_SF_ENV_FILE="$HOME/.config/mirai-sf/prod.conf" node scripts/ops/with-env.mjs bash -c \
  'psql "$DATABASE_URL" -X -At -c "select count(*) from audit_log"'
```

- 判定: timer の前回実行が 03:40/03:50 にあること、journal の JSON が `"ok":true` であること、アーカイブが
  0600 であること、`state.json` の `lastId` が DB の `max(id)` と一致すること、DB の件数が実行前後で
  減っていないこと（増加は通常の監査ログ追記）。`archived=0` は「新しい行が無かった」だけで異常ではない。

### 15-2. 受入の `--wait-healthcheck`

- `scripts/ops/prod-acceptance.ts`（`pnpm ops:prod:acceptance <sha>`）に `--wait-healthcheck 秒` を追加した
  （バッチ7、dev 担当。既存の位置引数・他のフラグは変えない）。
- 待つ対象は `--state-dir` の `healthcheck.json` の **`healthCommit` が対象 SHA と一致する**こと。
  **15 秒間隔**で待つ（既定は 0＝待たない）。`/healthz` の応答ではなく state ファイルの commit を見る。
- 上限は指定秒（指定できるのは 0〜3600 秒。例 360 秒＝6 分。healthcheck は 5 分間隔）。**タイムアウトしても評価は続行**し、
  `healthcheck: healthCommit が対象 SHA と一致` の項目が FAIL になる（FAIL を隠さない）。合否の基準自体は
  変えない。
- 使いどころ: デプロイ直後（healthcheck の次回実行まで最大 5 分）に受入を実行するとき。

```bash
cd /mnt/storage/Software-Factory/Software-Factory
pnpm ops:prod:acceptance <sha> --wait-healthcheck 360
```

- **2026-12-09 に main `4e295a11` へマージ済み**。`87` §5 の配備後受入で `--wait-healthcheck 360` を指定し **14/14 PASS（exit 0）**。

### 15-3. SLO の月次評価（毎月 1 日 08:00）

- `mirai-sf-slo-monthly.timer` が `mirai-sf-slo-monthly.service` を**毎月 1 日 08:00 JST** に実行する
  （oneshot。2026-12-09 に実機へ配備・有効化済み）。`WorkingDirectory` は常設のチェックアウト。
  `ExecStart=/usr/bin/env node scripts/ops/slo-monthly.mjs --write`。**DB は使わない**（state ファイルの
  読み取りのみ）。
- 実行方法: `node scripts/ops/slo-monthly.mjs [--month YYYY-MM] [--json] [--write]`。
  `--month` で対象月を指定でき、既定は**前月（JST の暦月）**。`pnpm ops:slo-monthly` も
  `package.json` に追加済み（main `4e295a11`）。
- 出力: 既定はテキスト要約、`--json` は JSON、`--write` で
  `~/.local/state/mirai-sf/slo/monthly-YYYY-MM.json`（0600・ディレクトリ 0700）へ書く。
- 評価内容: 前月の本番・Staging の可用性（成功率・サンプル数・連続失敗の最大・対象日数）。30 日分未満は
  `insufficient`（exit 0）。揃っていれば目標 **99.5%** と比較して `pass` / `fail`（fail は exit 1）。
- 既存の `health-snapshot.mjs --report --judge`（バッチ6）は「直近 N 日（既定 30 日）の観測が 30 日分
  揃った環境だけ」99.5% と比較する。本節の月次評価は**暦月（前月）で括る**別のコマンド（バッチ7）。
- 秘密・個人情報は出さない（件数・成功率・時刻だけ）。失敗した unit は `OnFailure` で `alerts.jsonl` に
  残る（§10）。
- **2026-12-09 に main `4e295a11` へマージ済み**。2026-11 の実機評価はデータなしで `insufficient`（`87` §4・`85` §4）。初回の実評価は 2027-01-01 08:00（前月 12 月分）。

```bash
cd /mnt/storage/Software-Factory/Software-Factory
node scripts/ops/slo-monthly.mjs --json              # 前月を評価（JSON）
node scripts/ops/slo-monthly.mjs --month 2026-11      # 対象月を指定
node scripts/ops/slo-monthly.mjs --write              # 前月を評価して monthly-YYYY-MM.json へ保存
```

## 16. 2026-12-09 時点の運用（バッチ9）

バッチ9で追加した運用ダッシュボードの日次保存と、2026-12-13 / 12-14 の初回イベントの確認手順をまとめる。
§11-4・§15-1 への追記であり、既存の手順を置き換えるものではない。

### 16-1. 運用ダッシュボードの日次保存（毎日 08:00）

- `mirai-sf-dashboard.timer`（毎日 08:00 JST）が `mirai-sf-dashboard.service` を実行する（oneshot。有効化は Lead）。
  `scripts/ops/dashboard-run.sh` が `ops-dashboard.mjs --write --prune-days 30` を実行し、
  `~/.local/state/mirai-sf/dashboard/YYYY-MM-DD.json`（0600・ディレクトリ 0700）へ保存する。30 日より古い
  `YYYY-MM-DD.json` は削除する（30 日分を保持）。標準出力は**要約 1 行（保存先のみ）**で、画面/JSON は journal に
  出さない。読取り専用の集計で、サービス・DB・unit・Cloudflare は変更しない。
- 画面/JSON には **journald の使用量**（`journalctl --disk-usage` の数値。読めない場合は `--user` を使う）と
  **アプリのログサイズ**（状態ディレクトリ配下の `*.log`）も出る（B10-3）。
- **有効化の順序**: `ops-dashboard.mjs` の `--write` / `--prune-days` が main へ入ってから有効化する
  （未実装のまま実行すると exit 1。`OnFailure` で `alerts.jsonl` に残る）。
- 手動で同じことをする（リポジトリ root）:

```bash
cd /mnt/storage/Software-Factory/Software-Factory
bash scripts/ops/dashboard-run.sh        # 要約 1 行（保存先）を出す
ls -l ~/.local/state/mirai-sf/dashboard/"$(TZ=Asia/Tokyo date +%F).json"
```

- 失敗時の見方: `journalctl --user -u mirai-sf-dashboard --since '-1 day' --no-pager`。ラッパーは失敗理由だけを
  標準エラーへ出す（保存先が無い場合は「--write の実装を確認」のエラー）。過去分は `--prune-days 30` で
  30 日分だけ残る（削除は `YYYY-MM-DD.json` の通常ファイルだけ）。

#### 16-1-1. journald の保持方針（推奨・未適用。2026-12-09 確認）

- 実測（2026-12-09 17:05 JST・読取りのみ）: `journalctl --disk-usage` と `journalctl --user --disk-usage` は
  どちらも **2.3G**。ダッシュボードの表示は同時刻で **2.2 GiB**（journalctl の集計と実ファイルは一致しない。
  `/var/log/journal` の実使用は `du` で **3.2G**・見かけ 3.9G、ディスク空き **692 GiB**）。
- 明示設定（ホスト全体）: `/etc/systemd/journald.conf` は既定のみ（有効行なし）。drop-in が 3 つあり、
  `systemd-analyze cat-config systemd/journald.conf` の**最後の指定が有効**:
  - `/etc/systemd/journald.conf.d/99-size-limit.conf`: `SystemMaxUse=2G` / `SystemKeepFree=1G` / `RuntimeMaxUse=200M`
  - `/etc/systemd/journald.conf.d/maxsize.conf`: `SystemMaxUse=500M` / `SystemKeepFree=2G` / `MaxFileSec=1week`
  - `/usr/lib/systemd/journald.conf.d/syslog.conf`: `ForwardToSyslog=yes`
  - `/etc/systemd/journald.conf.d/zz-ai-cos-retention.conf`: `SystemMaxUse=4G` / `SystemKeepFree=8G` / `MaxRetentionSec=14day`
  - 有効値: `SystemMaxUse=4G` / `SystemKeepFree=8G` / `MaxRetentionSec=14day` / `MaxFileSec=1week` /
    `RuntimeMaxUse=200M` / `ForwardToSyslog=yes`。`~/.config/systemd/user/journald.conf` は無い。
- **推奨（未適用。設定は変更していない）**: 現状維持（4G 上限・14 日保持）。現在 2.3G は上限内で、ディスク空きも
  十分。ダッシュボードの journald 使用量が **3.0G** を超えたら原因を確認し、4G に近づく前に
  `journalctl --vacuum-size=3G` 等の運用判断（または上限の見直し）を行う。
- 上限を下げる場合の例（未適用・要承認）: 既存の `zz-ai-cos-retention.conf` を `SystemMaxUse=3G` 等へ変更する。
  **ホスト全体（他プロジェクトのログ）に影響する**ため、みらいSF 単独の drop-in 追加はしない。
  - リスク: 上限引き下げで 14 日未満でも古いログが vacuum され、障害調査・監査の証跡が減る。
    `systemctl restart systemd-journald` でホスト全体のログ収集が数秒止まる。ForwardToSyslog 先（rsyslog）の
    容量にも影響し得る。
  - 手順（適用する場合だけ。今回は未適用）: 設定ファイルをバックアップ → 値を変更 →
    `systemctl restart systemd-journald` → `journalctl --disk-usage` と `journalctl --verify` で確認。
  - ロールバック: バックアップから戻す（または追加した drop-in を削除）→ `systemctl restart systemd-journald` →
    `journalctl --disk-usage` で戻りを確認。
- アプリの実測ログ（`~/.local/state/mirai-sf/evidence/` 配下の `*.log`）: **17 件・348,143 バイト（340 KiB）**。
  内訳: 直下 14 件・315,739 バイト（2026-11-09）、`release-readiness-20261113/` 3 件・32,404 バイト（2026-11-13）。
  本番側に `evidence/` は無い（0 件）。**保持推奨（削除しない）**: 性能・受入の証跡で小さい。削除・アーカイブは
  所有者の判断（自動削除はしない）。

### 16-2. 初回の復元・RTO 訓練の確認（2026-12-13 03:30 / 04:30 / 05:30）

- 2026-12-13（日曜）に初回の週次 timer が動く。対象と期待値:

| 時刻 (JST) | timer                               | 期待                                                                             |
| ---------- | ----------------------------------- | -------------------------------------------------------------------------------- |
| 03:30      | `mirai-sf-restore-drill.timer`      | Staging 復元訓練が成功（journal に検証成功の行）                                 |
| 04:30      | `mirai-sf-prod-restore-drill.timer` | 本番復元訓練が成功                                                               |
| 05:30      | `mirai-sf-prod-rto-drill.timer`     | 本番 RTO 訓練。JSON が `result=ok`・`withinTarget=true`・`tempDbRemaining=false` |

```bash
systemctl --user list-timers --all | grep -E 'restore-drill|rto-drill'
journalctl --user -u mirai-sf-restore-drill -n 40 --no-pager
journalctl --user -u mirai-sf-prod-restore-drill -n 40 --no-pager
journalctl --user -u mirai-sf-prod-rto-drill -n 40 --no-pager
systemctl --user show -p Result -p ExecMainStatus -p ExecMainExitTimestamp \
  mirai-sf-restore-drill.service mirai-sf-prod-restore-drill.service mirai-sf-prod-rto-drill.service
# RTO のレポート（0600）: 最新のファイルを読む
ls -lt ~/.local/state/mirai-sf-prod/rto-drill/rto-drill-*.json | head -2
node -e 'const fs=require("node:fs");const r=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));console.log(r.result,r.totalSeconds,r.withinTarget,r.tempDbRemaining)' <最新のjson>
```

- 期待値: 3 つとも `Result=success`・`ExecMainStatus=0`。RTO は `result=ok`・`totalSeconds` が目標 30 分未満
  （`withinTarget=true`）・`tempDbRemaining=false`。RTO の詳しい段階は §11-5、復元訓練は
  `scripts/ops/restore-drill.sh` のログで確認する（この節では実行結果の見方だけを扱う）。
- 失敗時の切り分け: `Result=exit-code` なら `ExecMainStatus` と journal の末尾を見る。RTO で
  `tempDbRemaining=true` のときは §11-5 の手順で一時 DB を手動削除し、`docs/production/07` の RTO 欄へは
  **実測できた回だけ**記録する。unit が failed のときは `systemctl --user --failed` と
  `~/.local/state/mirai-sf/alerts.jsonl`（§10）も確認する。
- 注記: この日は初回なので前回実行が無い。`Persistent=true` のため、有効化が遅れた場合は再開後に 1 回だけ走る。

### 16-3. security-audit の schedule 初回（2026-12-14 06:00 JST）

- `.github/workflows/security-audit.yml` が毎週月曜 06:00 JST（cron `0 21 * * 0` = UTC 日曜 21:00）に、
  依存監査（`pnpm audit --prod --audit-level=high`）と秘密スキャン（`node scripts/secret-scan.mjs`）を実行する。
  **初回の schedule 実行は 2026-12-14（月）06:00 JST**（`workflow_dispatch` で手動実行もできる）。
- 確認（実行後）:

```bash
gh run list --workflow security-audit.yml --limit 10
gh run list --workflow security-audit.yml --event schedule --limit 10
gh run view <run-id> --log-failed        # 失敗したときだけ
```

- 期待値: `conclusion=success`。**required checks ではない**（PR をブロックしない）。失敗は GitHub の failed と
  `gh run view --log-failed` で確認する（外部通知は未実装）。
- 失敗時の切り分け:
  - `pnpm audit` が high 以上で失敗 → 依存の更新を検討する（監査レベルを緩めない）。判断は既存の依存方針に従う。
  - 秘密スキャンが失敗 → AGENTS.md §2-2 に従い、**値をログ・Issue・チャットへ貼らず**に該当キーを無効化・
    ローテーションする（`docs/production/12-credential-rotation-plan.md` の手順。インシデント扱い）。
  - workflow が起動しない → cron は UTC 基準。`gh workflow view security-audit.yml` で disabled でないかを確認する。
- 注記: 実行結果は GitHub Actions 上にあり、ローカルの state には残らない。§16-1 のダッシュボードは workflow の
  cron から**次回日時を計算して表示するだけ**で、実行結果ではない。
