import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('GET /lora-panel/covers schedules refreshes by cache freshness', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lora-panel-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const ledgerPath = join(root, 'ledger.json');
  const cachePath = join(root, 'cache');
  const metaPath = join(cachePath, 'meta');
  const hour = 60 * 60 * 1000;
  const now = Date.now();
  const cases = [
    { file: 'expired-failure.safetensors', age: 2 * hour, error: 'network', images: [], pending: true },
    { file: 'recent-failure.safetensors', age: hour / 2, error: 'network', images: [], pending: false },
    {
      file: 'expired-success.safetensors',
      age: 8 * 24 * hour,
      error: '',
      images: [{ url: 'https://example.invalid/sample.jpg', width: 512, height: 768, nsfw: 0 }],
      pending: true,
    },
    { file: 'recent-empty-success.safetensors', age: 0, error: '', images: [], pending: false },
  ];

  const ledger = {};
  await mkdir(metaPath, { recursive: true });
  for (const [index, fixture] of cases.entries()) {
    const versionId = index + 1;
    ledger[fixture.file] = { civitai_version_id: versionId };
    const metadata = {
      versionId,
      fetchedAt: new Date(now - fixture.age).toISOString(),
      error: fixture.error,
      images: fixture.images,
    };
    await writeFile(join(metaPath, `${versionId}.json`), JSON.stringify(metadata));
  }
  await writeFile(ledgerPath, JSON.stringify(ledger));

  const previousMeta = process.env.LORA_PANEL_META;
  const previousCache = process.env.LORA_PANEL_CACHE;
  process.env.LORA_PANEL_META = ledgerPath;
  process.env.LORA_PANEL_CACHE = cachePath;
  let apply;
  try {
    ({ apply } = await import('../index.js'));
  } finally {
    if (previousMeta === undefined) delete process.env.LORA_PANEL_META;
    else process.env.LORA_PANEL_META = previousMeta;
    if (previousCache === undefined) delete process.env.LORA_PANEL_CACHE;
    else process.env.LORA_PANEL_CACHE = previousCache;
  }

  const routes = new Map();
  apply({
    effect: (register) => register(),
    webServer: { register: (route) => routes.set(route.path, route.handler) },
  });
  let payload;
  const response = {
    setHeader() {},
    end(body) {
      payload = JSON.parse(body);
    },
  };
  const path = '/lora-panel/covers';
  await routes.get(path)({ method: 'GET', url: path }, response, { principal: { kind: 'owner' } });
  assert.equal(response.statusCode, 200);
  assert.equal(payload.ok, true);

  for (const fixture of cases) {
    await t.test(fixture.file, () => {
      const entry = payload.items[fixture.file];
      assert.equal(entry.error, fixture.error);
      const expectedImages = fixture.images.map(({ width, height, nsfw }, i) => ({ i, width, height, nsfw }));
      assert.deepEqual(entry.images, expectedImages);
      assert.equal(payload.pending.includes(fixture.file), fixture.pending);
    });
  }
});
