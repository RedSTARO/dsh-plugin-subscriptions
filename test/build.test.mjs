import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';

const root = dirname(import.meta.dirname);
const client = 'lib/client.js';
const snippet = 'lib/client/api-key-settings.js';
const hostCheck = ['--experimental-vm-modules', 'scripts/check-host.mjs'];
const clientBuild = ['scripts/build-client.mjs'];

// Only copy build inputs. In particular no src, compiler, Git, sibling package,
// project configuration or installed dependency should be required here.
function fixture(t) {
    const dir = mkdtempSync(join(root, '.build-'));
    t.after(() => {
        assert.equal(realpathSync(dir), dir);
        assert.equal(dirname(dir), root);
        assert.ok(dir.startsWith(join(root, '.build-')));
        rmSync(dir, { recursive: true });
    });
    const file = name => join(dir, name);
    for (const name of ['lib', 'locale', 'icon.svg', 'cordis.patch.yml', 'package.json',
        'README.md', 'LICENSE', 'scripts/check-host.mjs', 'scripts/build-client.mjs']) {
        cpSync(join(root, name), file(name), { recursive: true });
    }
    const env = {
        PATH: process.env.PATH.split(delimiter).filter(path => !path.includes('node_modules')).join(delimiter),
        HOME: dir, TMPDIR: dir, npm_config_cache: file('.cache'), npm_config_offline: 'true',
        npm_config_userconfig: file('.userconfig'), npm_config_globalconfig: file('.globalconfig'),
    };
    function run(cmd, args, error) {
        const result = spawnSync(cmd, args, { cwd: dir, encoding: 'utf8', env });
        assert.ifError(result.error);
        if (error) {
            assert.notEqual(result.status, 0);
            assert.match(result.stderr, error);
        } else assert.equal(result.status, 0, result.stderr);
        return result.stdout;
    }
    const check = (args, error) => run(process.execPath, ['--permission', '--allow-fs-read=.', ...args], error);
    return { file, run, check };
}

test('the package and npm lock retain host peers without a DSH version gate', () => {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json')));
    const lock = JSON.parse(readFileSync(join(root, 'package-lock.json')));
    assert.equal(pkg.engines?.dsh, undefined);
    assert.deepEqual(lock.packages[''].engines, pkg.engines);
    assert.deepEqual(lock.packages[''].peerDependencies, pkg.peerDependencies);
    assert.equal(lock.version, pkg.version);
    assert.equal(lock.packages[''].version, pkg.version);
    const dsh = Object.entries(pkg.peerDependencies).filter(([name]) => /^@deepseek-ai\/dsh(?:-|$)/.test(name));
    assert.deepEqual(Object.fromEntries(dsh), {
        '@deepseek-ai/dsh-attachment': '*',
        '@deepseek-ai/dsh-home-paths': '*',
        '@deepseek-ai/dsh-llm': '*',
        '@deepseek-ai/dsh-tools': '*',
        '@deepseek-ai/dsh-web': '*',
    });
});

test('the only plugin row and loader are this package; no local dependencies', () => {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json')));
    assert.equal(pkg.main, 'lib/index.js');
    assert.equal(pkg.exports['.'].default, `./${pkg.main}`);
    assert.equal(pkg.exports['./client'].default, `./${client}`);
    assert.ok(readFileSync(join(root, client), 'utf8').startsWith(`window.__ModuleLoader__.load({ id: "${pkg.name}",`));
    const patch = readFileSync(join(root, pkg.dsh.bundle.patch), 'utf8');
    assert.deepEqual([...patch.matchAll(/^\s*name:\s*(\S+)/gm)].map(m => m[1]), [pkg.name]);
    for (const name of pkg.dsh.client.inject) assert.match(name, /^@deepseek-ai\/dsh-client-/);
    for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies', 'devDependencies']) {
        for (const [name, version] of Object.entries(pkg[field] ?? {})) {
            assert.ok(name === 'undici' || name.startsWith('@deepseek-ai/'), name);
            assert.doesNotMatch(version, /:|[/\\]/);
        }
    }
});

test('read-only checks, isolated offline build and repeated real pack are reproducible', t => {
    const { file, run, check } = fixture(t);
    check(hostCheck);
    check(clientBuild);
    utimesSync(file(client), 1, 1);
    run('npm', ['run', 'build']);
    const pack = () => JSON.parse(run('npm', ['pack', '--offline', '--silent', '--json']))[0];
    const first = pack();
    assert.equal(pack().integrity, first.integrity);
    assert.ok(statSync(file(first.filename)).size > 0);
    assert.equal(statSync(file(client)).mtimeMs, 1000, 'unchanged snapshot must not be rewritten');
    const files = new Set(first.files.map(entry => entry.path));
    for (const path of ['package.json', 'cordis.patch.yml', 'icon.svg', 'locale/en.json', 'locale/zh.json']) {
        assert.ok(files.has(path), path);
    }
    for (const path of readdirSync(file('lib'), { recursive: true })) {
        if (/\.(?:js|d\.ts)$/.test(path)) assert.ok(files.has(`lib/${path.replaceAll('\\', '/')}`), path);
    }
    for (const path of files) assert.doesNotMatch(path, /\.map$|^(?:scripts|test|src|node_modules)\//);
    t.diagnostic(`Offline tarball: ${files.size} files, ${first.size} bytes`);
});

test('a changed snippet updates only the marked region and converges', t => {
    const { file, run, check } = fixture(t);
    const original = readFileSync(file(client), 'utf8');
    const marker = '// #endregion local API Key settings';
    const newline = original.includes('\r\n') ? '\r\n' : '\n';
    appendFileSync(file(snippet), '\r\n// offline fixture\r\n');
    run(process.execPath, clientBuild);
    const expected = original.replace(marker, `${newline}// offline fixture${newline}${marker}`);
    assert.ok(readFileSync(file(client), 'utf8') === expected);
    check(clientBuild);
});

test('invalid markers, syntax or external dependencies fail before writing', t => {
    const { file, check } = fixture(t);
    const before = readFileSync(file(client));
    for (const [code, reason] of [
        ['import "./missing.js";', /ENOENT/],
        ['import "../outside.js";', /inside lib/],
        ['import "unrelated-plugin";', /Undeclared host import/],
        ['import("unrelated-plugin");', /static ESM/],
    ]) {
        writeFileSync(file('lib/index.js'), code);
        check(hostCheck, reason);
    }
    for (const [extra, reason] of [
        ['require("unrelated-plugin");', /Unsupported client require/],
        ['require("@deepseek-ai/dsh-client-ui-primitives");', /Unsupported client require/],
        ['function (', /SyntaxError/],
        ['// #region local API Key settings', /Invalid client region/],
    ]) {
        cpSync(join(root, snippet), file(snippet));
        appendFileSync(file(snippet), `\n${extra}\n`);
        check(clientBuild, reason);
        assert.ok(readFileSync(file(client)).equals(before));
    }
    cpSync(join(root, snippet), file(snippet));
    appendFileSync(file(client), '\n// #endregion local API Key settings\n');
    check(clientBuild, /Invalid client region/);
    writeFileSync(file(client), '// no local region');
    check(clientBuild, /Invalid client region/);
});
