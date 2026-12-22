import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE));
const browser = await chromium.launch(process.platform === 'win32' ? { channel: 'msedge' } : {});
const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 960 } });
page.setDefaultTimeout(12000);
const base = process.argv[2];
try {
  const projectId = crypto.randomUUID();
  const response = await page.request.post(base + '/api/creation/projects/' + projectId + '/commands', {
    headers: { 'X-OpenDirector-Request': '1' },
    data: { projectId, commandId: crypto.randomUUID(), type: 'project.create', payload: { name: 'First image' } },
  });
  assert.ok(response.ok(), await response.text());
  await page.goto(base + '/ai-tool/ai-canvas/' + projectId + '?setup=models');
  const dialog = page.locator('#settings-dialog');
  await dialog.getByRole('tab', { name: 'Local models', exact: true }).click();
  const card = dialog.locator('.cw-local-card').filter({ hasText: 'MOSS-Image-SFT' }).filter({ hasText: 'ComfyUI · CUDA' });
  await card.getByRole('button', { name: 'Set up model' }).click();
  assert.ok(await dialog.getByRole('switch', { name: 'Turbo LoRA' }).isChecked());
  const action = page.waitForResponse('**/api/local-models/recipes/moss-image-sft-comfyui/actions');
  await dialog.getByRole('button', { name: 'Download and start' }).click();
  const accepted = await action;
  assert.ok(accepted.ok(), await accepted.text());
  const result = dialog.getByRole('button', { name: /^(Done|Retry)$/ });
  await result.waitFor({ timeout: 900000 });
  assert.equal((await result.innerText()).trim(), 'Done');
  await result.click();
  await card.getByText('Running', { exact: true }).waitFor();
} catch (error) {
  console.error(await page.locator('body').innerText());
  throw error;
} finally {
  await browser.close();
}
