import { readFileSync, writeFileSync } from 'node:fs';
import { Script } from 'node:vm';

// Keep the locally customized subscription loader factory; re-embed the API account controls.
const path = new URL('../lib/client.js', import.meta.url);
const source = new URL('../lib/client/api-key-settings.js', import.meta.url);
const start = '// #region local API Key settings\n';
const end = '// #endregion local API Key settings\n';
let bundle = readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
const snippet = readFileSync(source, 'utf8').trimEnd().replaceAll('\r\n', '\n');
function replaceOnce(before, after) {
    const index = bundle.indexOf(before);
    if (index < 0 || bundle.indexOf(before, index + before.length) >= 0) throw new Error(`Unexpected subscription client layout: ${before}`);
    bundle = bundle.slice(0, index) + after + bundle.slice(index + before.length);
}
const registration = '\tconst SubscriptionSettings = registerApiKeyClient(ctx, connection.rpc, SubscriptionsSection);';
if (!bundle.includes(registration)) {
    replaceOnce('\tconst connection = ctx.get("connection");', `\tconst connection = ctx.get("connection");\n${registration}`);
    replaceOnce('\t}, SubscriptionsSection));', '\t}, SubscriptionSettings));');
}
const section = `${start}${snippet}\n${end}`;
if (bundle.includes(start)) {
    const endAt = bundle.indexOf(end);
    if (endAt < bundle.indexOf(start)) throw new Error('Missing API Key settings end marker');
    replaceOnce(bundle.slice(bundle.indexOf(start), endAt + end.length), section);
} else replaceOnce('exports.apply = apply;', `${section}exports.apply = apply;`);
// The upstream map does not describe the appended code.
bundle = bundle.replace(/\n\/\/# sourceMappingURL=client\.js\.map\s*$/, '\n');
new Script(bundle, { filename: 'lib/client.js' });
writeFileSync(path, bundle);
