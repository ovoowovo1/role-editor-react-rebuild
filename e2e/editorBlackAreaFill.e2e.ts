import { expect, test, type Page } from '@playwright/test';
import { expectNoPageErrors, watchPageErrors, writeRoleFixture, importRoleFile, makeEditorSmokeRole } from './editorSmoke.helpers';
import { makeDecorationLayer, makeRoleDocument } from '../src/test/roleFixtures';

async function setup(page: Page) {
  await page.goto('/', { waitUntil: 'domcontentloaded' });

  // 1. Open Extra -> Black Area Fill
  await page.locator('[data-tab-mode="extra"]').click();
  await expect(page.getByTestId('extra-entry-chooser')).toBeVisible({timeout:30_000});
  await page.getByTestId('extra-entry-black-area-fill-button').click();

  const panel = page.getByTestId('black-area-fill-panel');
  await expect(panel).toBeVisible();

  await expect(page.getByTestId('black-fill-target-coverage')).toHaveValue('100');
  const budget = page.getByTestId('black-fill-preferred-layers');
  await expect(budget).toHaveValue('');
  const unlimited = page.getByTestId('black-fill-unlimited-budget');
  await expect(unlimited).toBeChecked();
  await budget.fill('40');
  await expect(unlimited).not.toBeChecked();
  await unlimited.check();
  await expect(page.getByTestId('black-fill-precision-coarse')).toHaveCount(0);

  const canvas = page.locator('.pixi-host canvas');
  await expect(canvas).toBeVisible();
  const box = await canvas.boundingBox();
  if (!box || box.width < 100 || box.height < 100) {
    throw new Error('Expected stage canvas to have a valid bounding box');
  }

  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;

  // 2. Pin 4 corners for outer Black Target zone (large blue polygon)
  const targetCorners: Array<[number, number]> = [
    [cx - 75, cy - 60],
    [cx + 75, cy - 60],
    [cx + 75, cy + 60],
    [cx - 75, cy + 60]
  ];
  for (const [x, y] of targetCorners) {
    await page.mouse.click(x, y);
  }
  await expect(page.getByTestId('black-fill-zone-target')).toContainText('(4)');

  // 3. Switch to Non-Black Dump zone: clicking OUTSIDE the blue polygon must be ignored!
  await page.getByTestId('black-fill-zone-dump').click();
  await page.mouse.click(cx - 120, cy - 100);
  await expect(page.getByTestId('black-fill-zone-dump')).toContainText('(0)');

  // 4. Pin 4 corners STRICTLY INSIDE the blue polygon for the orange dump pocket
  const dumpCorners: Array<[number, number]> = [
    [cx - 44, cy - 20],
    [cx - 10, cy - 20],
    [cx - 10, cy + 20],
    [cx - 44, cy + 20]
  ];
  for (const [x, y] of dumpCorners) {
    await page.mouse.click(x, y);
  }
  await expect(page.getByTestId('black-fill-zone-dump')).toContainText('(4)');

}

test('black area fill workflow: V3 verified preview, cancel, apply and replace', async ({
  page
}) => {
  test.setTimeout(180_000);
  const monitor = watchPageErrors(page);
  await setup(page);
  const budget = page.getByTestId('black-fill-preferred-layers');
  const unlimited = page.getByTestId('black-fill-unlimited-budget');
  // Nothing should appear in the document until a verified layout is applied.
  await page.getByTestId('black-fill-generate-button').click();
  await expect(page.getByTestId('black-fill-v2-preview')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('black-fill-preview-grid')).toHaveCount(0);
  const stopApplyBtn = page.getByTestId('black-fill-stop-apply');
  await expect(stopApplyBtn).toBeEnabled({ timeout: 25_000 });
  await expect(page.getByTestId('fill-verified-samples')).toContainText('8×');
  await expect(page.getByTestId('black-fill-original-layers')).toBeVisible();
  await expect(page.getByTestId('black-fill-saved-layers')).toBeVisible();

  // Right-side LayerList stays unpolluted while running
  const layerRows = page.locator('[data-testid^="layer-row-"]');
  expect(await layerRows.count()).toBe(1);

  await page.getByTestId('black-fill-highlight-gaps').uncheck();
  await page.getByTestId('black-fill-cancel').click();
  await expect(page.getByTestId('black-fill-v2-preview')).toHaveCount(0);
  await expect(layerRows).toHaveCount(1);
  // Apply the last verified result while exact-mode search is still running.
  await page.getByTestId('black-fill-target-coverage').press('End');
  await expect(unlimited).toBeChecked();
  await page.getByTestId('black-fill-generate-button').click();
  await expect(stopApplyBtn).toBeEnabled({ timeout: 25_000 });
  await stopApplyBtn.click();

  await expect(page.getByTestId('black-fill-stats')).toBeVisible({ timeout: 20_000 });
  const layerCountText = await page.getByTestId('black-fill-stat-layers').textContent();
  expect(Number(layerCountText?.replace(/,/g, '') ?? 0)).toBeGreaterThan(0);
  const original = Number(await page.getByTestId('black-fill-original-layers').textContent());
  const saved = Number(await page.getByTestId('black-fill-saved-layers').textContent());
  expect(original - saved).toBe(Number(layerCountText));
  expect(saved).toBeGreaterThanOrEqual(0);
  await expect(page.getByTestId('black-fill-stat-spill')).toHaveText('0 px');
  const leak = await page.getByTestId('black-fill-stat-leak').textContent();
  expect(parseFloat(leak!)).toBeLessThanOrEqual(0.5);

  // 8. Verify layers were inserted into the right-side LayerList
  expect(await layerRows.count()).toBeGreaterThan(1);

  if (Number(layerCountText) > 1) {
    await page.getByTestId('black-fill-generate-button').click();
    await expect(stopApplyBtn).toBeEnabled({ timeout: 25_000 });
    await stopApplyBtn.click();
    const newCount = Number(await page.getByTestId('black-fill-stat-layers').textContent());
    await expect(layerRows).toHaveCount(newCount + 1);
  }
  expectNoPageErrors(monitor);
});

test('black area fill workflow: multiple non-black dump areas', async ({ page }) => {
  const monitor = watchPageErrors(page);
  await page.goto('/', { waitUntil: 'domcontentloaded' });

  await page.locator('[data-tab-mode="extra"]').click();
  await expect(page.getByTestId('extra-entry-chooser')).toBeVisible();
  await page.getByTestId('extra-entry-black-area-fill-button').click();
  await expect(page.getByTestId('black-area-fill-panel')).toBeVisible();

  const canvas = page.locator('.pixi-host canvas');
  await expect(canvas).toBeVisible();
  const box = await canvas.boundingBox();
  if (!box || box.width < 100 || box.height < 100) {
    throw new Error('Expected stage canvas to have a valid bounding box');
  }
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;

  // 1. Pin outer blue target polygon
  const targetCorners: Array<[number, number]> = [
    [cx - 85, cy - 60],
    [cx + 85, cy - 60],
    [cx + 85, cy + 60],
    [cx - 85, cy + 60]
  ];
  for (const [x, y] of targetCorners) {
    await page.mouse.click(x, y);
  }
  await expect(page.getByTestId('black-fill-zone-target')).toContainText('(4)');

  // 2. Pin first orange dump area (left pocket)
  await page.getByTestId('black-fill-zone-dump').click();
  const dump1Corners: Array<[number, number]> = [
    [cx - 58, cy - 22],
    [cx - 22, cy - 22],
    [cx - 22, cy + 22],
    [cx - 58, cy + 22]
  ];
  for (const [x, y] of dump1Corners) {
    await page.mouse.click(x, y);
  }
  await expect(page.getByTestId('black-fill-dump-item-0')).toContainText('(4)');

  // 3. Add second orange dump area and pin right pocket inside target
  await page.getByTestId('black-fill-dump-add').click();
  await expect(page.getByTestId('black-fill-dump-item-1')).toBeVisible();
  await expect(page.getByTestId('black-fill-dump-item-1')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('black-fill-dump-item-1')).toContainText('(0)');

  // Clicking outside the target polygon must still be ignored on dump area 2
  await page.mouse.click(cx + 130, cy - 100);
  await expect(page.getByTestId('black-fill-dump-item-1')).toContainText('(0)');

  const dump2Corners: Array<[number, number]> = [
    [cx + 22, cy - 22],
    [cx + 58, cy - 22],
    [cx + 58, cy + 22],
    [cx + 22, cy + 22]
  ];
  for (const [x, y] of dump2Corners) {
    await page.mouse.click(x, y);
  }
  await expect(page.getByTestId('black-fill-dump-item-0')).toContainText('(4)');
  await expect(page.getByTestId('black-fill-dump-item-1')).toContainText('(4)');

  // 4. Switch between dump areas and confirm active pin count tracks selection
  await page.getByTestId('black-fill-dump-item-0').click();
  await expect(page.getByTestId('black-fill-dump-item-0')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('black-fill-zone-dump')).toContainText('(4)');
  await page.getByTestId('black-fill-dump-item-1').click();
  await expect(page.getByTestId('black-fill-dump-item-1')).toHaveAttribute('aria-pressed', 'true');

  // 5. Generate & apply with both dump areas active
  await page.getByTestId('black-fill-generate-button').click();
  const stopApplyBtn = page.getByTestId('black-fill-stop-apply');
  await expect(stopApplyBtn).toBeEnabled({ timeout: 25_000 });
  await stopApplyBtn.click();

  await expect(page.getByTestId('black-fill-stats')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('black-fill-stat-spill')).toHaveText('0 px');
  const layerRows = page.locator('[data-testid^="layer-row-"]');
  expect(await layerRows.count()).toBeGreaterThan(1);

  // 6. Remove second dump area and confirm list shrinks back to 1
  await page.getByTestId('black-fill-dump-remove-1').click();
  await expect(page.getByTestId('black-fill-dump-item-1')).toHaveCount(0);
  await expect(page.getByTestId('black-fill-dump-item-0')).toContainText('(4)');

  expectNoPageErrors(monitor);
});

test('Black Area Fill: importing a new document invalidates a verified old preview', async ({page},info)=>{
 const monitor=watchPageErrors(page);
 await setup(page);
 const rows=page.locator('[data-testid^="layer-row-"]');
 const stop=page.getByTestId('black-fill-stop-apply');
 await page.getByTestId('black-fill-generate-button').click();
 await expect(stop).toBeEnabled({timeout:25_000});
 await expect(rows).toHaveCount(1);
 const file=await writeRoleFixture(info,'fill-other-document',makeRoleDocument({name:'replacement role',decorations:[makeDecorationLayer('fresh-after-fill',{x:27})]}));
 await page.getByTestId('import-file-input').setInputFiles(file);
 await expect(rows).toHaveCount(2);
 await expect(stop).toHaveCount(0);
 await expect(page.getByTestId('black-fill-v2-preview')).toHaveCount(0);
 await expect(rows).toHaveCount(2);
 expectNoPageErrors(monitor);
});
test('Black Area Fill: normal apply can be undone and redone atomically',async({page})=>{
 const monitor=watchPageErrors(page);
 await setup(page);
 const rows=page.locator('[data-testid^="layer-row-"]');
 await page.getByTestId('black-fill-generate-button').click();
 const stop=page.getByTestId('black-fill-stop-apply');
 await expect(stop).toBeEnabled({timeout:25_000});
 await stop.click();
 await expect.poll(()=>rows.count()).toBeGreaterThan(1);
 const applied=await rows.count();
 await page.getByTestId('undo-button').click();
 await expect(rows).toHaveCount(1);
 await page.getByTestId('redo-button').click();
 await expect(rows).toHaveCount(applied);
 expectNoPageErrors(monitor);
});

for (const camp of ['royal','third']) {
  test(`white layer controls for ${camp}`, async ({page}) => {
    await page.goto('/', {waitUntil:'domcontentloaded'});
    await page.getByLabel('陣營').selectOption(camp);
    await page.locator('[data-tab-mode="extra"]').click();
    await page.getByTestId('extra-entry-black-area-fill-button').click();
    const panel=page.getByTestId('black-area-fill-panel');
    await panel.getByRole('button',{name:'填白',exact:true}).click();
    const cap=panel.getByTestId('white-fill-limit');
    const unlimited=panel.getByTestId('white-fill-unlimited-budget');
    await expect(cap).toHaveValue('500');
    await expect(unlimited).not.toBeChecked();
    for(const invalid of ['', '0','-1','1.5']){
      await cap.fill(invalid);
      await expect(cap).toHaveAttribute('aria-invalid','true');
    }
    await cap.fill('3000');
    await expect(cap).toHaveAttribute('aria-invalid','false');
    await unlimited.check();
    await expect(cap).toBeDisabled();
    await expect(cap).toHaveAttribute('placeholder','∞');
    await unlimited.uncheck();
    await expect(cap).toHaveValue('3000');
    await expect(cap).toBeEnabled();
    await panel.getByRole('button',{name:'填黑',exact:true}).click();
    await expect(panel.getByTestId('black-fill-unlimited-budget')).toBeChecked();
  });
}

test('white fill applies a verified two-pocket preview within the layer limit', async ({page}) => {
  const monitor = watchPageErrors(page);
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.getByLabel('陣營').selectOption('third', {timeout: 15000});
  await page.locator('[data-tab-mode="extra"]').click();
  await page.getByTestId('extra-entry-black-area-fill-button').click();
  await page.getByTestId('black-area-fill-panel').getByRole('button',{name:'填白',exact:true}).click();
  await expect(page.getByTestId('white-fill-limit')).toHaveValue('500');
  await page.getByTestId('white-fill-limit').fill('180');
  const canvas = page.locator('.pixi-host canvas');
  await expect(canvas).toBeVisible();
  const box = (await canvas.boundingBox())!;
  const pin = async (points:number[][]) => {
    for (const [x,y] of points) {
      await page.mouse.click(box.x+box.width/2+x,box.y+box.height/2+y);
    }
  };
  await pin([[-80,-65],[10,-100],[85,0],[10,100],[-80,65]]);
  await page.getByTestId('black-fill-zone-dump').click();
  await pin([[-25,-62],[20,-62],[0,-20]]);
  await page.getByTestId('black-fill-dump-add').click();
  await pin([[-25,62],[20,62],[0,20]]);
  await page.getByTestId('black-fill-generate-button').click();
  const apply = page.getByTestId('black-fill-stop-apply');
  await expect(apply).toBeEnabled({timeout:25000});
  await apply.click();
  await expect(page.getByTestId('black-fill-stat-spill')).toHaveText('0 px');
  const layers=Number(await page.getByTestId('black-fill-stat-layers').innerText());
  expect(layers).toBeGreaterThan(0);
  expect(layers).toBeLessThanOrEqual(180);
  expectNoPageErrors(monitor);
});


async function observe(
	p: Page,
	glob: string,
	rewrite: (source: string) => string,
) {
	await p.route(glob, async (route) => {
		const response = await route.fetch({ maxRetries: 2 });
		const src = await response.text(),
			body = rewrite(src);
		expect(body).not.toBe(src);
		await route.fulfill({ response, body });
	});
}
test("black fill samples an individually re-shown layer in a hidden group", async ({
	page,
}, info) => {
	const monitor = watchPageErrors(page);
	await observe(page, "**/character-stage/stageSceneLifecycle.ts*", (src) =>
		src.replace(/sceneRef\.current\s*=\s*scene;/, "$& window.scene = scene;"),
	);
	await observe(page, "**/conversion/blackAreaFillWorkerClient.ts*", (src) =>
		src.replace(
			"return request.options.precisionSearch",
			"window.underlayIds = request.underlay?.map(d => d.id) ?? []; return request.options.precisionSearch",
		),
	);
	const fixture = await writeRoleFixture(
		info,
		"hidden-group-visible-member",
		makeEditorSmokeRole(2, { grouped: true }),
	);
	await importRoleFile(page, fixture, 2);
	await page.getByTestId("group-visibility-e2e-group-1").click();
	const group = page.getByTestId("group-row-e2e-group-1");
	await expect(group).toHaveClass(/muted/);
	await expect(page.getByTestId("layer-visibility-e2e-deco-1")).toHaveText("○");
	await page.getByTestId("layer-visibility-e2e-deco-1").click();
	await expect(group).toHaveClass(/muted/);
	await expect(page.getByTestId("layer-visibility-e2e-deco-1")).toHaveText("◉");
	const rendered = () =>
		page.evaluate(() => {
			const scene = (
				window as unknown as {
					scene: {
						decoDisplays: Map<string, { container: { visible: boolean } }>;
					};
				}
			).scene;
			return ["e2e-deco-1", "e2e-deco-2"].map(
				(id) => scene?.decoDisplays.get(id)?.container.visible,
			);
		});
	await expect.poll(rendered).toEqual([true, false]);
	await page.locator('[data-tab-mode="extra"]').click();
	await page.getByTestId("extra-entry-black-area-fill-button").click();
	const canvas = page.locator(".pixi-host canvas");
	await expect(canvas).toBeVisible();
	const box = (await canvas.boundingBox())!;
	const cx = box.x + box.width / 2,
		cy = box.y + box.height / 2;
	for (const [x, y] of [
		[-75, -60],
		[75, -60],
		[75, 60],
		[-75, 60],
	])
		await page.mouse.click(cx + x, cy + y);
	await page.getByTestId("black-fill-zone-dump").click();
	for (const [x, y] of [
		[-44, -20],
		[-10, -20],
		[-10, 20],
		[-44, 20],
	])
		await page.mouse.click(cx + x, cy + y);
	await expect(page.getByTestId("black-fill-generate-button")).toBeEnabled();
	await page.getByTestId("black-fill-generate-button").click();
	await expect
		.poll(
			() =>
				page.evaluate(
					() => (window as unknown as { underlayIds?: string[] }).underlayIds,
				),
			{ timeout: 5000 },
		)
		.toEqual(["e2e-deco-1"]);
	await page.getByTestId("black-fill-cancel").click();
	expectNoPageErrors(monitor);
});
