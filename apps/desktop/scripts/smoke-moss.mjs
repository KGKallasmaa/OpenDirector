import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE));
const browser = await chromium.launch(process.platform === 'win32' ? { channel: 'msedge' } : {});
const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 960 } });
page.setDefaultTimeout(12000);
const base = process.argv[2];
try {
  const opening = page.waitForRequest('**/open-canvas');
  await page.goto(base + '/');
  const project = new URL((await opening).url()).pathname.replace(/\/open-canvas$/, '');
  const welcome = page.locator('dialog.cw-welcome');
  const click = name => welcome.getByRole('button', { name, exact: true }).click();
  await click('Get started');
  await click('Set up a language model');
  await welcome.getByLabel('Service URL (Base URL)').fill(process.argv[3]);
  await welcome.getByLabel('API Key', { exact: true }).fill('fixture-only');
  await click('Fetch models');
  await welcome.getByText('smoke-chat', { exact: true }).first().waitFor();
  await click('Save and continue');
  await click('Create on canvas');
  await welcome.getByRole('checkbox', { name: 'Generate an image' }).check();
  await click('Set up a local image model');
  const dialog = page.getByRole('dialog', { name: 'Local image models', exact: true });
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
  await dialog.getByRole('button', { name: 'Use OpenMOSS-Team/MOSS-Image-SFT', exact: true }).click();
  const configId = await welcome.getByRole('combobox', { name: 'Choose a text-to-image model' }).inputValue();
  assert.ok(configId);
  await click('Start creating');
  await welcome.waitFor({ state: 'hidden' });
  const canvas = await page.request.get(base + project + '/canvas', { headers: { 'X-OpenDirector-Request': '1' } });
  assert.ok(canvas.ok(), await canvas.text());
  assert.deepEqual((await canvas.json()).snapshot.generationSpecs.map(spec => spec.modelConfigId), [configId]);
  console.log('First-run language setup reached the canvas with the deployed MOSS model');
} catch (error) {
  console.error(await page.locator('body').innerText());
  throw error;
} finally {
  await browser.close();
}
