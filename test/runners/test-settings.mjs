import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFile, cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isolatedEnvironment } from '../../support/isolation.mjs';
import { projectRoot } from '../../support/paths.mjs';

// The plugin manager needs a real bundle and a writable profile, not a URL overlay.
// Resolve the copied build's dependencies from this harness. No install or user home.
const browser = process.argv.includes('--browser');
if (process.argv[2] !== '--runtime') {
  const run = await isolatedEnvironment('settings');
  console.log('Settings profile', run.root);
  const profile = join(run.home, 'profiles/web'), product = join(profile, 'node_modules/dsh-recollection');
  await mkdir(product, { recursive: true });
  for (const path of ['package.json', 'lib', 'locale', 'cordis.patch.yml']) {
    await cp(join(projectRoot, path), join(product, path), { recursive: true });
  }
  const { version } = JSON.parse(await readFile(join(product, 'package.json'), 'utf8'));
  await writeFile(join(profile, 'package.json'), JSON.stringify({
    name: 'dsh-profile-web', private: true, dependencies: { 'dsh-recollection': version },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-recollection'] } },
  }));
  await appendFile(join(product, 'cordis.patch.yml'), '\n- id: recall\n  config:\n    recall: { searchPageTokens: 1600 }\n');
  await writeFile(join(profile, 'cordis.patch.yml'), JSON.stringify([
    { id: 'recall', config: { recall: { hashAttempts: 5, contextAfter: 2 } } },
  ]));
  const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--runtime', run.root, ...process.argv.slice(2)],
    { cwd: run.cwd, env: run.env, stdio: 'inherit', windowsHide: true, timeout: 180000 });
  if (child.error) throw child.error;
  process.exitCode = child.status ?? 1;
} else {
  const root = process.argv[3];
  const { loadLayeredEnv } = await import('@deepseek-ai/dsh-app-boot');
  const { runProfile } = await import('@deepseek-ai/dsh/profile-boot');
  const { waitForRecall } = await import('../../support/wait-for-recall.mjs');
  const overlay = join(root, 'runtime.patch.json');
  await writeFile(overlay, JSON.stringify([
    { id: 'web-runtime', config: { openBrowser: false, printUrl: false, surfaceContext: true } },
    { id: 'session-title-llm', disabled: true }, { id: 'llm-retry', disabled: true },
    ...(browser ? [{ insert: [{ id: 'recall-test-probe', name: new URL('../fixtures/browser-probe/index.mjs', import.meta.url).href }] }] : []),
  ]));
  async function boot(test) {
    const runtime = await runProfile({ environment: loadLayeredEnv('settings'), profile: 'web', patchFiles: [overlay],
      args: ['--host', '127.0.0.1', '--port', '0', '--no-open'] });
    try {
      const ctx = runtime.ctx;
      const entry = [...ctx.loader.entries()].find(e => e.options.id === 'recall');
      await entry.fiber.await(); await waitForRecall(ctx);
      const form = () => ctx.settings.describe().find(d => d.ns === 'recall');
      assert.equal(form().base.recall.searchPageTokens, 1600);
      assert.equal(form().value.recall.hashAttempts, undefined);
      assert.equal(ctx.recallTools.config.hashAttempts, 5);
      const engine = ctx.recallTools.search;
      await test(ctx, form, root);
      assert.equal(ctx.recallTools.search, engine);
    } finally { await runtime.shutdown.shutdown(0); }
  }
  if (browser) {
    const { checkBrowser } = await import('../client/settings-browser.mjs');
    await boot(checkBrowser);
    await boot(async (ctx, form) => {
      assert.deepEqual(form().user, { recall: { previewTokens: 99, searchPageTokens: 1600 } });
      assert.equal(ctx.recallTools.config.previewTokens, 99);
      assert.equal(ctx.recallTools.config.searchPageTokens, 1600);
      assert.equal(ctx.recallPages.enabled, true);
      console.log('PASS: restored settings and hidden fields survive restart');
    });
  } else {
    const { checkSettings } = await import('../integration/settings-native.mjs');
    await boot(checkSettings);
  }
}
