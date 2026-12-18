import AxeBuilder from '@axe-core/playwright';
import { expect, type Locator, type Page, type TestInfo } from '@playwright/test';

/** Press Tab (or Shift+Tab) until `target` (or an element inside it) has focus. Fails if unreachable. */
export async function tabTo(page: Page, target: Locator, { max = 150, reverse = false } = {}): Promise<void> {
  await expect(target).toBeVisible();
  for (let i = 0; i < max; i++) {
    // Re-resolve every step: lazily loaded widgets (e.g. Monaco) replace their placeholder element.
    const focused = await target.evaluate((el) => el === document.activeElement || el.contains(document.activeElement));
    if (focused) return;
    await page.keyboard.press(reverse ? 'Shift+Tab' : 'Tab');
  }
  throw new Error(`Keyboard focus never reached ${target.toString()} within ${max} Tab presses`);
}

/** Activate a control with the keyboard only: focus it with Tab, then press Enter (or Space). */
export async function keyboardActivate(page: Page, target: Locator, key: 'Enter' | ' ' = 'Enter'): Promise<void> {
  await tabTo(page, target);
  await page.keyboard.press(key);
}

/** Navigate with the side navigation using only the keyboard. */
export async function navigateByKeyboard(page: Page, linkName: string | RegExp, expectedPath: RegExp): Promise<void> {
  const nav = page.getByRole('navigation', { name: /side navigation/i }).or(page.locator('nav[aria-label]').filter({ has: page.getByRole('link') })).first();
  await keyboardActivate(page, nav.getByRole('link', { name: linkName, exact: typeof linkName === 'string' }).first());
  await expect(page).toHaveURL(expectedPath);
}

export interface FocusAudit {
  reached: number;
  unreachable: string[];
  stuckAt?: string;
}

/**
 * Walks the full Tab cycle of the page from the top. Detects keyboard traps (focus stops moving
 * or never cycles back to the document) and visible, enabled, tabbable controls that Tab never reaches.
 */
export async function auditKeyboard(page: Page, { maxTabs = 400 } = {}): Promise<FocusAudit> {
  await page.evaluate(() => {
    (window as unknown as { __reached: Set<Element> }).__reached = new Set();
    document.addEventListener('focusin', (e) => (window as unknown as { __reached: Set<Element> }).__reached.add(e.target as Element), { capture: true });
    // Reset the sequential focus navigation starting point to the top of the document.
    document.body.setAttribute('tabindex', '-1');
    document.body.focus();
    document.body.removeAttribute('tabindex');
    window.scrollTo(0, 0);
  });
  const describe = () =>
    page.evaluate(() => {
      const el = document.activeElement;
      if (!el || el === document.body) return 'body';
      const label = el.getAttribute('aria-label') ?? (el.textContent ?? '').trim().slice(0, 40);
      // Tag elements so repeated controls with identical labels are still told apart.
      const w = window as unknown as { __focusSeq?: number };
      if (!(el as HTMLElement).dataset.focusAuditId) (el as HTMLElement).dataset.focusAuditId = String((w.__focusSeq = (w.__focusSeq ?? 0) + 1));
      return `${el.tagName.toLowerCase()}#${(el as HTMLElement).dataset.focusAuditId}[${label}]`;
    });
  let previous = '';
  let repeats = 0;
  let stuckAt: string | undefined;
  let left = false;
  for (let i = 0; i < maxTabs; i++) {
    await page.keyboard.press('Tab');
    const current = await describe();
    if (i > 0 && current === 'body') {
      left = true; // focus cycled off the end of the page: no trap
      break;
    }
    repeats = current === previous ? repeats + 1 : 0;
    if (repeats >= 3) {
      stuckAt = current;
      break;
    }
    previous = current;
  }
  const result = await page.evaluate(() => {
    const reached = (window as unknown as { __reached: Set<Element> }).__reached;
    const selector = 'a[href], button, input:not([type=hidden]), select, textarea, [tabindex]';
    const candidates = [...document.querySelectorAll<HTMLElement>(selector)].filter((el) => {
      if (el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true') return false;
      if (el.tabIndex < 0) return false;
      if (el.closest('[inert], [aria-hidden="true"]')) return false;
      const r = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    });
    const isReached = (el: HTMLElement) => [...reached].some((r) => r === el || el.contains(r) || r.contains(el));
    const unreachable = candidates
      // Native radio groups expose a single tab stop; the others are reached with arrow keys.
      .filter((el) => !(el instanceof HTMLInputElement && el.type === 'radio' && el.name && [...reached].some((r) => r instanceof HTMLInputElement && r.type === 'radio' && r.name === el.name)))
      .filter((el) => !isReached(el))
      .map((el) => `${el.tagName.toLowerCase()}[${el.getAttribute('aria-label') ?? (el.textContent ?? '').trim().slice(0, 40)}]`);
    return { reached: reached.size, unreachable };
  });
  // Focus never cycling back to the document within maxTabs on these pages also indicates a trap.
  if (!left && !stuckAt) stuckAt = `no exit after ${maxTabs} tabs (last: ${previous})`;
  return { ...result, stuckAt };
}

/** Runs axe (WCAG 2.0/2.1/2.2 A and AA) and returns serious/critical violations; attaches the full report. */
export async function axeSerious(page: Page, testInfo: TestInfo, name: string) {
  await settle(page);
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  await testInfo.attach(`axe-${name}.json`, { body: JSON.stringify(results.violations, null, 2), contentType: 'application/json' });
  return results.violations
    .filter((v) => v.impact === 'serious' || v.impact === 'critical')
    .map((v) => ({ id: v.id, impact: v.impact, help: v.help, targets: v.nodes.slice(0, 5).map((n) => n.target.join(' ')) }));
}

/** Registers and validates a mock AWS account through the API using the browser session's cookies. */
export async function registerAccount(page: Page, accountNumber: string, alias: string): Promise<string> {
  const cookies = await page.context().cookies();
  const csrf = decodeURIComponent(cookies.find((c) => c.name === 'csrf_token')!.value);
  const headers = { 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' };
  const res = await page.request.post('/api/v1/accounts', {
    headers,
    data: { accountNumber, alias, roleArn: `arn:aws:iam::${accountNumber}:role/ConsoleRole`, queryRoleArn: `arn:aws:iam::${accountNumber}:role/ConsoleQueryRole`, regions: ['us-east-1', 'us-west-2'], defaultRegion: 'us-east-1' },
  });
  expect(res.status(), await res.text()).toBe(201);
  const id = (await res.json()).data.id as string;
  expect((await page.request.post(`/api/v1/accounts/${id}/validate`, { headers })).status()).toBe(200);
  return id;
}

/** Waits for network-driven rendering and entry animations/transitions to finish (axe measures rendered colors). */
export async function settle(page: Page): Promise<void> {
  await page.waitForLoadState('networkidle');
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running'), undefined, { timeout: 5_000 }).catch(() => undefined);
}

/**
 * Choose an option in a Cloudscape Select/Autosuggest using only the keyboard:
 * Tab to the trigger, open it with Enter, Arrow-Down until the highlighted option matches, Enter.
 */
export async function selectByKeyboard(page: Page, trigger: Locator, option: string | RegExp, { maxSteps = 60 } = {}): Promise<void> {
  await tabTo(page, trigger);
  await page.keyboard.press('Enter');
  const matches = (text: string) => (typeof option === 'string' ? text.includes(option) : option.test(text));
  const highlightedText = () =>
    page.evaluate(() => {
      const active = document.activeElement;
      const id = active?.getAttribute('aria-activedescendant');
      const el = id ? document.getElementById(id) : null;
      return el?.textContent ?? '';
    });
  // Walk down the list; at the end (highlight stops changing) walk back up.
  let key: 'ArrowDown' | 'ArrowUp' = 'ArrowDown';
  let previous: string | undefined;
  let unchanged = 0;
  for (let i = 0; i < maxSteps; i++) {
    await page.keyboard.press(key);
    const highlighted = await highlightedText();
    if (matches(highlighted)) {
      await page.keyboard.press('Enter');
      return;
    }
    unchanged = highlighted === previous ? unchanged + 1 : 0;
    previous = highlighted;
    if (unchanged >= 2) {
      if (key === 'ArrowUp') break;
      key = 'ArrowUp';
      unchanged = 0;
    }
  }
  throw new Error(`Option ${String(option)} was not reachable with the keyboard`);
}

/** Type into a text field reached with Tab (select-all first so existing values are replaced). */
export async function typeInto(page: Page, field: Locator, text: string): Promise<void> {
  await tabTo(page, field);
  // Native inputs follow the host OS shortcut (Cmd+A on macOS, Ctrl+A elsewhere).
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.type(text);
}

/** Asserts the page has no keyboard trap and no visible control that Tab cannot reach. */
export async function expectKeyboardOperable(page: Page): Promise<void> {
  const audit = await auditKeyboard(page);
  expect(audit.stuckAt, 'keyboard trap').toBeUndefined();
  expect(audit.unreachable, 'controls unreachable with Tab').toEqual([]);
  expect(audit.reached, "at least one control receives focus").toBeGreaterThan(0);
}
