// Parse the shipped ESM graph without resolving or executing provider code.
// Dev dependencies and packages from a surrounding checkout cannot satisfy imports.
import { readFileSync, realpathSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { fileURLToPath } from 'node:url';
import { SourceTextModule } from 'node:vm';

const root = new URL('../', import.meta.url);
const lib = new URL('lib/', root);
const manifest = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
const externals = new Set([
    ...Object.keys(manifest.dependencies),
    ...Object.keys(manifest.peerDependencies),
]);
const visited = new Set();

function check(url) {
    if (visited.has(url.href)) return;
    if (!url.href.startsWith(lib.href) || !url.href.endsWith('.js') || url.search || url.hash
        || realpathSync(url) !== fileURLToPath(url)) {
        throw new Error(`Expected a regular module inside lib/: ${url.href}`);
    }
    visited.add(url.href);
    const source = readFileSync(url, 'utf8');
    if (/\b(?:import|require)\s*\(/.test(source)) {
        throw new Error(`Expected static ESM imports in ${url.href}`);
    }
    const parsed = new SourceTextModule(source, { identifier: url.href });
    // Node 22/early 24 expose the same static imports as dependencySpecifiers.
    const imports = parsed.moduleRequests?.map(request => request.specifier) ?? parsed.dependencySpecifiers;
    for (const specifier of imports) {
        if (specifier.startsWith('./') || specifier.startsWith('../')) {
            check(new URL(specifier, url));
        } else if (!isBuiltin(specifier) && !externals.has(specifier)) {
            throw new Error(`Undeclared host import in ${url.href}: ${specifier}`);
        }
    }
}

check(new URL(manifest.exports['.'].default, root));
