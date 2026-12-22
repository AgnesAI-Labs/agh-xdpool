/**
 * Provider registry lane: the 77-vendor roster and its pure lookups.
 *
 * Ported from the source package's `src/providers.ts`. The registry is data, not
 * code: every rule encoded here (which header carries a key on which wire, where
 * a listing lives) is a property of the upstream, so it stays beside the
 * upstream's own record instead of in a switch statement elsewhere.
 *
 * Nothing in this module performs I/O beyond reading the bundled registry once at
 * import time, so the tools that expose it stay deterministic and offline.
 */

export const PROVIDER_FORMATS = Object.freeze(['openai-chat', 'openai-responses', 'anthropic-messages'])
export const PROVIDER_CATEGORIES = Object.freeze(['apikey', 'free', 'free-tier', 'local', 'oauth'])
export const PROVIDER_AUTH_KINDS = Object.freeze(['apiKey', 'none', 'oauth', 'adc'])

import rawRegistry from '../data/providers-registry.mjs'

/** The registry, deep-frozen so no caller can mutate shared state. */
export const PROVIDERS = Object.freeze(
  rawRegistry.map(entry => Object.freeze({ ...entry, models: Object.freeze([...(entry.models ?? [])]) })),
)

const PROVIDERS_BY_ID = new Map(PROVIDERS.map(provider => [provider.id, provider]))

export function isProviderId(value) {
  return typeof value === 'string' && PROVIDERS_BY_ID.has(value)
}

export function getProvider(id) {
  if (typeof id !== 'string') return null
  return PROVIDERS_BY_ID.get(id) ?? null
}

export function listProviderIds() {
  return PROVIDERS.map(provider => provider.id)
}

/** Providers filtered by the facets the settings card offers. */
export function listProviders(filter = {}) {
  const needle = String(filter.search ?? '').trim().toLowerCase()
  const out = []
  for (const provider of PROVIDERS) {
    if (filter.category !== undefined && provider.category !== filter.category) continue
    if (filter.format !== undefined && provider.format !== filter.format) continue
    if (filter.authKind !== undefined && provider.auth?.kind !== filter.authKind) continue
    if (needle !== '') {
      const haystack = `${provider.id} ${provider.name} ${provider.website ?? ''}`.toLowerCase()
      if (!haystack.includes(needle)) continue
    }
    out.push(provider)
  }
  return out
}

/** The composite id this lane advertises a model under: `providerId/modelId`. */
export function providerModelId(providerId, modelId) {
  return `${providerId}/${modelId}`
}

/** Split a composite id back into its two halves, or null. */
export function parseProviderModelId(composite) {
  if (typeof composite !== 'string') return null
  const text = composite.trim()
  const slash = text.indexOf('/')
  if (slash <= 0) return null
  const providerId = text.slice(0, slash)
  const modelId = text.slice(slash + 1).trim()
  if (modelId === '') return null
  return { providerId, modelId }
}

/** Wire suffixes, so a URL is never assembled from a guess. */
const CHAT_PATHS = Object.freeze({
  'openai-chat': '/chat/completions',
  'openai-responses': '/responses',
  'anthropic-messages': '/messages',
})

/**
 * Headers one provider needs, with the credential attached last.
 *
 * Source-declared headers come first so the credential always wins a collision.
 * A key is attached only for `apiKey` providers: a `none` provider must not send
 * an authorization header, and oauth/adc credentials are minted by their own flow.
 */
export function defaultHeaders(provider, apiKey) {
  const headers = {}
  for (const [name, value] of Object.entries(provider.headers ?? {})) headers[name.toLowerCase()] = value
  if (provider.format === 'anthropic-messages') headers['anthropic-version'] = '2023-06-01'
  headers['content-type'] = 'application/json'
  const key = typeof apiKey === 'string' ? apiKey.trim() : ''
  if (key !== '' && provider.auth?.kind === 'apiKey') {
    if (provider.format === 'anthropic-messages') headers['x-api-key'] = key
    else headers.authorization = `Bearer ${key}`
  }
  return headers
}

/** Where a completion is posted, or null when the base URL is unusable. */
export function chatEndpoint(provider) {
  const base = typeof provider.baseUrl === 'string' ? provider.baseUrl.trim().replace(/\/+$/, '') : ''
  const suffix = CHAT_PATHS[provider.format]
  if (base === '' || suffix === undefined) return null
  return `${base}${suffix}`
}

/**
 * Where a provider's model listing lives, or null when it declares none.
 *
 * Absolute first (the registry spells listings as full URLs), relative second.
 * Concatenating an absolute URL onto the base produced a doubled URL that the
 * host answered with HTTP 200 and an HTML page, so the rule is explicit here.
 */
export function modelsEndpoint(provider) {
  const declared = typeof provider.modelsUrl === 'string' ? provider.modelsUrl.trim() : ''
  if (declared === '') return null
  if (/^[a-z][a-z0-9+.-]*:/iu.test(declared)) return declared
  const base = typeof provider.baseUrl === 'string' ? provider.baseUrl.trim().replace(/\/+$/, '') : ''
  if (base === '') return null
  return `${base}${declared.startsWith('/') ? '' : '/'}${declared}`
}

export function hasModelsListing(provider) {
  return typeof provider.modelsUrl === 'string' && provider.modelsUrl.trim() !== ''
}

/** One model row by composite id, or null. */
export function findModel(composite) {
  const parsed = parseProviderModelId(composite)
  if (parsed === null) return null
  const provider = getProvider(parsed.providerId)
  if (provider === null) return null
  const model = provider.models.find(row => row.id === parsed.modelId)
  if (model === undefined) return null
  return { provider, model }
}

/**
 * Every route that serves the same underlying model id, in try order.
 *
 * The source's `siblingRoutes` tier: when a lane rate-limits, the answer is
 * usually the SAME model through another vendor, not a different model, because
 * switching models changes context window, tool calling and output shape. The
 * preferred vendor is moved to the front when it is one of the routes.
 */
export function siblingRoutes(composite, preferredProvider) {
  const parsed = parseProviderModelId(composite)
  if (parsed === null) return []
  const target = findModel(composite)
  if (target === null) return [composite]
  const bare = parsed.modelId
  const name = String(target.model.name ?? '').trim()
  const out = [composite]
  for (const provider of PROVIDERS) {
    const row = provider.models.find(model => model.id === bare || (name !== '' && model.name === name))
    if (row === undefined) continue
    if (provider.id === parsed.providerId) continue
    const id = providerModelId(provider.id, row.id)
    if (!out.includes(id)) out.push(id)
    if (out.length >= 32) break
  }
  if (preferredProvider === undefined || out.length <= 1) return out
  const primary = out.filter(candidate => candidate.startsWith(`${preferredProvider}/`))
  return [...primary, ...out.filter(candidate => !candidate.startsWith(`${preferredProvider}/`))]
}

/** A compact card row: what the picker shows without the whole record. */
export function summaryOf(provider) {
  return {
    id: provider.id,
    name: provider.name,
    category: provider.category,
    format: provider.format,
    authKind: provider.auth?.kind ?? null,
    authEnv: provider.auth?.env ?? null,
    authUrl: provider.auth?.url ?? null,
    baseUrl: provider.baseUrl ?? '',
    local: provider.local === true,
    modelCount: provider.models.length,
    hasModelsListing: hasModelsListing(provider),
  }
}
