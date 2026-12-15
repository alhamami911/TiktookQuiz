// Full demo in a real browser: dashboard and overlay side by side.
// Uses the installed Google Chrome; set BROWSER_CHANNEL=msedge to use Edge instead.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createTestDatabase, startApp } from './helpers.js';

const SHOTS = new URL('../artifacts/', import.meta.url);
let database, app, browser;
const problems = [];

before(async () => {
  await mkdir(SHOTS, { recursive: true });
  database = await createTestDatabase();
  app = await startApp(database.pool);
  browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL ?? 'chrome' });
});
after(async () => { await browser?.close(); await app?.close(); await database?.drop(); });

function watch(page, name) {
  page.on('pageerror', (error) => problems.push(`${name}: ${error.message}`));
  page.on('console', (message) => { if (/Content Security Policy/.test(message.text())) problems.push(`${name}: ${message.text()}`); });
}

async function openDemo() {
  const context = await browser.newContext({ viewport: { width: 1360, height: 900 }, locale: 'ar' });
  const page = await context.newPage();
  watch(page, 'dashboard');
  await page.goto(app.base);
  await page.getByLabel('اسم المستخدم').fill(`host-${randomUUID().slice(0, 8)}`);
  await page.getByLabel('كلمة المرور').fill('password-123');
  await page.getByRole('button', { name: 'إنشاء حساب جديد' }).click();
  await page.getByRole('button', { name: 'إنشاء جلسة تجريبية جاهزة' }).click();
  await page.getByRole('button', { name: 'بدء الجلسة' }).waitFor();
  const overlay = await (await browser.newContext({ viewport: { width: 1080, height: 1920 } })).newPage();
  watch(overlay, 'overlay');
  await overlay.goto(await page.getByRole('link', { name: 'معاينة' }).getAttribute('href'));
  return { page, overlay };
}

const step = (page, name) => page.locator(`body[data-step="${name}"]`).waitFor();
const shot = (page, name) => page.screenshot({ path: fileURLToPath(new URL(`${name}.png`, SHOTS)), fullPage: true, omitBackground: name.startsWith('overlay') });

test('host runs a full demo with a tie; dashboard and overlay agree', async () => {
  const { page, overlay } = await openDemo();
  const click = (name) => page.getByRole('button', { name, exact: true }).click();
  const answerAs = async (viewer) => {
    await page.getByLabel('المشاهد').fill(viewer);
    await click('إجابة صحيحة من هذا المشاهد');
    await step(overlay, 'closed');
  };

  // Add one question by hand, then remove it again.
  await page.getByLabel('السؤال', { exact: true }).fill('سؤال مؤقت');
  await page.getByLabel(/الإجابات المقبولة/).fill('نعم\nأجل');
  await click('إضافة السؤال');
  const added = page.locator('#questions li', { hasText: 'سؤال مؤقت' });
  await added.getByText('نعم، أجل').waitFor();
  await added.getByRole('button', { name: 'حذف' }).click();
  await added.waitFor({ state: 'detached' });

  await click('بدء الجلسة');
  await step(overlay, 'ready');
  await shot(page, 'dashboard-ready');
  await click('بدء الجولة');
  await step(overlay, 'open');
  assert.match(await overlay.locator('#seconds').textContent(), /^(30|29|28)$/);
  await shot(overlay, 'overlay-open');

  // Everyone answers at once: one winner, one point, and the rest are late.
  await click('إجابات صحيحة من الجميع معًا');
  await step(overlay, 'closed');
  await page.locator('#feed li').nth(4).waitFor();
  assert.equal(await page.locator('#feed li[data-outcome="won"]').count(), 1);
  assert.equal(await page.locator('#feed li[data-outcome="late"]').count(), 4);
  await click('إعادة إرسال آخر تعليق');
  await page.locator('#feed li[data-outcome="duplicate"]').waitFor();
  assert.equal(await overlay.locator('#headline').textContent(), 'سارة');
  await page.getByText('فاز بالجولة: سارة').waitFor();
  await shot(overlay, 'overlay-won');

  for (const winner of ['خالد', 'سارة', 'خالد']) {
    await click('السؤال التالي');
    await step(overlay, 'ready');
    await click('بدء الجولة');
    await step(overlay, 'open');
    await answerAs(winner);
  }
  await click('الانتقال إلى السؤال الفاصل');
  await step(overlay, 'choose_tiebreak');
  await shot(page, 'dashboard-tie');
  await page.getByRole('button', { name: /^فاصل:/ }).click();
  await step(overlay, 'ready');
  await click('بدء الجولة');
  await step(overlay, 'open');
  await page.getByLabel('المشاهد').fill('نورة');
  await click('إجابة صحيحة من هذا المشاهد');
  await page.locator('#feed li[data-outcome="ineligible"]').waitFor();
  assert.equal(await overlay.locator('body').getAttribute('data-step'), 'open');
  await answerAs('خالد');
  await click('إنهاء الجلسة');
  await step(overlay, 'finished');

  assert.equal(await overlay.locator('#headline').textContent(), 'خالد');
  await page.getByText('الفائز بالمسابقة: خالد').waitFor();
  assert.deepEqual(await overlay.locator('#rows li').allTextContents(), ['1خالد3 نقاط', '2سارةنقطتان']);
  assert.deepEqual(await page.locator('#leaderboard li').allTextContents(), ['1خالد3 نقاط', '2سارةنقطتان']);
  await shot(page, 'dashboard-finished');
  await shot(overlay, 'overlay-finished');
  assert.deepEqual(problems, []);
});

test('the overlay reconnects by itself after a server restart and after a reload', async () => {
  const { page, overlay } = await openDemo();
  await page.getByRole('button', { name: 'بدء الجلسة' }).click();
  await page.getByRole('button', { name: 'بدء الجولة' }).click();
  await step(overlay, 'open');
  const port = app.server.address().port;
  const question = await overlay.locator('#headline').textContent();

  await app.close();
  await page.locator('#online').waitFor();
  assert.equal(await overlay.locator('#headline').textContent(), question, 'the last picture stays on air');
  const { createApp } = await import('../src/app.js');
  const restarted = await createApp({ pool: database.pool });
  await new Promise((resolve) => restarted.server.listen(port, '127.0.0.1', resolve));
  app = { ...restarted, base: app.base };

  await page.locator('#online').waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: 'إجابة صحيحة من هذا المشاهد' }).click();
  await step(overlay, 'closed');
  assert.equal(await overlay.locator('#headline').textContent(), 'سارة');
  await overlay.reload();
  await step(overlay, 'closed');
  assert.equal(await overlay.locator('#rows li').count(), 1);

  await page.getByRole('button', { name: 'تعطيل', exact: true }).click();
  await step(overlay, 'ended');
  assert.equal(await overlay.locator('#screen').isVisible(), false);
  assert.deepEqual(problems, []);
});

test('autoplay runs a whole session unattended', async () => {
  const { page, overlay } = await openDemo();
  await page.getByRole('button', { name: 'بدء الجلسة' }).click();
  await page.getByRole('button', { name: 'تشغيل الجلسة تلقائيًا' }).click();
  await overlay.locator('body[data-step="finished"]').waitFor({ timeout: 90_000 });
  assert.ok(['سارة', 'خالد'].includes(await overlay.locator('#headline').textContent()));
  await page.getByText('الفائز بالمسابقة').waitFor();
  assert.deepEqual(problems, []);
});

test('phone-width dashboard and landscape overlay do not overflow', async () => {
  const { page, overlay } = await openDemo();
  await page.setViewportSize({ width: 390, height: 844 });
  await overlay.setViewportSize({ width: 1920, height: 1080 });
  await page.getByRole('button', { name: 'بدء الجلسة' }).click();
  await page.getByRole('button', { name: 'بدء الجولة' }).click();
  await step(overlay, 'open');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'dashboard overflows');
  await shot(page, 'dashboard-phone');
  await shot(overlay, 'overlay-landscape');
});
