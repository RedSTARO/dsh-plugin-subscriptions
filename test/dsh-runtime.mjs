// Opt-in: use a specific installed CLI in a fresh process, not a running DSH profile.
// Link the plugin, never evaluate it. Only the platform runs, against an empty catalog.
import assert from 'node:assert/strict';
import { readFileSync, realpathSync } from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SourceTextModule, SyntheticModule } from 'node:vm';

const cli = process.argv[2] || process.env.DSH_INSTALL_DIR;
assert.ok(cli, 'Usage: npm run test:dsh -- /path/to/@deepseek-ai/dsh');
const installAnchor = realpathSync(join(cli, 'package.json'));
const fromCli = createRequire(installAnchor);
const root = dirname(import.meta.dirname);
const manifest = JSON.parse(readFileSync(join(root, 'package.json')));
const { name, version } = JSON.parse(readFileSync(installAnchor));
assert.equal(name, '@deepseek-ai/dsh');
const boot = await import(pathToFileURL(fromCli.resolve('@deepseek-ai/dsh-app-boot')));
assert.equal(boot.getDshRuntimeVersion(), version);
assert.equal(boot.evaluatePluginCompatibility(manifest), undefined, `Unsupported DSH ${version}`);
for (const rejected of ['0.2.2-rc.4', '0.4.0-alpha.3', '0.4.0-rc.2', '0.4.0']) {
    assert.ok(boot.evaluatePluginCompatibility(manifest, {}, rejected)?.requirements['engines.dsh'], rejected);
}

// Simulate one external link without loading a profile, touching user data or
// installing anything. A raw Node lookup here can select stale development peers.
const resolution = await boot.createRuntimeResolution({ installAnchor, home: join(root, '.offline-home') });
const { Context } = await import(pathToFileURL(fromCli.resolve('@deepseek-ai/cordis')));
const ctx = new Context();
try {
    const packages = new boot.PluginPackages(ctx, {
        resolution: { ...resolution, linkedRoots: [{ name: manifest.name, realPath: root }] },
    });
    const entryURL = pathToFileURL(join(root, manifest.exports['.'].default));
    const lib = new URL('./', entryURL);
    const modules = new Map();
    function parse(url) {
        assert.ok(url.href.startsWith(lib.href));
        assert.equal(realpathSync(url), fileURLToPath(url));
        if (!modules.has(url.href)) {
            modules.set(url.href, new SourceTextModule(readFileSync(url, 'utf8'), { identifier: url.href }));
        }
        return modules.get(url.href);
    }
    const entry = parse(entryURL);
    await entry.link(async (specifier, parent) => {
        if (specifier.startsWith('.')) return parse(new URL(specifier, parent.identifier));
        let id = specifier;
        if (!isBuiltin(specifier)) {
            const target = packages.packageOf(specifier, parent.identifier);
            assert.ok(target, `Missing ${specifier}: link deployments need their own runtime dependencies`);
            if (specifier === 'undici') {
                assert.match(target.version, /^7\./, 'link deployments must provide undici 7');
            } else {
                assert.ok(Object.hasOwn(manifest.peerDependencies, specifier), specifier);
                const installed = resolution.entries.find(e => e.name === specifier && e.scope === 'installation');
                assert.equal(realpathSync(target.dir), realpathSync(installed.packageDir), specifier);
            }
            id = pathToFileURL(boot.resolvePluginResource(specifier, parent.identifier)).href;
        }
        const exports = await import(id);
        if (!modules.has(id)) {
            modules.set(id, new SyntheticModule(Object.keys(exports), () => assert.fail('unexpected evaluation'), { identifier: id }));
        }
        return modules.get(id);
    });
    assert.equal(entry.status, 'linked');
    // Reading descriptors would access uninitialized bindings before evaluation.
    const names = Object.getOwnPropertyNames(entry.namespace);
    for (const field of ['apply', 'Config', 'inject']) assert.ok(names.includes(field), field);

    const { LlmAdapter, LlmRuntime } = await import(pathToFileURL(boot.resolvePluginResource('@deepseek-ai/dsh-llm', entryURL.href)));
    const llm = new LlmRuntime(ctx);
    const release = llm.registerAdapter(['offline-fixture'], new LlmAdapter());
    assert.deepEqual(llm.listProviders().map(provider => provider.id), ['offline-fixture']);
    assert.deepEqual(await llm.listModels('offline-fixture'), []);
    assert.equal(typeof llm.resolveModelInfo, 'function');
    release();
    assert.deepEqual(llm.listProviders(), []);

    const client = readFileSync(join(root, manifest.exports['./client'].default), 'utf8');
    for (const dependency of manifest.dsh.client.inject) assert.ok(fromCli.resolve(`${dependency}/client`));
    const slots = new Set([...client.matchAll(/ctx\.slots\.inject\(["']([^"']+)["']/g)].map(m => m[1]));
    assert.ok(slots.size > 0, 'Expected client slot registrations');
    for (const owner of ['settings', 'sidebar', 'layout', 'tool', 'conversation']) {
        const dir = dirname(fromCli.resolve(`@deepseek-ai/dsh-client-ui-${owner}/package.json`));
        const file = owner === 'layout' ? 'index.d.ts' : 'contract/slots.d.ts';
        const types = readFileSync(join(dir, 'lib/types/client', file), 'utf8');
        for (const slot of slots) if (types.includes(`'${slot}':`)) slots.delete(slot);
    }
    assert.deepEqual([...slots], [], 'Missing public client slots');
    const primitives = dirname(fromCli.resolve('@deepseek-ai/dsh-client-ui-primitives/package.json'));
    const types = readFileSync(join(primitives, 'lib/types/client/index.d.ts'), 'utf8');
    for (const [, member] of client.matchAll(/__deepseek_ai_dsh_client_ui_primitives\.(\w+)/g)) {
        assert.ok(types.includes(`export { ${member} }`), member);
    }
    console.log(`DSH ${version}: admitted, ${modules.size} modules linked without plugin evaluation, offline registry and client contracts OK`);
} finally {
    await ctx.fiber.dispose();
}
