import { expect, test, type Browser, type BrowserContext, type Page, type TestInfo } from '@playwright/test';
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Api } from './approval/fixtures/roles';
import {
  advanceToWait,
  approveViaUi,
  closeModal,
  openFromList,
  openOrderFromSuccessModal,
  openOrderFromList,
  registerRequest,
  serverRequest,
} from './approval/fixtures/station';

/**
 * 本番 業務受入の半自動化（docs/production/67-business-acceptance-automation-20261208.md）。
 *
 * 対象: docs/production/61-production-acceptance-sheet-20261129.md の §3（ケースS）と §4（ケースB）。
 * OTP は人間が行い、その storageState を使う。この spec は OTP を受け取らない・入力しない。
 *
 * 安全のため、次の 2 つの環境変数が揃っていないときは全テストを skip する（通常の CI に影響させない）:
 *   MIRAI_SF_ACCEPT_BASE_URL  本番の URL（例: https://sf-prod.mirai-dx-platform.com）
 *   E2E_ACCEPT_AUTH_DIR       requester.json / approver.json を置いたディレクトリ（リポジトリ外・0600）
 *
 * 実行（本番を叩くため、通常の CI では実行しない）:
 *   E2E_NO_SERVER=1 \
 *   MIRAI_SF_ACCEPT_BASE_URL=https://sf-prod.mirai-dx-platform.com \
 *   E2E_ACCEPT_AUTH_DIR="$HOME/.config/mirai-sf/e2e-auth-accept" \
 *   pnpm exec playwright test tests/e2e/prod-acceptance.spec.ts --project=chromium --no-deps --reporter=line
 *
 * 作る依頼は作り物だけ（件名の先頭は `【本番受入・架空データ】`）。個人情報・実データは使わない。
 * 作った依頼は削除しない（61 §4・§6）。受付番号は証跡 JSON に残す。
 */

const BASE_URL = (process.env.MIRAI_SF_ACCEPT_BASE_URL ?? '').trim().replace(/\/+$/, '');
const AUTH_DIR = (process.env.E2E_ACCEPT_AUTH_DIR ?? '').trim();
const CONFIGURED = BASE_URL !== '' && AUTH_DIR !== '';
const ALLOW_ANY_BASE = process.env.MIRAI_SF_ACCEPT_ALLOW_ANY_BASE === '1';
const EXPECTED_HOST = 'sf-prod.mirai-dx-platform.com';

if (CONFIGURED && !ALLOW_ANY_BASE) {
  let host = '';
  try {
    host = new URL(BASE_URL).hostname;
  } catch {
    throw new Error('MIRAI_SF_ACCEPT_BASE_URL が URL として読めません（値は出しません）');
  }
  if (host !== EXPECTED_HOST) {
    throw new Error(
      `MIRAI_SF_ACCEPT_BASE_URL が本番のホストではありません（期待: ${EXPECTED_HOST}）。` +
        '別環境で演習する場合だけ MIRAI_SF_ACCEPT_ALLOW_ANY_BASE=1 を明示してください。',
    );
  }
}

const REQUESTER_STATE = join(AUTH_DIR, 'requester.json');
const APPROVER_STATE = join(AUTH_DIR, 'approver.json');
const RUN_STAMP = new Date().toISOString().replace(/[:.]/g, '-');
const EVIDENCE_DIR = process.env.MIRAI_SF_ACCEPT_EVIDENCE_DIR ?? join('test-results', `prod-acceptance-${RUN_STAMP}`);

const TODAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo' }).format(new Date());
const RUN_ID = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.replace(/[^a-z0-9]/g, '').slice(0, 8);

/** 本番で作る依頼の件名。61 §4 の共通ルール（先頭に「本番受入・架空データ」）に合わせる。 */
function requestTitle(caseId: string, slug: string): string {
  return `【本番受入・架空データ】${TODAY} ${caseId} ${slug} ${RUN_ID}`;
}

/** 製造しない条件（作成時に画面が検査する）。数字か「できる／できない」で書く。 */
const B_CRITERIA = ['受付番号が一覧に1件だけ表示される', '承認後に注文書の版が1になる'];
const S_CRITERIA = ['自己承認の依頼は状態も版も変わらない'];

type Role = 'requester' | 'approver';

interface SessionUser {
  id: string;
  actingRole: string;
  roles: string[];
  isAdmin: boolean;
}

interface Session {
  role: Role;
  context: BrowserContext;
  page: Page;
  api: Api;
  user: SessionUser;
}

interface Evidence {
  case: string;
  title: string;
  baseUrl: string;
  startedAt: string;
  status?: string;
  requestIds: string[];
  requestTitles: string[];
  checks: Record<string, unknown>;
}

let activeSessions: Session[] = [];
let currentEvidence: Evidence | null = null;
const allEvidence: Evidence[] = [];

test.skip(
  !CONFIGURED,
  '業務受入の半自動テストは MIRAI_SF_ACCEPT_BASE_URL と E2E_ACCEPT_AUTH_DIR があるときだけ実行します（通常の CI では skip）',
);

test.describe('本番 業務受入（61 §3/§4）', () => {
  test.describe.configure({ timeout: 240_000 });

  test.beforeEach(() => {
    activeSessions = [];
    currentEvidence = null;
  });

  test.afterEach(async ({}, testInfo) => {
    try {
      if (CONFIGURED && currentEvidence) {
        currentEvidence.status = testInfo.status;
        allEvidence.push(currentEvidence);
        if (testInfo.status !== testInfo.expectedStatus) {
          await captureFailure(testInfo, currentEvidence);
        }
        writeEvidence(currentEvidence);
      }
    } finally {
      for (const session of activeSessions) await session.context.close().catch(() => undefined);
      activeSessions = [];
      currentEvidence = null;
    }
  });

  test.afterAll(() => {
    if (!CONFIGURED || allEvidence.length === 0) return;
    writeEvidenceFile('run.json', {
      baseUrl: BASE_URL,
      startedAt: allEvidence[0]?.startedAt ?? null,
      finishedAt: new Date().toISOString(),
      evidenceDir: EVIDENCE_DIR,
      tests: allEvidence,
    });
  });

  test(
    'B-1〜B-3 利用者が作成し、別の承認者が承認すると注文書 版1 になり、利用者から承認済みが見える',
    { tag: ['@prod-acceptance'] },
    async ({ browser }) => {
      const requester = await openSession(browser, REQUESTER_STATE, 'requester');
      const approver = await openSession(browser, APPROVER_STATE, 'approver');
      const title = requestTitle('B', '別の利用者の承認と注文書');
      const evidence = beginEvidence('B', title);
      evidence.requestTitles.push(title);

      await acceptancePreconditions(requester);
      await acceptancePreconditions(approver);
      expect(requester.user.id, '依頼者と承認者が同じアカウントです（別人の 2 アカウントが必要）').not.toBe(approver.user.id);

      let id = '';
      try {
        // B-1: 利用者が 7 ステップで作成し、受付番号を受け取る。承認者には別アカウントを明示する。
        const created = await registerRequest(requester.page, {
          title,
          decides: 'g',
          criteria: B_CRITERIA,
          approverUserId: approver.user.id,
        });
        id = created.id;
        evidence.requestIds.push(id);
        expect(id, '受付番号の形が違う').toMatch(/^REQ-\d{4}-\d{4}$/);

        const received = await serverRequest(requester.api, id);
        expect(received.status, '作成直後の状態が受付ではない').toBe('received');
        expect(received.applicantUserId, '起票者が利用者ではない').toBe(requester.user.id);
        expect(received.approverUserId, '承認者が承認者アカウントに解決されていない').toBe(approver.user.id);

        // 受付 → 内容確認中 → 承認待ち（本番は受付担当を承認者が兼ねる。42 §1）。
        await advanceToWait(approver.page, approver.api, id);
        const beforeApprove = await serverRequest(approver.api, id);
        expect(beforeApprove.status, '承認待ちになっていない').toBe('wait');
        expect(beforeApprove.orderVersion, '承認前に注文書の版がある').toBe(0);

        // B-2: 承認者が画面から承認し、注文書の版が 1 であることをサーバと画面の両方で確かめる。
        const approval = await approveViaUi(approver.page, approver.api, id, { signal: 'g' });
        expect(approval.done, `承認できませんでした（トースト: ${approval.toast}）`).toBe(true);
        const approved = await serverRequest(approver.api, id);
        expect(approved.status, '承認済みになっていない').toBe('approved');
        expect(approved.signalDecided, '決定した信号が青ではない').toBe('g');
        expect(approved.orderVersion, '注文書の版が 1 ではない').toBe(1);
        expect(approved.version, '承認で版が 1 つ進んでいない').toBe(beforeApprove.version + 1);

        const approverYaml = await openOrderFromSuccessModal(approver.page, id);
        expect(approverYaml, '承認完了ダイアログの注文書に order_version: 1 が無い').toMatch(/order_version:\s*1\b/);
        expect(approverYaml, '注文書に受付番号が無い').toContain(`id: "${id}"`);
        await closeModal(approver.page);

        // B-3: 依頼者で同じ依頼を開き、承認済みと注文書（版1）が見えることを確かめる。
        await openFromList(requester.page, id);
        await expect(
          requester.page.locator('#din .dp-h .badge').first(),
          '依頼者の画面で状態が「承認済み」になっていない',
        ).toContainText('承認済み');

        const requesterYaml = await openOrderFromList(requester.page, id);
        expect(requesterYaml, '依頼者の画面の注文書に order_version: 1 が無い').toMatch(/order_version:\s*1\b/);
        expect(requesterYaml, '依頼者の画面の注文書に受付番号が無い').toContain(`id: "${id}"`);
        expect(requesterYaml, '依頼者の画面の注文書に件名が無い').toContain(`title: "${title}"`);

        // サーバ正本（GET /api/requests/:id/order）でも版 1 を確かめる（03 §4.3 手順7）。
        const order = await requester.api.get(`/api/requests/${encodeURIComponent(id)}/order`);
        expect(order.status, `注文書 API が失敗: ${order.text.slice(0, 200)}`).toBe(200);
        expect(order.body?.version, '注文書 API の版が 1 ではない').toBe(1);
        const apiYaml = String(order.body?.yaml ?? '');
        expect(apiYaml, '注文書 API の YAML に order_version: 1 が無い').toMatch(/order_version:\s*1\b/);
        expect(apiYaml, '注文書 API の YAML に受付番号が無い').toContain(`id: "${id}"`);
        expect(apiYaml, '注文書 API の YAML に件名が無い').toContain(`title: "${title}"`);

        const requesterView = await serverRequest(requester.api, id);
        expect(requesterView.status, '依頼者から見た状態が承認済みではない').toBe('approved');
        expect(requesterView.orderVersion, '依頼者から見た注文書の版が 1 ではない').toBe(1);

        evidence.checks = {
          requestId: id,
          status: requesterView.status,
          orderVersion: requesterView.orderVersion,
          signalDecided: requesterView.signalDecided,
          versionBeforeApprove: beforeApprove.version,
          versionAfterApprove: requesterView.version,
          ui: { approverYaml: true, requesterYaml: true, requesterStatusApproved: true },
          api: { orderStatus: order.status, orderVersion: order.body?.version },
        };
      } finally {
        // 失敗して受付番号を受け取れなかった場合も、件名から対象を特定して証跡に残す（削除はしない）。
        if (id === '') {
          const found = await findRequestsByTitle(requester.api, title);
          for (const item of found) if (!evidence.requestIds.includes(item.id)) evidence.requestIds.push(item.id);
        }
      }
    },
  );

  test(
    'S-1〜S-3 承認者自身が起票した依頼は自己承認できず、状態と版が変わらない（ERR-105）',
    { tag: ['@prod-acceptance'] },
    async ({ browser }) => {
      const approver = await openSession(browser, APPROVER_STATE, 'approver');
      const title = requestTitle('S', '自己承認の拒否');
      const evidence = beginEvidence('S', title);
      evidence.requestTitles.push(title);

      await acceptancePreconditions(approver);

      let id = '';
      try {
        // S-1: 承認者自身が依頼を作成し、承認者に自分自身を指定する（61 §1-1）。
        const created = await registerRequest(approver.page, {
          title,
          decides: 'g',
          criteria: S_CRITERIA,
          approverUserId: approver.user.id,
        });
        id = created.id;
        evidence.requestIds.push(id);
        expect(id, '受付番号の形が違う').toMatch(/^REQ-\d{4}-\d{4}$/);

        const row = await serverRequest(approver.api, id);
        expect(row.applicantUserId, '起票者が承認者自身ではない').toBe(approver.user.id);
        expect(row.approverUserId, '承認者が承認者自身に解決されていない').toBe(approver.user.id);

        await advanceToWait(approver.page, approver.api, id);
        const before = await serverRequest(approver.api, id);
        expect(before.status, '承認待ちになっていない').toBe('wait');

        // S-2: 本人が承認を試す。画面は自己承認を抑止しないため、サーバの ERR-105 を実測する。
        // 画面が送った遷移リクエストの応答を捕まえ、HTTP 403 / ERR-105 を確認する（二重に送らない）。
        const transitionResponsePromise = approver.page
          .waitForResponse(
            (response) =>
              response.request().method() === 'POST' &&
              response.url().includes(`/api/requests/${encodeURIComponent(id)}/transitions`),
            { timeout: 20_000 },
          )
          .catch(() => null);
        const attempt = await approveViaUi(approver.page, approver.api, id, { signal: 'g' });
        const transitionResponse = await transitionResponsePromise;
        expect(attempt.done, '自己承認が通ってしまった（承認済みになった）').toBe(false);
        expect(attempt.toast, '自己承認の拒否理由が画面に出ていない').toContain('自分で自分を承認することはできません');
        const transitionBody = transitionResponse ? await transitionResponse.json().catch(() => null) : null;
        expect(transitionResponse?.status(), '自己承認の画面操作が HTTP 403 になっていない').toBe(403);
        expect(transitionBody?.error?.code, '自己承認のエラーコードが ERR-105 ではない').toBe('ERR-105');
        const afterUi = await serverRequest(approver.api, id);
        expect(afterUi.status, '自己承認の拒否で状態が変わった').toBe('wait');
        expect(afterUi.version, '自己承認の拒否で版が変わった').toBe(before.version);
        expect(afterUi.orderVersion, '自己承認の拒否で注文書の版が変わった').toBe(0);

        // S-3: 再読み込み相当（API で取り直し）でも状態・版が変わっていない。
        const afterApi = await serverRequest(approver.api, id);
        expect(afterApi.status, 'サーバ側の状態が承認待ちから変わった').toBe('wait');
        expect(afterApi.version, 'サーバ側の版が変わった').toBe(before.version);
        expect(afterApi.orderVersion, 'サーバ側の注文書の版が変わった').toBe(0);

        evidence.checks = {
          requestId: id,
          status: afterApi.status,
          orderVersion: afterApi.orderVersion,
          versionBefore: before.version,
          versionAfter: afterApi.version,
          ui: { approved: attempt.done, toast: attempt.toast },
          api: { status: transitionResponse?.status() ?? null, code: transitionBody?.error?.code ?? null },
        };
      } finally {
        if (id === '') {
          const found = await findRequestsByTitle(approver.api, title);
          for (const item of found) if (!evidence.requestIds.includes(item.id)) evidence.requestIds.push(item.id);
        }
      }
    },
  );
});

/** 本番の受入前提（61 §4.2 手順4・03 §1）。満たさなければ依頼を作る前に止める。 */
async function acceptancePreconditions(session: Session): Promise<void> {
  const me = await session.api.get('/api/auth/me');
  expect(me.status, `${session.role} のセッションが無効です（storageState を作り直してください）`).toBe(200);
  const meta = await session.api.get('/api/meta');
  expect(meta.status, '本番の設定（/api/meta）を取得できません').toBe(200);
  expect(meta.body?.environment, '本番（environment=production）ではない').toBe('production');
  expect(meta.body?.authMode, 'Access（OTP）経由の本番ではない').toBe('access');
  expect(meta.body?.allowSelfApproval, 'ALLOW_SELF_APPROVAL が本番で有効になっている（自己承認の受入を実施できない）').toBe(
    false,
  );
}

function beginEvidence(caseId: string, title: string): Evidence {
  if (!currentEvidence) {
    currentEvidence = {
      case: caseId,
      title,
      baseUrl: BASE_URL,
      startedAt: new Date().toISOString(),
      requestIds: [],
      requestTitles: [],
      checks: {},
    };
  }
  return currentEvidence;
}

function safeName(value: string): string {
  return value
    .replace(/[\\/:*?"<>|\s]+/g, '-')
    .replace(/[^a-zA-Z0-9\u3040-\u30ff\u4e00-\u9fff._-]/g, '')
    .slice(0, 120);
}

function writeEvidenceFile(name: string, body: unknown): void {
  mkdirSync(EVIDENCE_DIR, { recursive: true });
  writeFileSync(join(EVIDENCE_DIR, name), `${JSON.stringify(body, null, 2)}\n`, 'utf8');
}

function writeEvidence(evidence: Evidence): void {
  writeEvidenceFile(`${evidence.case}-${safeName(evidence.title)}.json`, evidence);
}

/** 失敗時に 2 役の画面を残す（storageState・Cookie・メールは保存しない）。 */
async function captureFailure(testInfo: TestInfo, evidence: Evidence): Promise<void> {
  mkdirSync(EVIDENCE_DIR, { recursive: true });
  for (const session of activeSessions) {
    const file = join(EVIDENCE_DIR, `${evidence.case}-${safeName(testInfo.title)}-${session.role}-failure.png`);
    const captured = await session.page
      .screenshot({ path: file, fullPage: true })
      .then(() => true)
      .catch(() => false);
    if (captured) {
      await testInfo.attach(`failure-${session.role}`, { path: file, contentType: 'image/png' });
    }
  }
}

function makeApi(context: BrowserContext): Api {
  let csrf: string | null = null;
  const url = (path: string): string => new URL(path, `${BASE_URL}/`).toString();
  const token = async (): Promise<string> => {
    if (csrf) return csrf;
    const res = await context.request.get(url('/api/auth/csrf'), { timeout: 30_000 });
    expect(res.status(), 'CSRF トークンを取得できません（セッションが無効の可能性）').toBe(200);
    csrf = String(((await res.json()) as { csrf?: string }).csrf ?? '');
    expect(csrf, 'CSRF トークンが空です').not.toBe('');
    return csrf;
  };
  const call = async (method: string, path: string, data?: unknown): Promise<{ status: number; body: any; text: string }> => {
    const headers = method === 'GET' ? undefined : { 'x-csrf-token': await token() };
    const res = await context.request.fetch(url(path), {
      method,
      headers,
      ...(data === undefined ? {} : { data: data as never }),
      timeout: 60_000,
      failOnStatusCode: false,
    });
    const text = await res.text();
    let body: any = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    return { status: res.status(), body, text };
  };
  return {
    call,
    get: (path) => call('GET', path),
    post: (path, data) => call('POST', path, data),
    patch: (path, data) => call('PATCH', path, data),
    del: (path) => call('DELETE', path),
  };
}

/** storageState を検証して 2 役のコンテキストを開く。ファイルはリポジトリ外・0600 に限る。 */
async function openSession(browser: Browser, statePath: string, role: Role): Promise<Session> {
  expect(existsSync(statePath), `storageState がありません（${role}）: ${statePath}`).toBe(true);
  const mode = statSync(statePath).mode & 0o777;
  expect(mode & 0o077, `storageState の権限が緩い（${role}）: ${mode.toString(8)}。0600 にしてください`).toBe(0);

  const context = await browser.newContext({
    baseURL: BASE_URL,
    storageState: statePath,
    locale: 'ja-JP',
    viewport: { width: 1440, height: 900 },
  });
  const page = await context.newPage();
  const api = makeApi(context);
  const session: Session = {
    role,
    context,
    page,
    api,
    user: { id: '', actingRole: '', roles: [], isAdmin: false },
  };
  activeSessions.push(session);

  const me = await api.get('/api/auth/me');
  expect(me.status, `${role} のセッションが無効です（storageState を作り直してください）`).toBe(200);
  let user = me.body?.user as Partial<SessionUser> | undefined;
  expect(user?.id, `${role} の利用者 ID を取得できません`).toBeTruthy();
  // OTP 直後の既定の操作する人が違う場合（例: desk を持っている）、持っている役割なら切り替える。
  if (user?.actingRole !== role) {
    const switched = await api.post('/api/auth/role', { role });
    expect(switched.status, `${role} に切り替えられません（このアカウントが ${role} を持っていない可能性）`).toBe(200);
    const again = await api.get('/api/auth/me');
    expect(again.status, `${role} に切り替えた後のセッションが無効です`).toBe(200);
    user = again.body?.user as Partial<SessionUser> | undefined;
  }
  expect(user?.actingRole, `${role} の操作する人が想定と違う`).toBe(role);
  session.user = {
    id: String(user?.id ?? ''),
    actingRole: String(user?.actingRole ?? ''),
    roles: Array.isArray(user?.roles) ? (user?.roles as string[]) : [],
    isAdmin: user?.isAdmin === true,
  };
  return session;
}

/** 失敗時に残った依頼を件名から特定する（削除はしない）。 */
async function findRequestsByTitle(api: Api, title: string): Promise<{ id: string; title: string }[]> {
  const res = await api.get(`/api/requests?q=${encodeURIComponent(title)}&pageSize=100`).catch(() => null);
  if (!res || res.status !== 200) return [];
  const items = (res.body?.items ?? []) as { id: string; title: string }[];
  return items.filter((item) => item.title === title).map((item) => ({ id: item.id, title: item.title }));
}
