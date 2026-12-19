import {test,expect} from '@playwright/test';
import sharp from 'sharp';

test('verified layouts update the center canvas before apply and clear on cancel',async({page})=>{
  test.setTimeout(60000);
  await page.goto('/');
  await page.locator('[data-tab-mode="deco"]').click();
  await page.locator('.choice-block').first().click();
  const byId=(id:string)=>page.getByTestId('black-fill-'+id);
  await page.locator('[data-tab-mode="extra"]').click();
  await page.getByTestId('extra-entry-black-area-fill-button').click();
  const canvas=page.locator('.pixi-host canvas');
  await expect(canvas).toBeVisible();
  const box=(await canvas.boundingBox())!;
  const cx=box.x+box.width/2,cy=box.y+box.height/2;
  for(const [x,y] of [[-75,-60],[75,-60],[75,60],[-75,60]])await page.mouse.click(cx+x,cy+y);
  await byId('zone-dump').click();
  for(const [x,y] of [[-44,-20],[-10,-20],[-10,20],[-44,20]])await page.mouse.click(cx+x,cy+y);
  await page.locator('[data-testid="black-area-fill-panel"] details.pin-outline-disclosure').last().locator('summary').click();
  const sync=byId('sync-stage');
  await expect(sync).toBeChecked();
  const dark=async()=>{
    const image=await page.screenshot({clip:{x:cx-75,y:cy-60,width:150,height:120}});
    const rgb=await sharp(image).removeAlpha().raw().toBuffer();
    let count=0;
    for(let i=0;i<rgb.length;i+=3)if(Math.max(rgb[i],rgb[i+1],rgb[i+2])<36)count++;
    return count;
  };
  const base=await dark();
  await byId('generate-button').click();
  await expect(byId('stop-apply')).toBeEnabled({timeout:20000});
  await expect.poll(dark,{timeout:15000}).toBeGreaterThan(base+600);
  await sync.uncheck();
  await expect.poll(dark).toBeLessThan(base+300);
  await sync.check();
  await expect.poll(dark).toBeGreaterThan(base+600);
  await byId('cancel').click();
  await expect.poll(dark).toBeLessThan(base+300);
});
