import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Script } from 'node:vm';

// The enclosing loader is a tracked input, not reproducible from src/.
// Only the region body is generated. Never guess an insertion point on an
// unknown upstream snapshot or silently change its registration code.
const target = new URL('../lib/client.js', import.meta.url);
const source = new URL('../lib/client/api-key-settings.js', import.meta.url);
const marker = /^\/\/ #(end)?region local API Key settings(\r?\n|$)/gm;
const browserModules = new Set(['react', 'react/jsx-runtime', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives']);

function readLocal(url) {
    if (realpathSync(url) !== fileURLToPath(url)) throw new Error(`Unexpected symlink: ${url.href}`);
    return readFileSync(url, 'utf8');
}

function render(snapshot, snippet) {
    const [start, end, extra] = snapshot.matchAll(marker);
    if (!start || !end || extra || start[1] || !end[1] || !snippet.trim() || snippet.match(marker)) {
        throw new Error('Invalid client region: expected one ordered marker pair and a non-empty snippet');
    }
    const prefix = snapshot.slice(0, start.index + start[0].length);
    const suffix = snapshot.slice(end.index);
    const newline = start[2];
    const bundle = prefix + snippet.trimEnd().replaceAll(/\r?\n/g, newline) + newline + suffix;
    if (prefix.split('const SubscriptionSettings = registerApiKeyClient(').length !== 2
        || prefix.split('}, SubscriptionSettings));').length !== 2
        || !snippet.includes('function registerApiKeyClient(')) {
        throw new Error('Unexpected client registration; review the tracked snapshot');
    }
    // This snapshot uses only literal require() calls to DSH's browser module table.
    if (/\bimport\s*\(/.test(bundle)) throw new Error('Unsupported client import()');
    for (const [, argument] of bundle.matchAll(/\brequire\s*\(([^)]*)\)/g)) {
        const name = /^\s*(['"])([^'"]+)\1\s*$/.exec(argument)?.[2];
        if (!browserModules.has(name)) throw new Error('Unsupported client require()');
    }
    new Script(bundle, { filename: 'lib/client.js' });
    return bundle;
}

const snapshot = readLocal(target);
const output = render(snapshot, readLocal(source));
if (snapshot !== output) writeFileSync(target, output);
