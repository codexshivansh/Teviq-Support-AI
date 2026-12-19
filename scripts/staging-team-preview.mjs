import assert from 'node:assert/strict';

export const previewHost = 'teviq-support-ai-dashboard-git-staging-teviq-ai.vercel.app';
export const previewOrigin = 'https://' + previewHost;
export const stagingBackend = 'https://teviq-support-ai-staging.onrender.com';

export async function assertExpectedPreviewAsset(page, localAssets) {
  const expected = process.env.TEVIQ_QA_EXPECTED_PREVIEW_ASSET;
  if (!expected) return;
  assert.ok(!localAssets, 'A pinned canonical Preview run requires deployed assets.');
  const loaded = await page.evaluate(({ asset, origin }) =>
    location.origin === origin && [...document.scripts].some(script => script.getAttribute('src') === asset),
  { asset: expected, origin: previewOrigin });
  assert.ok(loaded, 'The signed-in browser opened a different Preview asset.');
}
