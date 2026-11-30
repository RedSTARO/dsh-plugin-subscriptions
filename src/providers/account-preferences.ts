import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmModelInfo, LlmProviderInfo, LlmResolvedModelInfo, PreparedAdapterCall, StreamChunk } from '@deepseek-ai/dsh-llm'
import { ACCOUNT_MODEL_PREFIX, accountModelId, accountRouteLabels, parseAccountModelId } from '../account-model-id.js'
import type { ProviderId } from '../auth/store.js'
import type { ProviderSettingsStore } from '../provider-settings.js'
import type { AccountAwareAdapter } from './accounts.js'
import { DISCOVERY_TIMEOUT_MS, withAbortSignal, withTimeout } from './common.js'
import type { PoolAdapter } from './pool.js'
import { streamAccountWithReplay } from './replay.js'

interface Options {
  provider: ProviderId
  adapter: AccountAwareAdapter
  settings: ProviderSettingsStore
  /** Connected accounts, with the configured default first. */
  accounts: () => Promise<readonly { key: string; label: string }[]>
  pool: () => PoolAdapter | undefined
  /** Per-account discovery bound (defaults to {@link DISCOVERY_TIMEOUT_MS}; tests shorten it). */
  discoveryTimeoutMs?: number
}

function accountRoute(id: string) {
  const route = parseAccountModelId(id)
  if (route === undefined && id.startsWith(ACCOUNT_MODEL_PREFIX)) {
    throw new LlmError('Invalid account model id', 'NO_ADAPTER')
  }
  return route
}

function catalogPriority(model: LlmModelInfo): number {
  return (model as LlmModelInfo & { priority?: number }).priority ?? Number.MAX_SAFE_INTEGER
}

/** Lists and routes each account/model independently while preserving configured tiers. */
export class AccountPreferencesAdapter extends LlmAdapter {
  constructor(private readonly options: Options) { super() }

  override providerInfo(provider: string): LlmProviderInfo {
    const info = this.options.adapter.providerInfo(provider)
    return { ...info, name: this.options.settings.get(this.options.provider).displayName ?? info.name }
  }

  override providerRetryPolicy(provider: string) { return this.options.adapter.providerRetryPolicy(provider) }

  private async models(account: string, signal?: AbortSignal): Promise<readonly LlmModelInfo[]> {
    const models = await withAbortSignal(() => withTimeout(
      timeout => this.options.adapter.listOwnModels(this.options.provider, account, timeout, true),
      this.options.discoveryTimeoutMs ?? DISCOVERY_TIMEOUT_MS,
    ), signal)
    if (models !== undefined) return models
    // A hung refresh must not erase the catalog this same account last listed.
    return await withAbortSignal(async () => this.options.adapter.lastKnownOwnModels?.(this.options.provider, account), signal) ?? []
  }

  private async requireModel(account: string, model: string, signal?: AbortSignal): Promise<void> {
    if (!(await this.models(account, signal)).some(entry => entry.id === model)) {
      throw new LlmError(`Account route unavailable: ${this.options.provider}/${account}/${model}`, 'NO_ADAPTER')
    }
  }

  private missingAccount(): LlmError {
    return new LlmError(`Account not connected for ${this.options.provider}; reconnect it in Settings → Subscriptions`, 'MISSING_CREDENTIAL')
  }

  private labels(accounts: Awaited<ReturnType<Options['accounts']>>): Map<string, string> {
    const preferences = this.options.settings.get(this.options.provider).accounts
    return accountRouteLabels(accounts.map(({ key, label }) => ({
      key, label: (preferences && Object.hasOwn(preferences, key) ? preferences[key]?.alias : undefined) || label,
    })))
  }

  /** Only explicit tiers still honor saved restrictions on pool membership. */
  poolMember(): AccountAwareAdapter {
    const raw = this.options.adapter
    const keyFor = async (account: string | undefined, model: string, signal?: AbortSignal): Promise<string> => {
      if (model.startsWith(ACCOUNT_MODEL_PREFIX)) throw new LlmError('Account routes cannot be pool member model IDs', 'NO_ADAPTER')
      const accounts = await withAbortSignal(this.options.accounts, signal)
      const key = account ?? accounts[0]?.key
      if (key === undefined || !accounts.some(entry => entry.key === key)) throw this.missingAccount()
      const preferences = this.options.settings.get(this.options.provider).accounts
      const policy = preferences && Object.hasOwn(preferences, key) ? preferences[key] : undefined
      if (policy?.poolEnabled === false || policy?.poolModels?.includes(model) === false) {
        throw new LlmError('Account excluded from tier by saved pool preferences', 'NO_ADAPTER')
      }
      await this.requireModel(key, model, signal)
      return key
    }
    return new Proxy(raw, { get: (target, property) => {
      if (property === 'streamAccount') return async function* (options: GenerateOptions, account: string) {
        let key: string
        try { key = await keyFor(account, options.model, options.signal) } catch (cause) {
          options.signal?.throwIfAborted()
          // Unavailable members can be skipped without poisoning account health.
          throw new LlmError('Tier member unavailable', 'TRANSPORT', { cause })
        }
        yield* raw.streamAccount(options, key)
      }
      if (property === 'resolveOwnModel') return async (provider: string, model: string, account?: string) =>
        raw.resolveOwnModel(provider, model, await keyFor(account, model))
      const value = Reflect.get(target, property)
      return typeof value === 'function' ? value.bind(target) : value
    } })
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    const { settings } = this.options
    const accounts = await this.options.accounts()
    const labels = this.labels(accounts)
    const catalogs = await Promise.all(accounts.map(({ key }) => this.models(key).catch(() => [])))
    const result = new Map<string, LlmModelInfo>()
    for (const [index, { key }] of accounts.entries()) {
      for (const model of catalogs[index]) {
        if (model.id.startsWith(ACCOUNT_MODEL_PREFIX) || !settings.visible(this.options.provider, model.id)) continue
        const id = accountModelId(key, model.id)
        result.set(id, {
          ...model, id,
          name: `${labels.get(key)} · ${settings.modelName(this.options.provider, model.id, model.name)}`,
        })
      }
    }
    const pool = this.options.pool()
    if (pool !== undefined) {
      for (const model of await pool.modelsForProvider(this.options.provider)) {
        if (!settings.visible(this.options.provider, model.id)) continue
        try {
          await pool.resolveModel(provider, model.id)
          result.set(model.id, { ...model, name: settings.modelName(this.options.provider, model.id, model.name) })
        } catch { /* unavailable tier */ }
      }
    }
    return [...result.values()].sort((a, b) => catalogPriority(a) - catalogPriority(b))
  }

  override async resolveModel(provider: string, id: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    return (await this.prepareCall(provider, id, signal)).model
  }

  override async prepareCall(provider: string, id: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    const route = accountRoute(id)
    const pool = route === undefined ? this.options.pool() : undefined
    if (pool !== undefined && await withAbortSignal(() => pool.owns(this.options.provider, id), signal)) {
      const prepared = await pool.prepareCall(provider, id, signal)
      return { ...prepared, model: { ...prepared.model, name: this.options.settings.modelName(this.options.provider, id, prepared.model.name) } }
    }

    const accounts = await withAbortSignal(this.options.accounts, signal)
    // Old bare IDs go to the configured default only, never the first account
    // found to serve the model. A scoped route may not use any other login.
    const account = route === undefined ? accounts[0] : accounts.find(({ key }) => key === route.account)
    if (account === undefined) throw this.missingAccount()
    const key = account.key
    const model = route?.model ?? id
    await this.requireModel(key, model, signal)
    const info = await withAbortSignal(() => this.options.adapter.resolveOwnModel(provider, model, key), signal)
    const name = this.options.settings.modelName(this.options.provider, model, info.name)
    return {
      model: { ...info, id, name: route === undefined ? name : `${this.labels(accounts).get(key)} · ${name}` },
      stream: options => this.dispatchAccount(options, key, model, id),
    }
  }

  private async *dispatchAccount(options: GenerateOptions, account: string, model: string, routeId: string): AsyncIterable<StreamChunk> {
    // Keep the capability-bearing account even if the configured default changed.
    const accounts = await withAbortSignal(this.options.accounts, options.signal)
    if (!accounts.some(({ key }) => key === account)) throw this.missingAccount()
    options.signal?.throwIfAborted()
    yield* streamAccountWithReplay(this.options.adapter, options, account, model, routeId)
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const prepared = await this.prepareCall(options.provider, options.model, options.signal)
    yield* prepared.stream(options)
  }
}
