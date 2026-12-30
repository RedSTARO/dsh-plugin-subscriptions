// Embedded in the client ModuleLoader factory (React comes from its require).
// The existing SubscriptionsSection renders the account actions and active provider content.
function apiKeyValidModelId(id) {
    return typeof id === 'string' && /^[\x21-\x7e]{1,200}$/.test(id) && !/^(?:~account:|~pool:|~speed:)/.test(id);
}

// A new discovery result replaces the older catalog, not the hand-entered or checked IDs.
function apiKeyCatalogChoices(catalog, savedAccount, manualIds, checkedIds) {
    const choices = new Map();
    const oldIds = new Set([...(savedAccount?.models ?? []), ...(savedAccount?.catalog ?? []).map(({ id }) => id)]);
    for (const model of catalog ?? []) {
        if (apiKeyValidModelId(model?.id) && !choices.has(model.id)) choices.set(model.id, model);
    }
    for (const id of [...(savedAccount?.modelCandidates ?? []).filter((id) => !oldIds.has(id)), ...manualIds, ...checkedIds]) {
        if (apiKeyValidModelId(id) && !choices.has(id)) choices.set(id, { id });
    }
    return [...choices.values()];
}

function registerApiKeyClient(ctx, rpc, SubscriptionPage) {
    const { createElement: h, Fragment, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } = require('react');
    const ns = 'settings.subscriptions.apiKeys';
    const en = {
        addAccount: 'Add account', add: 'Add API key', choose: 'Choose how to add an account',
        oauth: 'Browser authorization', importClaude: 'Import Claude Code', keyBadge: 'API key',
        chooserHelp: 'Use a subscription login or an API key. API usage is billed separately.',
        oauthHint: 'Browser authorization uses the account currently signed in. Switch accounts in the browser before adding another one.',
        deepseekEmpty: 'No DeepSeek API key yet. Select Add account to connect one.',
        listError: 'Could not load API keys.', retry: 'Retry',
        defaultAccount: 'Default API key', edit: 'Edit', remove: 'Delete',
        makeDefault: 'Set default API key', defaultHelp: 'The default applies to unpinned API routes only, not subscription logins.',
        check: 'Check balance', checking: 'Checking balance…',
        editTitle: 'Edit API key', label: 'Account name', labelExample: 'e.g. Personal or Work',
        key: 'API key', keyNew: 'You won’t be able to view this key here after saving.',
        keyEdit: 'Leave blank to keep the saved key. Enter a new key only to replace it.',
        baseURL: 'Base URL', baseHelp: 'Leave blank for the official endpoint. For a trusted gateway, enter its full base URL (including the version prefix, if any).',
        invalidURL: 'Use HTTPS (HTTP is allowed only on loopback) without credentials, a query, or a fragment.',
        labelRequired: 'Enter an account name.', keyRequired: 'Enter an API key.',
        keyRequiredOrigin: 'Re-enter the API key when changing the Base URL’s protocol, host, or port.',
        wire: 'OpenAI API format', models: 'Models', catalog: 'Model catalog',
        discover: 'Fetch models', discovering: 'Fetching models…', discoverError: 'Could not fetch the model list. Check the key and Base URL, or add model IDs manually.',
        discoverKey: 'Enter an API key to fetch models for this endpoint.', discoverHelp: 'Reads the list without sending a chat request. Use the whitelist to show only the models you want, then save. Some listed models may not support chat.',
        catalogCount: '{count} fetched models', noCatalog: 'No models have been fetched for this endpoint.', catalogEmpty: 'The endpoint returned no models.',
        catalogTruncated: 'The loaded catalog is partial. You can enter missing IDs manually.',
        catalogAuth: 'The endpoint rejected the API key. Check the key and its permissions.',
        manualModels: 'Manual model IDs', modelsHelp: 'One model ID per line, up to 100. Without a whitelist, manual IDs take priority over the fetched catalog. If neither is available, the built-in list is used.',
        manualLimit: 'Enter no more than 100 manual model IDs.', manualInvalid: 'Use model IDs of up to 200 printable ASCII characters, with no spaces. IDs beginning with ~account:, ~pool: or ~speed: are reserved.',
        whitelist: 'Show only checked models (whitelist)', whitelistHelp: 'Applies to this account in the model picker and includes its enabled speed variants. Existing conversations remain callable.',
        whitelistCount: '{count} selected', whitelistEmpty: 'Nothing is selected. This account’s models will be hidden from the picker.',
        whitelistLimit: 'Select up to 500 model IDs.', selectResults: 'Select all matches', clearSelection: 'Clear selection',
        modelSearch: 'Search by model name or ID', modelChoices: 'Model IDs to show', noMatches: 'No models match this search.', noChoices: 'Fetch a catalog or enter model IDs manually to add choices.',
        modelRange: '{first}–{last} of {count}', previousModels: 'Previous', nextModels: 'Next',
        catalogSummary: '{count} fetched', manualSummary: '{count} manual', whitelistSummary: '{count} whitelisted',
        builtIn: 'Built-in models', official: 'Official endpoint', gateway: 'Custom gateway',
        tiers: 'OpenAI speed variants', standard: 'Standard', fast: 'Fast', ultrafast: 'Ultrafast',
        standardHelp: 'Standard uses the regular model. Fast and Ultrafast are separate variants in the model picker when enabled.',
        tierCost: 'Faster tiers require a supported model and account, and may cost more. Check the provider’s pricing before using them.',
        responsesOnly: 'On the official OpenAI endpoint, Ultrafast only works with Responses. Switch back to Responses to use your saved setting.',
        configuredTiers: 'Configured speed tiers',
        gatewayTiers: 'Use a preset or enter the exact tier string your gateway accepts. Leave a custom tier blank to disable that variant.',
        off: 'Off', custom: 'Custom tier', customFast: 'Custom Fast tier string', customUltra: 'Custom Ultrafast tier string',
        save: 'Save', saving: 'Saving…', cancel: 'Cancel', deleting: 'Deleting…',
        confirmDelete: 'Delete this saved key? You’ll need to enter it again to reconnect.',
        saved: 'API key saved.', removed: 'API key deleted.', defaultSet: 'Default API key updated.',
        saveError: 'Could not save the API key. If you entered a key, enter it again to retry.',
        removeError: 'Could not delete the API key.', defaultError: 'Could not set the default API key.',
        balanceError: 'Could not check the balance. Check the key and endpoint, then try again.',
        unsupported: 'This account does not provide a balance through this integration.', openConsole: 'Open billing console (new tab)',
        gatewayBalance: 'Gateway balance is not available here. Check it with your gateway provider.',
        unavailable: 'The provider reports that the balance is not available for use.', noAmounts: 'The provider did not return any balance amounts.',
        balance: 'Balance', total: 'Total', granted: 'Granted', toppedUp: 'Topped up', checkedAt: 'Checked',
        badRequest: 'Check your inputs and try again.', missing: 'This account no longer exists. Reload the list and try again.',
    };
    const zh = {
        addAccount: '添加账号', add: '添加 API 密钥', choose: '选择添加账号的方式',
        oauth: '浏览器授权', importClaude: '导入 Claude Code', keyBadge: 'API 密钥',
        chooserHelp: '可登录订阅账号或使用 API 密钥。API 用量单独计费。',
        oauthHint: '浏览器授权以当前登录的账号为准。添加其他账号前，请先在浏览器中切换账号。',
        deepseekEmpty: '还没有 DeepSeek API 密钥。点击「添加账号」即可连接。',
        listError: '无法加载 API 密钥。', retry: '重试',
        defaultAccount: '默认 API 密钥', edit: '编辑', remove: '删除',
        makeDefault: '设为默认 API 密钥', defaultHelp: '仅用于未指定账户的 API 路由，不影响订阅登录。',
        check: '查询余额', checking: '正在查询余额…',
        editTitle: '编辑 API 密钥', label: '账户名称', labelExample: '例如：个人或工作',
        key: 'API 密钥', keyNew: '保存后无法在这里查看密钥。',
        keyEdit: '留空将保留已保存的密钥。只有需要替换时，才输入新密钥。',
        baseURL: '基础 URL', baseHelp: '留空使用官方端点。如需使用网关，请填写可信网关的完整基础 URL（含版本前缀，如有）。',
        invalidURL: '请使用 HTTPS（仅回环地址允许 HTTP），不要包含凭据、查询参数或片段。',
        labelRequired: '请输入账户名称。', keyRequired: '请输入 API 密钥。',
        keyRequiredOrigin: '更改基础 URL 的协议、主机或端口时，请重新输入 API 密钥。',
        wire: 'OpenAI API 格式', models: '模型', catalog: '模型目录',
        discover: '获取模型列表', discovering: '正在获取模型…', discoverError: '无法获取模型列表。请检查密钥和基础 URL，也可手动录入模型 ID。',
        discoverKey: '请先输入用于此端点的 API 密钥。', discoverHelp: '只读取清单，不发送对话。可先在白名单勾选想展示的模型再保存；清单中的模型不一定都支持对话。',
        catalogCount: '已获取 {count} 个模型', noCatalog: '尚未获取此端点的模型目录。', catalogEmpty: '此端点未返回任何模型。',
        catalogTruncated: '只载入了部分目录，未列出的模型可手动填写 ID。',
        catalogAuth: '端点拒绝了 API 密钥，请检查密钥和权限。',
        manualModels: '手动填写模型 ID', modelsHelp: '每行一个 ID，最多 100 个。未开启白名单时，优先使用手填 ID，其次使用已获取的目录，两者皆无时使用内置列表。',
        manualLimit: '手动模型 ID 不得超过 100 个。', manualInvalid: '模型 ID 最多 200 个可打印 ASCII 字符，不能有空格或以 ~account:、~pool:、~speed: 开头。',
        whitelist: '仅展示勾选的模型（白名单）', whitelistHelp: '只影响此账户在模型选择器中的展示，包含模型已启用的速度档位；已有会话仍可调用。',
        whitelistCount: '已选 {count} 个', whitelistEmpty: '尚未选择模型。保存后，此账户的模型将从选择器隐藏。',
        whitelistLimit: '最多可选择 500 个模型 ID。', selectResults: '全选匹配结果', clearSelection: '清空选择',
        modelSearch: '按模型名称或 ID 搜索', modelChoices: '要展示的模型 ID', noMatches: '没有匹配的模型。', noChoices: '获取模型目录或手动输入模型 ID 后即可勾选。',
        modelRange: '第 {first}–{last} 项，共 {count} 项', previousModels: '上一页', nextModels: '下一页',
        catalogSummary: '已获取 {count} 个', manualSummary: '手填 {count} 个', whitelistSummary: '白名单 {count} 个',
        builtIn: '内置模型', official: '官方端点', gateway: '自定义网关',
        tiers: 'OpenAI 加速档位', standard: '标准（Standard）', fast: '快速（Fast）', ultrafast: '极速（Ultrafast）',
        standardHelp: '标准档使用常规模型。启用的快速和极速档会在模型选择器中显示为独立变体。',
        tierCost: '加速档要求模型和账户支持，费用可能更高。使用前请核对服务商的价格。',
        responsesOnly: 'OpenAI 官方端点仅在 Responses 格式下支持 Ultrafast。切回 Responses 即可使用已保存的设置。',
        configuredTiers: '已配置的速度档位',
        gatewayTiers: '可选预设，也可填入网关支持的档位字符串。自定义档位留空则停用该变体。',
        off: '关闭', custom: '自定义档位', customFast: '自定义 Fast 档位字符串', customUltra: '自定义 Ultrafast 档位字符串',
        save: '保存', saving: '正在保存…', cancel: '取消', deleting: '正在删除…',
        confirmDelete: '删除已保存的密钥？如果要重新连接，需要再次输入密钥。',
        saved: '已保存 API 密钥。', removed: '已删除 API 密钥。', defaultSet: '已更新默认 API 密钥。',
        saveError: '无法保存 API 密钥。如果刚才输入了密钥，请重新输入后再试。',
        removeError: '无法删除 API 密钥。', defaultError: '无法设置默认 API 密钥。',
        balanceError: '无法查询余额。请检查密钥和端点后重试。',
        unsupported: '此接入方式不提供该账户的余额。', openConsole: '打开账单控制台（新标签页）',
        gatewayBalance: '此处无法读取网关余额，请到网关服务商处查询。',
        unavailable: '服务商报告当前余额不可用。', noAmounts: '服务商未返回余额金额。',
        balance: '余额', total: '总余额', granted: '赠送余额', toppedUp: '充值余额', checkedAt: '查询时间',
        badRequest: '请检查填写的内容后重试。', missing: '账户已不存在。请重新加载列表后再试。',
    };
    const providers = {
        openai: { name: 'OpenAI', url: 'https://api.openai.com/v1', billing: 'https://platform.openai.com/settings/organization/billing/overview' },
        claude: { name: 'Claude', url: 'https://api.anthropic.com/v1', billing: 'https://platform.claude.com/settings/billing' },
        deepseek: { name: 'DeepSeek', url: 'https://api.deepseek.com/v1', billing: 'https://platform.deepseek.com/usage' },
    };
    const tierKeys = ['fast', 'ultrafast'];
    const css = `
.dsh-api-keys {
  --ak-ink: var(--dsw-alias-label-primary);
  --ak-muted: var(--dsw-alias-label-secondary);
  --ak-fill: var(--dsw-alias-bg-layer-3);
  --ak-border: var(--dsw-alias-border-l2);
  --ak-error: var(--dsw-alias-state-error-primary);
  min-width: 0;
}
.dsh-api-keys.ak-header { display: flex; align-items: center; }
.dsh-api-keys.ak-inline { display: grid; gap: 8px; color: var(--ak-ink); font-size: 13px; line-height: 1.5; overflow-wrap: anywhere; }
.dsh-api-keys.ak-inline :where(h3,h4,p,ul) { margin: 0; }
.dsh-api-keys .ak-stack { display: grid; gap: 6px; min-width: 0; }
.dsh-api-keys .ak-row { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 8px; min-width: 0; }
.dsh-api-keys .ak-spread { justify-content: space-between; }
.dsh-api-keys .ak-list { display: grid; gap: 8px; list-style: none; padding: 0; }
.dsh-api-keys .ak-card { min-width: 0; border-top: .5px solid var(--ak-border); padding-top: 12px; }
.dsh-api-keys .ak-editor, .dsh-api-keys .ak-chooser { gap: 12px; }
.dsh-api-keys .ak-title { font-size: 14px; font-weight: 500; }
.dsh-api-keys .ak-name { font-size: 13px; font-weight: 500; user-select: text; }
.dsh-api-keys .ak-note { color: var(--ak-muted); font-size: 12px; }
.dsh-api-keys .ak-chip { color: var(--ak-muted); background: var(--dsw-alias-bg-module-platform); border-radius: 999px; corner-shape: round; padding: 1px 7px; font-size: 11px; line-height: 16px; }
.dsh-api-keys .ak-grid { display: grid; grid-template-columns: repeat(auto-fit,minmax(min(100%, 205px),1fr)); gap: 8px 12px; min-width: 0; }
.dsh-api-keys .ak-rule { border-top: .5px solid var(--ak-border); padding-top: 8px; }
.dsh-api-keys .ak-field { display: grid; gap: 6px; align-content: start; min-width: 0; }
.dsh-api-keys .ak-field label { font-weight: 500; }
.dsh-api-keys .ak-code { font-family: var(--ds-font-family-code, monospace); font-size: 12px; }
.dsh-api-keys .ak-error { color: var(--ak-error); }
.dsh-api-keys .ak-finances { list-style: none; padding: 0; font-variant-numeric: tabular-nums; }
.dsh-api-keys .ak-legend { padding: 0 8px 0 0; font-weight: 500; }
.dsh-api-keys .ak-fieldset { margin: 0; padding: 8px 0 0; border: 0; border-top: .5px solid var(--ak-border); min-inline-size: 0; }
/* Buttons, selects and text inputs inherit the same compact controls as OAuth. */
.dsh-api-keys .ak-input { width: 100%; min-width: 0; }
.dsh-api-keys textarea.ak-input {
  box-sizing: border-box; border: .5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-md, 12px);
  padding: 6px 12px; font: inherit; color: var(--ak-ink); background: var(--ak-fill); resize: vertical;
}
.dsh-api-keys textarea.ak-input:focus-visible { outline: none; border-color: var(--dsw-alias-state-business-primary); }
.dsh-api-keys textarea.ak-input[aria-invalid="true"] { border-color: var(--ak-error); }
.dsh-api-keys .ak-model-list { border: .5px solid var(--ak-border); border-radius: var(--dsw-radius-md, 12px); list-style: none; padding: 4px; background: var(--ak-fill); min-width: 0; }
.dsh-api-keys .ak-model-list > li + li { border-top: .5px solid var(--ak-border); }
.dsh-api-keys .ak-model-option { display: flex; gap: 10px; align-items: center; min-height: 36px; padding: 4px 10px; cursor: pointer; }
.dsh-api-keys label.ak-model-option { font-weight: 400; }
@media (hover: hover) {
  .dsh-api-keys .ak-model-option:hover { background: var(--dsw-alias-interactive-bg-hover); }
  .dsh-api-keys .ak-button[data-danger]:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover-danger); }
}
.dsh-api-keys .ak-model-option :is(code, span) { min-width: 0; overflow-wrap: anywhere; }
.dsh-api-keys .ak-choice { display: inline-flex; align-items: center; gap: 8px; min-height: 36px; cursor: pointer; }
.dsh-api-keys label:is(.ak-choice,.ak-model-option):has(> input[type="checkbox"]) { align-items: center; font-size: 13px; }
.dsh-api-keys.ak-header button[aria-expanded="true"] { background: var(--dsw-alias-interactive-bg-active); }
.dsh-api-keys .ak-editor-actions { border-top: .5px solid var(--ak-border); padding-top: 12px; justify-content: flex-end; }
.dsh-api-keys .ak-button[data-danger] { color: var(--ak-error); }
.dsh-api-keys .ak-link { color: var(--dsw-alias-link); text-decoration: underline; }
.dsh-api-keys .ak-link:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 2px; }
@media (pointer: coarse) { .dsh-api-keys textarea.ak-input { font-size: 16px; } }
`;
    const isOfficial = (provider, value) => {
        if (!value?.trim()) return true;
        const parsed = cleanUrl(value.trim());
        if (!parsed) return false;
        return parsed.replace(/\/+$/, '') === providers[provider].url || parsed === new URL(providers[provider].url).origin + '/';
    };
    const parseModels = (value) => [...new Set(value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean))];
    const button = (text, props) => h('button', { className: 'ak-button', type: 'button', ...props }, text);
    const note = (text, props) => h('p', { className: 'ak-note', ...props }, text);
    const chip = (text, key) => h('span', { className: 'ak-chip', key }, text);
    const option = (value, text) => h('option', { key: value, value }, text);
    const errorText = (t, error) => error?.map((key) => t(key)).join(' ');

    function cleanUrl(input) {
        try {
            const authority = /^https?:\/\/([^/]+)/i.exec(input)?.[1];
            if (!authority || authority.includes('@') || /[\s\\?#]/u.test(input)) return;
            const url = new URL(input);
            const local = /^(localhost|\[::1\]|127(?:\.\d{1,3}){3})$/.test(url.hostname);
            if ((url.protocol === 'https:' || (local && url.protocol === 'http:')) && !url.username && !url.password) {
                decodeURIComponent(url.pathname);
                return url.href;
            }
        } catch { /* invalid URL */ }
    }

    function safeConsoleUrl(value) {
        try {
            const url = new URL(value);
            if (url.protocol === 'https:' && !url.username && !url.password) return url.href;
        } catch { /* unexpected console URL */ }
    }

    async function call(action, payload, fallback, signal) {
        let result;
        try { result = await rpc.call('/api', 'subscriptions-api-keys.' + action, payload, signal); }
        catch { return { error: [fallback] }; }
        const value = result?.value;
        if (result?.ok === true && value && (action === 'balance' ||
            (action === 'discover' ? Array.isArray(value.models) : Array.isArray(value.accounts)))) {
            return { value };
        }
        // Never echo an upstream error message/details: a gateway may echo a request credential.
        const code = result?.error?.code;
        return { error: code === 'bad-request' ? [fallback, 'badRequest']
            : code === 'key-required' ? [action === 'discover' ? 'discoverKey' : 'keyRequiredOrigin']
            : code === 'catalog-auth' ? ['catalogAuth']
            : code === 'not-found' ? [fallback, 'missing'] : [fallback] };
    }

    function publicAccounts(accounts) {
        return accounts.filter((account) => account && typeof account.id === 'string' && Object.hasOwn(providers, account.provider))
            .map(({ id, provider, label, baseURL, wire, models, speedTiers, isDefault, catalog, visibleModels, modelCandidates }) => ({
                id, provider, label, baseURL, wire, models, speedTiers, isDefault,
                catalog: Array.isArray(catalog) ? catalog : undefined,
                modelCandidates: Array.isArray(modelCandidates) ? modelCandidates : undefined,
                visibleModels: Array.isArray(visibleModels) ? visibleModels : undefined,
            }));
    }

    function ModelWhitelist({ choices, checkedIds, onChange, t, disabled }) {
        const searchId = useId();
        const [search, setSearch] = useState('');
        const [page, setPage] = useState(0);
        const [limited, setLimited] = useState(false);
        const filter = search.trim().toLowerCase();
        const matches = choices.filter(({ id, name }) => id.toLowerCase().includes(filter) ||
            (typeof name === 'string' && name.toLowerCase().includes(filter)));
        const pageSize = 8;
        const lastPage = Math.max(0, Math.ceil(matches.length / pageSize) - 1);
        const index = Math.min(page, lastPage);
        const first = index * pageSize;
        const current = matches.slice(first, first + pageSize);
        const selected = new Set(checkedIds);

        function changeSearch(value) {
            setSearch(value);
            setPage(0);
            setLimited(false);
        }

        function update(ids) {
            const unique = [...new Set(ids)];
            setLimited(unique.length > 500);
            if (unique.length <= 500) onChange(unique);
        }

        return h('div', { className: 'ak-stack' },
            h('div', { className: 'ak-field' },
                h('label', { htmlFor: searchId }, t('modelSearch')),
                h('input', {
                    id: searchId, className: 'ak-input', type: 'search', value: search, disabled, autoComplete: 'off',
                    ...subscriptionKeys(!!search, () => changeSearch('')),
                    onKeyDownCapture(event) {
                        if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) event.preventDefault();
                    },
                    onChange: (event) => changeSearch(event.currentTarget.value),
                })),
            h('div', { className: 'ak-row' },
                button(t('selectResults'), { disabled: disabled || matches.every(({ id }) => selected.has(id)), onClick: () => update([...checkedIds, ...matches.map(({ id }) => id)]) }),
                button(t('clearSelection'), { disabled: disabled || checkedIds.length === 0, onClick: () => update([]) }),
                note(t('whitelistCount', { count: checkedIds.length }), { role: 'status' })),
            limited && h('p', { className: 'ak-error', role: 'alert' }, t('whitelistLimit')),
            checkedIds.length === 0 && note(t('whitelistEmpty')),
            matches.length === 0 ? note(t(filter ? 'noMatches' : 'noChoices')) :
                h('ul', { className: 'ak-model-list', 'aria-label': t('modelChoices') }, current.map(({ id, name }) =>
                    h('li', { key: id }, h('label', { className: 'ak-model-option' },
                        h('input', {
                            type: 'checkbox', checked: selected.has(id), disabled,
                            onChange: (event) => update(event.currentTarget.checked ? [...checkedIds, id] : checkedIds.filter((model) => model !== id)),
                        }),
                        h('span', null, typeof name === 'string' && name !== id && `${name} · `, h('code', { className: 'ak-code' }, id)))))),
            lastPage > 0 && h('div', { className: 'ak-row' },
                button(t('previousModels'), { disabled, 'aria-disabled': index === 0, onClick: () => { if (index > 0) setPage(index - 1); } }),
                note(t('modelRange', { first: first + 1, last: first + current.length, count: matches.length }), { 'aria-live': 'polite' }),
                button(t('nextModels'), { disabled, 'aria-disabled': index === lastPage, onClick: () => { if (index < lastPage) setPage(index + 1); } })));
    }

    function Editor({ provider, account, t, onSave, onCancel, busy, saveDisabled, failure }) {
        const id = useId();
        const [label, setLabel] = useState(account?.label ?? '');
        const [apiKey, setKey] = useState('');
        const [baseURL, setBaseURL] = useState(account && !isOfficial(account.provider, account.baseURL) ? account.baseURL : '');
        const [wire, setWire] = useState(account?.wire === 'chat-completions' ? account.wire : 'responses');
        const [models, setModels] = useState(account?.models?.join('\n') ?? '');
        const [discovery, setDiscovery] = useState(null);
        const [discoveryError, setDiscoveryError] = useState(null);
        const [discovering, setDiscovering] = useState(false);
        const [whitelist, setWhitelist] = useState(Array.isArray(account?.visibleModels));
        const [checkedIds, setCheckedIds] = useState(account?.visibleModels ?? []);
        const probe = useRef(null);
        const [manualError, setManualError] = useState(null);
        const [tiers, setTiers] = useState(() => Object.fromEntries(tierKeys.map((tier) => {
            const previous = account?.speedTiers?.[tier] ?? '';
            const isPreset = previous === tier || (tier === 'fast' && previous === 'priority');
            return [tier, { mode: previous === '' ? 'off' : isPreset ? previous : 'custom', text: isPreset ? '' : previous }];
        })));
        const labelInput = useRef(null);
        const keyInput = useRef(null);
        const baseInput = useRef(null);
        const manualInput = useRef(null);
        const fault = useRef(null);
        const customGateway = !isOfficial(provider, baseURL);
        const ultraUnavailable = !customGateway && wire === 'chat-completions';
        const candidateURL = cleanUrl(baseURL.trim() || providers[provider].url);
        const targetURL = candidateURL && (customGateway ? candidateURL.replace(/\/+$/, '') : providers[provider].url);
        const originChanged = Boolean(account && candidateURL && new URL(account.baseURL).origin !== new URL(candidateURL).origin);
        const sameTarget = account && targetURL === account.baseURL && !apiKey.trim() && (provider !== 'openai' || wire === account.wire);
        const catalog = discovery?.models ?? (sameTarget ? account.catalog : undefined);
        const manualIds = parseModels(models);
        const choices = apiKeyCatalogChoices(catalog, sameTarget ? account : null, manualIds, checkedIds);
        const modelsField = id + '-models';
        useEffect(() => { labelInput.current?.focus(); }, []);
        useEffect(() => {
            if (failure) (failure.includes('keyRequiredOrigin') ? keyInput : fault).current?.focus();
        }, [failure]);
        useLayoutEffect(() => cancelProbe, []);

        function cancelProbe() {
            const pending = probe.current;
            probe.current = null;
            pending?.abort();
        }

        function clearDiscovery() {
            cancelProbe();
            setDiscovery(null);
            setDiscoveryError(null);
            setDiscovering(false);
        }

        function updateTarget(setValue, value) {
            // Never retain a result fetched with a different endpoint or credential.
            clearDiscovery();
            setValue(value);
        }

        function endpointFields() {
            const draft = { provider };
            if (account) draft.id = account.id;
            if (!account || targetURL !== account.baseURL) draft.baseURL = customGateway ? baseURL.trim() : '';
            if (apiKey.trim()) draft.apiKey = apiKey.trim();
            return draft;
        }

        function validateTarget(forDiscovery) {
            for (const [input, invalid, message] of [
                [baseInput, !candidateURL, 'invalidURL'],
                [keyInput, (!account || originChanged) && !apiKey.trim(), originChanged ? 'keyRequiredOrigin' : forDiscovery ? 'discoverKey' : 'keyRequired'],
            ]) {
                input.current.setCustomValidity(invalid ? t(message) : '');
                if (invalid) { input.current.reportValidity(); return false; }
            }
            return true;
        }

        async function discoverModels() {
            if (busy || probe.current || !validateTarget(true)) return;
            const controller = new AbortController();
            probe.current = controller;
            setDiscovering(true);
            setDiscoveryError(null);
            const result = await call('discover', endpointFields(), 'discoverError', controller.signal);
            if (probe.current !== controller) return;
            probe.current = null;
            setDiscovering(false);
            if (result.error) setDiscoveryError(result.error);
            else setDiscovery({ models: result.value.models, truncated: result.value.truncated === true });
        }

        function field(name, title, tag, props, help, children) {
            const fieldId = id + '-' + name;
            return h('div', { className: 'ak-field' },
                h('label', { htmlFor: fieldId }, t(title)),
                h(tag, { id: fieldId, className: 'ak-input', 'aria-describedby': help ? fieldId + '-help' : undefined, ...props }, children),
                help && note(t(help), { id: fieldId + '-help' }));
        }

        function submit(event) {
            event.preventDefault();
            if (busy || discovering || saveDisabled) return;
            if (!label.trim()) {
                labelInput.current.setCustomValidity(t('labelRequired'));
                labelInput.current.reportValidity();
                return;
            }
            if (!validateTarget(false)) return;
            const modelError = manualIds.length > 100 ? 'manualLimit' : manualIds.every(apiKeyValidModelId) ? null : 'manualInvalid';
            if (modelError !== null) {
                setManualError(modelError);
                manualInput.current?.focus();
                return;
            }
            const payload = { ...endpointFields(), label: label.trim(), models: manualIds, visibleModels: whitelist ? checkedIds : null };
            if (discovery !== null) payload.catalog = discovery.models;
            if (provider === 'openai') {
                payload.wire = wire;
                payload.speedTiers = Object.fromEntries(tierKeys.map((tier) => {
                    const { mode, text } = tiers[tier];
                    return [tier, mode === 'off' ? '' : mode === 'custom' ? (customGateway ? text.trim() : '') : mode];
                }));
            }
            if (apiKey) {
                // If saving fails and the key input is cleared, do not retry with a different key’s catalog.
                setKey('');
                clearDiscovery();
            }
            onSave(payload);
        }

        const inputProps = (value, setter) => ({ value, disabled: busy, onChange: (event) => {
            event.currentTarget.setCustomValidity('');
            setter(event.currentTarget.value);
        } });
        return h('form', { className: 'ak-card ak-stack ak-editor', 'aria-labelledby': id + '-title', onSubmit: submit, autoComplete: 'off',
            ...subscriptionKeys(true, () => { if (!busy) onCancel(); }),
        },
            h('h3', { className: 'ak-title', id: id + '-title' }, t(account ? 'editTitle' : 'add')),
            failure && h('p', { className: 'ak-error', role: 'alert', ref: fault, tabIndex: -1 }, errorText(t, failure)),
            field('label', 'label', 'input', { ...inputProps(label, setLabel), ref: labelInput, required: true, maxLength: 120, placeholder: t('labelExample') }),
            field('key', 'key', 'input', { ...inputProps(apiKey, (next) => updateTarget(setKey, next)), ref: keyInput, type: 'password', autoComplete: 'new-password', spellCheck: false, maxLength: 4096, required: !account }, account ? 'keyEdit' : 'keyNew'),
            field('url', 'baseURL', 'input', { ...inputProps(baseURL, (next) => {
                updateTarget(setBaseURL, next);
                keyInput.current?.setCustomValidity('');
            }), ref: baseInput, type: 'url', maxLength: 2048, placeholder: providers[provider].url, spellCheck: false, autoCapitalize: 'none' }, 'baseHelp'),
            provider === 'openai' && field('wire', 'wire', 'select', inputProps(wire, (next) => updateTarget(setWire, next)), null,
                [option('responses', 'Responses'), option('chat-completions', 'Chat Completions')]),
            h('fieldset', { className: 'ak-fieldset ak-stack' },
                h('legend', { className: 'ak-legend' }, t('catalog')),
                h('div', { className: 'ak-row' },
                    button(t(discovering ? 'discovering' : 'discover'), { disabled: busy || discovering, onClick: discoverModels }),
                    note(discovering ? t('discovering') : catalog === undefined ? t('noCatalog') : catalog.length ? t('catalogCount', { count: catalog.length }) : t('catalogEmpty'), { role: 'status' })),
                discovering && h('progress', { 'aria-label': t('discovering') }),
                note(t('discoverHelp')),
                discovery?.truncated && note(t('catalogTruncated')),
                discoveryError && h('p', { className: 'ak-error', role: 'alert' }, errorText(t, discoveryError)),
                field('models', 'manualModels', 'textarea', {
                    ...inputProps(models, (next) => { setModels(next); setManualError(null); }),
                    ref: manualInput, rows: 2, spellCheck: false, autoCapitalize: 'none',
                    'aria-invalid': Boolean(manualError),
                    'aria-describedby': `${modelsField}-help${manualError ? ` ${modelsField}-error` : ''}`,
                }, 'modelsHelp'),
                manualError && h('p', { className: 'ak-error', role: 'alert', id: modelsField + '-error' }, t(manualError)),
                h('label', { className: 'ak-choice' }, h('input', {
                    type: 'checkbox', checked: whitelist, disabled: busy, 'aria-describedby': id + '-whitelist-help',
                    onChange: (event) => setWhitelist(event.currentTarget.checked),
                }), t('whitelist')),
                note(t('whitelistHelp'), { id: id + '-whitelist-help' }),
                whitelist && h(ModelWhitelist, { choices, checkedIds, onChange: setCheckedIds, t, disabled: busy })),
            provider === 'openai' && h('fieldset', { className: 'ak-fieldset ak-stack' },
                h('legend', { className: 'ak-legend' }, t('tiers')),
                note(t('standardHelp')), note(t('tierCost')), customGateway && note(t('gatewayTiers')),
                h('div', { className: 'ak-grid' }, tierKeys.map((tier) => {
                    const { mode, text } = tiers[tier];
                    const picked = mode === 'custom' && !customGateway ? 'off' : mode;
                    const unavailable = tier === 'ultrafast' && ultraUnavailable;
                    const update = (change) => setTiers((prev) => ({ ...prev, [tier]: { ...prev[tier], ...change } }));
                    return h('div', { className: 'ak-stack', key: tier },
                        field(tier, tier, 'select', { ...inputProps(picked, (next) => update({ mode: next })), disabled: busy || unavailable }, unavailable ? 'responsesOnly' : null,
                            [option('off', t('off')), option(tier, tier), tier === 'fast' && option('priority', 'priority'), customGateway && option('custom', t('custom'))]),
                        picked === 'custom' && field(tier + '-text', tier === 'fast' ? 'customFast' : 'customUltra', 'input', {
                            ...inputProps(text, (next) => update({ text: next })), maxLength: 120, spellCheck: false, autoCapitalize: 'none',
                        }));
                }))),
            h('footer', { className: 'ak-row ak-editor-actions' },
                button(t('cancel'), { onClick: onCancel, disabled: busy }),
                button(t(busy ? 'saving' : 'save'), { type: 'submit', className: 'ak-button dsh-subscription-primary', disabled: busy || discovering || saveDisabled })));
    }

    function Balance({ account, value, t }) {
        if (value.status === 'unsupported') {
            const link = account.provider === 'deepseek'
                ? safeConsoleUrl(value.url) ?? providers.deepseek.billing : providers[account.provider].billing;
            return h('div', { role: 'status', className: 'ak-rule ak-stack' }, note(t('unsupported')),
                h('a', { href: link, className: 'ak-link', target: '_blank', rel: 'noopener noreferrer' }, t('openConsole')));
        }
        if (value.status !== 'available') return h('p', { role: 'alert', className: 'ak-error' }, t('balanceError'));
        const balances = Array.isArray(value.balances) ? value.balances : [];
        const time = value.checkedAt == null ? null : new Date(value.checkedAt);
        return h('div', { role: 'status', className: 'ak-rule ak-stack' },
            h('h4', { className: 'ak-name', style: { margin: 0 } }, t('balance')),
            value.available === false && note(t('unavailable')),
            !balances.length ? note(t('noAmounts')) : h('ul', { className: 'ak-finances ak-stack' }, balances.map((amount, index) =>
                h('li', { key: index, className: 'ak-row' }, h('strong', null, amount.currency),
                    ...['total', 'granted', 'toppedUp'].filter((field) => amount[field] != null).map((field) =>
                        h('span', { key: field }, t(field), ': ', String(amount[field])))))),
            time && Number.isFinite(time.getTime()) && note(h('span', null, t('checkedAt'), ': ', h('time', { dateTime: time.toISOString() }, time.toLocaleString()))));
    }

    function ProviderApiContent({ provider, sectionId, accounts, list, pending, interaction, setInteraction, feedback, clearFeedback, run, addButtons }) {
        const t = translate;
        const { notice, error } = feedback ?? {};
        const [balances, setBalances] = useState(() => new Map());
        const openChoice = useRef(null);
        const cancelDeletion = useRef(null);
        const restore = useRef(null);
        const mounted = useRef(false);
        const kind = interaction?.kind;

        // Inactive panels are unmounted. Draft keys and discovery stay in
        // Editor, which aborts its model probe on unmount.
        useLayoutEffect(() => {
            mounted.current = true;
            return () => {
                mounted.current = false;
                setInteraction(provider, null);
            };
        }, [provider, setInteraction]);
        useLayoutEffect(() => {
            if (kind === 'choose') openChoice.current?.focus();
            if (kind === 'remove') cancelDeletion.current?.focus();
        }, [kind]);
        useLayoutEffect(() => {
            const focus = restore.current;
            if (!focus) return;
            restore.current = null;
            const active = document.activeElement;
            if (active && active !== document.body && active !== focus.from && active !== focus.target) return;
            ([focus.target, focus.fallback, addButtons.current[provider]].find((node) => node?.isConnected && !node.disabled))?.focus();
        });

        function start(next) {
            clearFeedback(provider);
            setInteraction(provider, next);
        }

        function close() {
            restore.current = { target: interaction?.trigger, from: document.activeElement };
            clearFeedback(provider);
            setInteraction(provider, null);
        }

        async function act(action, payload, anchor) {
            if (pending) return;
            const from = document.activeElement;
            const fallback = anchor?.closest('article')?.querySelector('button');
            const result = await run(action, payload, provider);
            if (!result || !mounted.current) return;
            if (action === 'balance' || action === 'default') restore.current = { target: anchor, fallback, from };
            if (result.error) {
                if (action === 'remove') restore.current = { target: cancelDeletion.current, from };
                return;
            }
            if (action === 'balance') setBalances((prev) => new Map(prev).set(payload.id, result.value));
            if (action === 'save' || action === 'remove') {
                setBalances((prev) => { const next = new Map(prev); next.delete(payload.id); return next; });
                restore.current = { target: interaction?.trigger, from };
                setInteraction(provider, null);
            }
        }

        const chooser = kind === 'choose' && h('div', {
            className: 'ak-card ak-stack ak-chooser', role: 'group', 'aria-labelledby': sectionId + '-choice',
            ...subscriptionKeys(true, close),
        }, h('h3', { className: 'ak-title', id: sectionId + '-choice' }, t('choose')),
        note(t('chooserHelp')),
        h('div', { className: 'ak-row' },
            button(interaction.oauthLabel ?? t('oauth'), { ref: openChoice, onClick: () => { close(); void interaction.onLogin(provider === 'claude' ? 'oauth' : undefined); } }),
            provider === 'claude' && button(interaction.keychainLabel ?? t('importClaude'), { onClick: () => { close(); void interaction.onLogin('keychain'); } }),
            button(t('add'), { onClick: () => start({ kind: 'edit', trigger: interaction.trigger }) }),
            button(t('cancel'), { onClick: close })),
        interaction.oauthCount > 0 && note(interaction.oauthHint ?? t('oauthHint')));
        const edit = kind === 'edit' ? interaction : null;
        const prompt = edit && h(Editor, { key: edit.account?.id ?? 'new', provider, account: edit.account, t,
            onSave: (payload) => act('save', payload, edit.trigger), onCancel: close,
            busy: pending?.action === 'save' && pending.provider === provider,
            saveDisabled: !!pending, failure: error?.action === 'save' ? error.keys : null });
        const empty = provider === 'deepseek' && list.status === 'ready' && accounts.length === 0 && !kind;
        const actionDisabled = !!(pending || kind);
        const panelError = error && (error.action === 'save' ? !edit : !accounts.some(({ id }) => id === error.id));
        if (!kind && !accounts.length && list.status !== 'error' && !notice && !panelError && !empty) return null;
        return h('div', { id: sectionId, className: 'dsh-api-keys ak-inline' },
            chooser,
            edit && !edit.account && prompt,
            notice && note(t(notice), { role: 'status' }),
            panelError && h('p', { role: 'alert', className: 'ak-error' }, errorText(t, error.keys)),
            list.status === 'error' && h('div', { className: 'ak-row' },
                h('p', { role: 'alert', className: 'ak-error' }, errorText(t, list.error)),
                button(t('retry'), { disabled: !!pending, onClick: () => run('list') })),
            empty && note(t('deepseekEmpty')),
            accounts.length > 0 && h('ul', { className: 'ak-list', 'aria-label': t('keyBadge') }, accounts.map((account) => {
                const { id, label, baseURL, wire, models, speedTiers, isDefault, catalog, visibleModels } = account;
                const source = Array.isArray(visibleModels) ? t('whitelistSummary', { count: visibleModels.length })
                    : models?.length ? t('manualSummary', { count: models.length })
                        : catalog?.length ? t('catalogSummary', { count: catalog.length }) : t('builtIn');
                const official = isOfficial(provider, baseURL);
                const rowAction = pending?.id === id ? pending.action : null;
                const rowError = error?.action !== 'save' && error?.id === id ? error : null;
                const balance = balances.get(id);
                const storedTiers = provider === 'openai' ? tierKeys.filter((tier) => speedTiers?.[tier] && (tier !== 'ultrafast' || !official || wire === 'responses')) : [];
                const confirm = kind === 'remove' && interaction.id === id;
                return h('li', { key: id, className: 'ak-stack' },
                    h('article', { className: 'ak-card ak-account ak-stack', 'aria-label': label || providers[provider].name },
                        h('div', { className: 'ak-row ak-spread' },
                            h('div', { className: 'ak-row' }, h('h3', { className: 'ak-name' }, label || providers[provider].name),
                                chip(t('keyBadge')), isDefault && h('span', { className: 'ak-chip', title: t('defaultHelp') }, t('defaultAccount'))),
                            h('div', { className: 'ak-row' },
                                official && (provider === 'deepseek'
                                    ? button(t(rowAction === 'balance' ? 'checking' : 'check'), { disabled: actionDisabled, onClick: (event) => act('balance', { id }, event.currentTarget) })
                                    : h('a', { href: providers[provider].billing, className: 'ak-link', target: '_blank', rel: 'noopener noreferrer' }, t('openConsole'))),
                                button(t('edit'), { disabled: actionDisabled, onClick: (event) => start({ kind: 'edit', account, trigger: event.currentTarget }) }),
                                !isDefault && button(t('makeDefault'), { title: t('defaultHelp'), disabled: actionDisabled, onClick: (event) => act('default', { id }, event.currentTarget) }),
                                button(t('remove'), { 'data-danger': '', disabled: actionDisabled, onClick: (event) => start({ kind: 'remove', id, trigger: event.currentTarget }) }))),
                        note(h(Fragment, null, t(official ? 'official' : 'gateway'), !official && h(Fragment, null, ' · ', h('code', { className: 'ak-code' }, baseURL)),
                            provider === 'openai' && (wire === 'chat-completions' ? ' · Chat Completions' : ' · Responses'), ' · ', t('models'), ': ', source)),
                        storedTiers.length > 0 && h('div', { className: 'ak-row' }, note(t('configuredTiers')), ...storedTiers.map((tier) => chip(t(tier), tier))),
                        !official && provider === 'deepseek' && note(t('gatewayBalance')),
                        rowError && h('p', { role: 'alert', className: 'ak-error' }, errorText(t, rowError.keys)),
                        balance && rowAction !== 'balance' && !rowError && h(Balance, { account, value: balance, t }),
                        confirm && h('div', { className: 'ak-rule ak-stack' },
                            h('p', { role: 'status' }, t('confirmDelete')),
                            h('div', { className: 'ak-row' },
                                button(t('cancel'), { ref: cancelDeletion, disabled: rowAction === 'remove', onClick: close }),
                                button(t(rowAction === 'remove' ? 'deleting' : 'remove'), { 'data-danger': '', disabled: !!pending, onClick: () => act('remove', { id }) })))),
                    edit?.account?.id === id && prompt);
            })));
    }

    function SubscriptionWithApiAccounts(props) {
        const [accounts, setAccounts] = useState([]);
        const [list, setList] = useState({ status: 'loading' });
        const [interactions, setInteractions] = useState({});
        const [feedback, setFeedback] = useState({});
        const [pending, setPending] = useState(null);
        const flight = useRef(null);
        const addButtons = useRef({});
        const prefix = useId();
        const setInteraction = useCallback((provider, next) => setInteractions((prev) => {
            if (next) return { ...prev, [provider]: next };
            if (!Object.hasOwn(prev, provider)) return prev;
            const result = { ...prev };
            delete result[provider];
            return result;
        }), []);
        const clearFeedback = useCallback((provider) => setFeedback((prev) => {
            if (!Object.hasOwn(prev, provider)) return prev;
            const result = { ...prev };
            delete result[provider];
            return result;
        }), []);
        const run = useCallback(async (action, payload = {}, provider) => {
            // Account writes return a full public snapshot. Serialize calls so
            // a late result cannot replace another panel's newer account state.
            if (flight.current) return;
            const controller = new AbortController();
            flight.current = controller;
            if (action === 'list') setList({ status: 'loading' });
            if (provider) clearFeedback(provider);
            setPending({ action, provider, id: payload.id });
            const result = await call(action, payload, action + 'Error', controller.signal);
            if (flight.current !== controller) return;
            flight.current = null;
            setPending(null);
            if (result.error && action === 'list') setList({ status: 'error', error: result.error });
            if (!result.error && action !== 'balance') {
                // A write also returns the full account snapshot; it can recover a failed initial read.
                setAccounts(publicAccounts(result.value.accounts));
                setList({ status: 'ready' });
            }
            if (provider) {
                // Keep only localized feedback, never a Key or draft, across provider switches.
                const notice = { save: 'saved', remove: 'removed', default: 'defaultSet' }[action];
                if (result.error || notice) setFeedback((prev) => ({ ...prev, [provider]: result.error
                    ? { error: { action, id: payload.id, keys: result.error } } : { notice } }));
            }
            return result;
        }, [clearFeedback]);
        useEffect(() => {
            void run('list');
            return () => {
                const request = flight.current;
                flight.current = null;
                request?.abort();
            };
        }, [run]);

        // These are render functions, not components or hooks. They are safe
        // to call in the original provider loop, including its hidden panels.
        const accountsFor = (provider) => accounts.filter((account) => account.provider === provider);
        const sectionFor = (provider) => `${prefix}-api-${provider}`;
        const apiAccounts = {
            count: (provider) => accountsFor(provider).length,
            accountsStatus: (provider) => Object.hasOwn(providers, provider) ? list.status : 'ready',
            actions({ provider, oauthCount = 0, onLogin, addLabel, addIcon, oauthLabel, keychainLabel, oauthHint }) {
                if (!Object.hasOwn(providers, provider)) return null;
                const current = interactions[provider];
                const withOAuth = typeof onLogin === 'function';
                const expanded = current?.kind === 'choose' || (current?.kind === 'edit' && !current.account);
                return h('div', { className: 'dsh-api-keys ak-header' }, h('button', {
                    type: 'button', ref: (node) => { addButtons.current[provider] = node; },
                    'aria-expanded': expanded, 'aria-controls': expanded ? sectionFor(provider) : undefined,
                    disabled: Boolean(current?.kind === 'remove' || current?.account || (pending?.action === 'save' && pending.provider === provider)),
                    onClick: (event) => {
                        clearFeedback(provider);
                        setInteraction(provider, expanded ? null : { kind: withOAuth ? 'choose' : 'edit',
                            trigger: event.currentTarget, onLogin, oauthCount, oauthLabel, keychainLabel, oauthHint });
                    },
                }, addIcon, addLabel ?? translate('addAccount')));
            },
            content(provider, active = true) {
                if (!active || !Object.hasOwn(providers, provider)) return null;
                return h(ProviderApiContent, { key: provider, provider, sectionId: sectionFor(provider), accounts: accountsFor(provider),
                    interaction: interactions[provider], pending, list, setInteraction, feedback: feedback[provider], clearFeedback, run, addButtons });
            },
        };
        return h(Fragment, null, h('style', null, css), h(SubscriptionPage, { ...props, apiAccounts }));
    }

    ctx.effect(() => ctx.locale.register(ns, { en, zh }), 'dsh-plugin-subscriptions: API key locale');
    const translate = ctx.locale.bind(ns);
    return SubscriptionWithApiAccounts;
}
