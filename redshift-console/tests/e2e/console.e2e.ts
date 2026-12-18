/**
 * Browser e2e (AC-01, AC-06/07, AC-13/14, AC-19, AC-22): every interaction uses the keyboard only
 * (Tab / Shift+Tab / Enter / Space / arrows / typing). Each visited page is checked with axe for
 * serious or critical WCAG 2.2 A/AA violations and walked with Tab for traps and unreachable controls.
 */
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import {
  axeSerious,
  expectKeyboardOperable,
  keyboardActivate,
  navigateByKeyboard,
  registerAccount,
  selectByKeyboard,
  settle,
  tabTo,
  typeInto,
} from './helpers';

test.describe.configure({ mode: 'serial' });

const suffix = String(Date.now()).slice(-6);
const primary = { number: `1111${suffix}11`.slice(0, 12), alias: `e2e-primary-${suffix}` };
const secondary = { number: `2222${suffix}22`.slice(0, 12), alias: `e2e-secondary-${suffix}` };
const bucket = `rc-mock-${primary.number}-us-east-1`;

let page: Page;
let context: BrowserContext;

async function checkPage(name: string): Promise<void> {
  await settle(page);
  expect(await axeSerious(page, test.info(), name), `axe serious/critical on ${name}`).toEqual([]);
  await expectKeyboardOperable(page);
}

async function runSql(sql: string): Promise<void> {
  const editor = page.getByRole('textbox', { name: /SQL query editor/i }).or(page.getByLabel(/SQL query editor/i)).first();
  await tabTo(page, editor);
  // Monaco picks Cmd vs Ctrl from the browser's user agent, not from the host OS.
  const mod = (await page.evaluate(() => /Mac/.test(navigator.userAgent))) ? 'Meta' : 'Control';
  await page.keyboard.press(`${mod}+A`);
  await page.keyboard.press('Delete');
  await page.keyboard.type(sql);
  // Monaco applies typed input asynchronously (EditContext); wait until the model shows it.
  await expect
    .poll(async () => (await page.locator('.monaco-editor .view-lines').innerText()).replace(/\s+/g, ' ').trim())
    .toBe(sql);
  await page.keyboard.press('Escape'); // close the autocomplete popup, which owns Enter while open
  const submitted = page.waitForResponse((r) => r.request().method() === 'POST' && /\/queries$/.test(new URL(r.url()).pathname));
  await page.keyboard.press(`${mod}+Enter`);
  const { data } = (await (await submitted).json()) as { data: { queryId: string } };
  // Wait until the page's own status polling reports this statement as finished.
  await page.waitForResponse(
    async (r) => r.url().includes(`/queries/${data.queryId}`) && !r.url().includes('/results') && ['FINISHED', 'FAILED', 'ABORTED'].includes((await r.json()).data?.status),
    { timeout: 30_000 },
  );
  await expect(page.getByRole('status').filter({ hasText: /finished|succeeded|available/i }).first()).toBeVisible();
}

test.beforeAll(async ({ browser }) => {
  context = await browser.newContext();
  page = await context.newPage();
});
test.afterAll(async () => {
  await context.close();
});

test('AC-01: keyboard sign-in, then choose an authorized account and region', async () => {
  await page.goto('/login');
  await checkPage('login');
  await keyboardActivate(page, page.getByRole('button', { name: /Sign in with Enterprise SSO/i }));
  await expect(page).toHaveURL(/\/dashboard$/);

  await registerAccount(page, primary.number, primary.alias);
  await registerAccount(page, secondary.number, secondary.alias);
  await page.reload();
  await settle(page);

  await selectByKeyboard(page, page.getByRole('button', { name: /AWS account selector/i }), secondary.alias);
  await expect(page.getByRole('button', { name: /AWS account selector/i })).toContainText(secondary.alias);
  await selectByKeyboard(page, page.getByRole('button', { name: /AWS region selector/i }), 'us-west-2');
  await expect(page.getByRole('navigation', { name: 'Breadcrumbs' })).toContainText(`${secondary.alias} · us-west-2`);

  await selectByKeyboard(page, page.getByRole('button', { name: /AWS account selector/i }), primary.alias);
  await selectByKeyboard(page, page.getByRole('button', { name: /AWS region selector/i }), 'us-east-1');
  await expect(page.getByRole('navigation', { name: 'Breadcrumbs' })).toContainText(`${primary.alias} · us-east-1`);
  await expect(page.getByRole('heading', { name: 'Resource Overview' })).toBeVisible();
  await checkPage('dashboard');
});

test('AC-21/22: listings and detail pages are keyboard-navigable and pass axe', async () => {
  await navigateByKeyboard(page, 'Namespaces', /\/redshift\/namespaces$/);
  await expect(page.getByRole('link', { name: 'analytics', exact: true })).toBeVisible();
  await checkPage('namespaces');
  await keyboardActivate(page, page.getByRole('link', { name: 'analytics', exact: true }));
  await expect(page).toHaveURL(/\/redshift\/namespaces\/analytics$/);
  await expect(page.getByRole('heading', { level: 1 })).toContainText('analytics');
  await checkPage('namespace-detail');

  await navigateByKeyboard(page, 'Workgroups', /\/redshift\/workgroups$/);
  // Search filter, reached and typed with the keyboard.
  await typeInto(page, page.getByRole('searchbox', { name: /Filter/i }).first(), 'analytics');
  await expect(page.getByRole('link', { name: 'analytics-workgroup' })).toBeVisible();
  await checkPage('workgroups');
  await keyboardActivate(page, page.getByRole('link', { name: 'analytics-workgroup' }));
  await expect(page).toHaveURL(/\/redshift\/workgroups\/analytics-workgroup$/);
  await expect(page.getByText(/jdbc:redshift:\/\//)).toBeVisible();
  await checkPage('workgroup-detail');

  for (const [link, path, name] of [
    ['Security & access', /\/security$/, 'security'],
    ['Monitoring & costs', /\/monitoring$/, 'monitoring'],
    ['Activity history', /\/activity$/, 'activity'],
    ['Audit logs', /\/audit$/, 'audit'],
    ['Snapshots & recovery', /\/redshift\/snapshots$/, 'snapshots'],
    ['Provisioning wizard', /\/redshift\/create$/, 'provisioning-wizard'],
  ] as const) {
    await navigateByKeyboard(page, link, path);
    await checkPage(name);
  }
});

test('AC-13/22: query editor runs SQL from the keyboard and does not trap Tab', async () => {
  await navigateByKeyboard(page, 'Query editor', /\/redshift\/query-editor/);
  await selectByKeyboard(page, page.getByRole('button', { name: /Workgroup/i }).first(), 'analytics-workgroup');
  await runSql('SELECT 1 AS result');
  const results = page.getByRole('table', { name: /results/i }).first();
  await expect(results.getByRole('cell', { name: '1', exact: true })).toBeVisible();
  // Tab must leave the editor (Monaco tabFocusMode); focus lands on a control after it.
  await page.keyboard.press('Tab');
  expect(await page.evaluate(() => document.activeElement?.closest('.monaco-editor') === null)).toBe(true);
  await checkPage('query-editor');
});

test('AC-06/07: browser upload through the mock S3 endpoint, COPY import and row-count check', async () => {
  // Upload, COPY job and polling take ~20-30 s; leave headroom on loaded CI machines.
  test.setTimeout(180_000);
  // Fixture table, created from the query editor.
  await runSql('CREATE TABLE public.e2e_orders (id int8, customer varchar(64), amount decimal(10,2), created_at date)');

  // Expand the collapsed "Supporting AWS Services" section and open the bucket, keyboard only.
  const nav = page.getByRole('navigation', { name: /side navigation/i });
  await keyboardActivate(page, nav.getByRole('button', { name: 'Supporting AWS Services' }));
  await navigateByKeyboard(page, 'S3 buckets', /\/s3\/buckets$/);
  await checkPage('buckets');
  await keyboardActivate(page, page.getByRole('link', { name: bucket }));
  await expect(page).toHaveURL(new RegExp(`/s3/buckets/${bucket}$`));
  await checkPage('bucket-detail');
  const rows = Array.from({ length: 100 }, (_, i) => `${i + 1},customer-${i + 1},${(i + 1).toFixed(2)},2026-01-01`);
  const csv = `id,customer,amount,created_at\n${rows.join('\n')}\n`;
  const chooser = page.waitForEvent('filechooser');
  await keyboardActivate(page, page.getByRole('button', { name: 'Upload file' }).first());
  await (await chooser).setFiles({ name: 'e2e-orders.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
  await expect(page.getByText(`Verified upload of s3://${bucket}/e2e-orders.csv`)).toBeVisible();

  await navigateByKeyboard(page, 'S3 import (COPY)', /\/redshift\/import$/);
  await selectByKeyboard(page, page.getByRole('button', { name: /S3 bucket/i }).first(), bucket);
  await selectByKeyboard(page, page.getByRole('button', { name: /S3 object key/i }).first(), 'e2e-orders.csv');
  await selectByKeyboard(page, page.getByRole('button', { name: /^Workgroup/i }).first(), 'analytics-workgroup');
  await typeInto(page, page.getByRole('textbox', { name: 'Destination table' }), 'e2e_orders');
  await selectByKeyboard(page, page.getByRole('button', { name: /IAM role ARN/i }).first(), 'RedshiftDataRole');
  await checkPage('import');
  await keyboardActivate(page, page.getByRole('button', { name: 'Start COPY import' }));
  // Overall operation status (not an individual step) must reach Succeeded.
  await expect(page.getByRole('heading', { name: /IMPORT_S3/ })).toContainText('Succeeded', { timeout: 90_000 });
  await expect(page.getByText('6 of 6 steps completed')).toBeVisible();

  await navigateByKeyboard(page, 'Query editor', /\/redshift\/query-editor/);
  await selectByKeyboard(page, page.getByRole('button', { name: /Workgroup/i }).first(), 'analytics-workgroup');
  await runSql('SELECT COUNT(*) AS loaded FROM public.e2e_orders');
  await expect(page.getByRole('table', { name: /results/i }).first().getByRole('cell', { name: '100', exact: true })).toBeVisible();
});

test('AC-22: every remaining route passes axe and the Tab-cycle audit', async () => {
  const nav = page.getByRole('navigation', { name: /side navigation/i });
  const routes: Array<[string, RegExp]> = [
    ['Overview', /\/redshift$/],
    ['S3 export (UNLOAD)', /\/redshift\/export$/],
    ['IAM roles', /\/iam\/roles$/],
    ['IAM policies', /\/iam\/policies$/],
    ['VPC & subnets', /\/vpc\/networks$/],
    ['Security groups', /\/vpc\/security-groups$/],
    ['RDS databases', /\/rds\/databases$/],
    ['RDS integrations', /\/rds\/integrations$/],
    ['Settings', /\/settings$/],
  ];
  for (const [link, path] of routes) {
    if (!(await nav.getByRole('link', { name: link, exact: true }).isVisible())) {
      await keyboardActivate(page, nav.getByRole('button', { name: 'Supporting AWS Services' }));
    }
    await navigateByKeyboard(page, link, path);
    await checkPage(link);
  }
});

test('AC-19/22: confirmed deletion dialog is keyboard operable and produces an audit record', async () => {
  await navigateByKeyboard(page, 'Workgroups', /\/redshift\/workgroups$/);
  await keyboardActivate(page, page.getByRole('link', { name: 'analytics-workgroup' }));
  await expect(page).toHaveURL(/\/redshift\/workgroups\/analytics-workgroup$/);
  const deleteButton = page.getByRole('button', { name: 'Delete workgroup' });
  await keyboardActivate(page, deleteButton);
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await settle(page);
  expect(await axeSerious(page, test.info(), 'delete-dialog'), 'axe on dialog').toEqual([]);

  // Focus is confined to the modal and Escape closes it, returning focus to the trigger.
  for (let i = 0; i < 12; i++) {
    await page.keyboard.press('Tab');
    expect(await dialog.evaluate((d) => d.contains(document.activeElement))).toBe(true);
  }
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(deleteButton).toBeFocused();

  await page.keyboard.press('Enter');
  await expect(dialog).toBeVisible();
  const confirmInput = dialog.getByRole('textbox');
  const confirmButton = dialog.getByRole('button', { name: /Delete permanently/i });
  await typeInto(page, confirmInput, 'wrong-name');
  await expect(confirmButton).toBeDisabled();
  await typeInto(page, confirmInput, 'analytics-workgroup');
  await expect(confirmButton).toBeEnabled();
  await keyboardActivate(page, confirmButton);
  await expect(page).toHaveURL(/\/redshift\/workgroups$/);
  await expect(page.getByText(/deletion initiated/i)).toBeVisible();

  await navigateByKeyboard(page, 'Audit logs', /\/audit$/);
  await expect(page.getByText('WORKGROUP_DELETE_REQUESTED').first()).toBeVisible();
  await checkPage('audit-after-delete');
});
