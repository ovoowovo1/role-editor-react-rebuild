import { expect, test } from '@playwright/test';
import { expectNoPageErrors, watchPageErrors, importRoleFile, makeEditorSmokeRole, writeRoleFixture } from './editorSmoke.helpers';

test('pin outline full workflow: place, drag, Ctrl+Z/Y, edit mode, edge select, generate & atomic replace', async ({
  page
}) => {
  const monitor = watchPageErrors(page);
  await page.goto('/', { waitUntil: 'domcontentloaded' });

  // 1. Open Extra -> Pin Outline
  await page.locator('[data-tab-mode="extra"]').click();
  await expect(page.getByTestId('extra-entry-chooser')).toBeVisible();
  await page.getByTestId('extra-entry-pin-outline-button').click();

  const panel = page.getByTestId('pin-outline-panel');
  await expect(panel).toBeVisible();
  await expect(page.getByTestId('pin-outline-mode-add')).toHaveAttribute('aria-pressed', 'true');

  // 2. Place 4 pins on the PixiJS stage canvas to form a closed quad
  const canvas = page.locator('.pixi-host canvas');
  await expect(canvas).toBeVisible();
  const box = await canvas.boundingBox();
  if (!box || box.width < 100 || box.height < 100) {
    throw new Error('Expected stage canvas to have a valid bounding box');
  }

  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  const corners: Array<[number, number]> = [
    [cx - 75, cy - 75],
    [cx + 75, cy - 75],
    [cx + 75, cy + 75],
    [cx - 75, cy + 75]
  ];

  const badge = panel.locator('.pin-outline-badge');
  for (let i = 0; i < corners.length; i += 1) {
    const [x, y] = corners[i];
    await page.mouse.click(x, y);
    await expect(badge).toContainText(String(i + 1));
  }

  // 3. Drag pin #1 in Add & Drag mode — must move existing pin without spawning a 5th pin
  await page.mouse.move(corners[0][0], corners[0][1]);
  await page.mouse.down();
  await page.mouse.move(corners[0][0] + 14, corners[0][1] + 10, { steps: 5 });
  await page.mouse.up();
  await expect(badge).toContainText('4');

  // 4. Chronological Ctrl+Z / Ctrl+Y undo & redo for pin edits
  await page.keyboard.press('Control+z'); // undo drag
  await page.keyboard.press('Control+z'); // undo 4th pin
  await expect(badge).toContainText('3');
  await page.keyboard.press('Control+y'); // redo 4th pin
  await expect(badge).toContainText('4');

  // 5. Switch to Move Only (edit) mode — clicking empty canvas must NOT add a 5th pin
  await page.getByTestId('pin-outline-mode-edit').click();
  await expect(page.getByTestId('pin-outline-mode-edit')).toHaveAttribute('aria-pressed', 'true');
  await page.mouse.click(cx, cy);
  await expect(badge).toContainText('4');

  // 6. Use native <select> edge picker to configure curve & formula edges
  const edgeSelect = page.getByTestId('pin-outline-edge-select');
  await expect(edgeSelect).toBeVisible();
  await expect(edgeSelect.locator('option')).toHaveCount(4);

  await edgeSelect.selectOption('0');
  await panel.locator('.extra-segmented button', { hasText: /曲線|Curve/ }).click();
  await expect(panel.locator('.pin-outline-curve-controls')).toBeVisible();

  await edgeSelect.selectOption('1');
  await panel.locator('.extra-segmented button', { hasText: /公式|Formula/ }).click();
  await expect(panel.locator('.pin-outline-formula-controls')).toBeVisible();

  // 7. Generate outline & verify summary strip + single LayerList group
  const generateBtn = page.getByTestId('pin-outline-generate-button');
  await expect(generateBtn).toBeEnabled();
  await generateBtn.click();

  const summaryStrip = panel.locator('.pin-outline-summary-strip');
  await expect(summaryStrip).toBeVisible();
  await expect(summaryStrip).toContainText('100%');

  const groupRows = page.locator('[data-testid^="group-row-"]');
  await expect(groupRows).toHaveCount(1);

  // 8. Regenerate & Replace — must atomically replace without creating a 2nd group
  await generateBtn.click();
  await expect(groupRows).toHaveCount(1);

  expectNoPageErrors(monitor);
});

test("regenerating an outline inside an existing parent keeps the nesting", async ({
	page,
}, info) => {
	const monitor = watchPageErrors(page);
	const fixture = await writeRoleFixture(
		info,
		"outline-parent",
		makeEditorSmokeRole(2, { grouped: true }),
	);
	await importRoleFile(page, fixture, 2);
	await page.locator('[data-tab-mode="extra"]').click();
	await page.getByTestId("extra-entry-pin-outline-button").click();
	const canvas = page.locator(".pixi-host canvas");
	await expect(canvas).toBeVisible();
	const box = (await canvas.boundingBox())!;
	const cx = box.x + box.width / 2,
		cy = box.y + box.height / 2;
	for (const [dx, dy] of [
		[-50, -50],
		[50, -50],
		[50, 50],
		[-50, 50],
	])
		await page.mouse.click(cx + dx, cy + dy);
	const generate = page.getByTestId("pin-outline-generate-button");
	await expect(generate).toBeEnabled();
	await generate.click();
	const rows = page.locator("[data-group-id]");
	await expect(rows).toHaveCount(2);
	const parent = page.getByTestId("group-row-e2e-group-1");
	const childId = (
		await rows.evaluateAll((nodes) =>
			nodes.map((n) => n.getAttribute("data-group-id")),
		)
	).find((id) => id !== "e2e-group-1")!;
	const child = page.getByTestId("group-row-" + childId);
	const toggle = page.getByTestId("group-toggle-" + childId);
	if ((await toggle.textContent()) === "▾") await toggle.click();
	await parent.scrollIntoViewIfNeeded();
	await page.getByTestId("group-drag-" + childId).scrollIntoViewIfNeeded();
	const source = (await page
		.getByTestId("group-drag-" + childId)
		.boundingBox())!;
	const target = (await parent.boundingBox())!;
	await page.mouse.move(
		source.x + source.width / 2,
		source.y + source.height / 2,
	);
	await page.mouse.down();
	await page.mouse.move(
		target.x + target.width / 2,
		target.y + target.height / 2,
		{ steps: 5 },
	);
	await expect(parent).toHaveClass(/join-target/, { timeout: 5000 });
	await page.mouse.up();
	await expect(child).toHaveAttribute("data-depth", "1");
	await page.getByTestId("group-visibility-e2e-group-1").click();
	await expect(parent).toHaveClass(/muted/);
	await generate.click();
	await expect(child).toHaveCount(0);
	await expect(rows).toHaveCount(2);
	const replacement = rows.filter({ hasNotText: "E2E Group" });
	await expect(replacement).toHaveAttribute("data-depth", "1", {
		timeout: 5000,
	});
	await expect(parent).toHaveClass(/muted/);
	const replacementId = (await replacement.getAttribute("data-group-id"))!;
	const replacementToggle = page.getByTestId("group-toggle-" + replacementId);
	await expect(replacementToggle).toHaveText("▸");
	await replacementToggle.click();
	const visibility = page.locator(
		'[data-testid^="layer-visibility-"]:not([data-testid="layer-visibility-head"])',
	);
	expect(await visibility.count()).toBeGreaterThan(2);
	for (const button of await visibility.all())
		await expect(button).toHaveText("○");
	await page.getByTestId("undo-button").click();
	await expect(child).toHaveAttribute("data-depth", "1");
	await page.getByTestId("redo-button").click();
	await expect(replacement).toHaveAttribute("data-depth", "1");
	expectNoPageErrors(monitor);
});
