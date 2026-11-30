import { randomBytes } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { noHorizontalScroll, openNav, signInOwner } from './helpers';

test('notifications: recipient with chosen events, link state and templates', async ({
  page,
}) => {
  const name = `Menejer ${randomBytes(3).toString('hex')}`;
  await signInOwner(page);
  await openNav(page, 'Bildirishnomalar');
  await expect(page.getByLabel(/Bot tokeni/)).toBeVisible();
  await expect(page.getByLabel(/Bot tokeni/)).toHaveAttribute(
    'type',
    'password',
  );

  await page.getByRole('tab', { name: 'Qabul qiluvchilar' }).click();
  await page.getByRole('button', { name: '+ Qabul qiluvchi qo‘shish' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Nomi', { exact: true }).fill(name);
  await dialog.getByLabel('Smena yopildi').uncheck();
  await dialog.getByRole('button', { name: 'Saqlash' }).click();
  await expect(dialog).toBeHidden();

  const row = page.locator('.ops-item', { hasText: name });
  await expect(row).toContainText('Ulanmagan');
  await expect(row).toContainText('Smena ochildi');
  await expect(row).not.toContainText('Smena yopildi');
  // «Telegram’da ulash» (QR / deep link) needs a connected bot; this business has none.
  await expect(
    row.getByRole('button', { name: 'Telegram’da ulash' }),
  ).toHaveCount(0);
  await noHorizontalScroll(page);

  await page.getByRole('tab', { name: 'Shablonlar' }).click();
  await expect(page.getByLabel('Kunlik hisobot', { exact: true })).toHaveValue(
    /Kunlik hisobot/,
  );
});
