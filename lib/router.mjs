/**
 * Route planning: combo chains, cross-vendor sibling routes and the failover
 * plan one request would follow, ported from the source package's
 * `src/combos.ts` and the aggregate lane.
 *
 * All planning is pure and offline. No request is sent: the tools report the
 * exact order a request would try, which endpoint each step would post to, and
 * which account would serve it — the decision the pool makes, without the spend.
 */
import { PROVIDERS, chatEndpoint, defaultHeaders, findModel, getProvider, modelsEndpoint, parseProviderModelId, providerModelId, siblingRoutes } from './providers.mjs'

/** Combo strategies the source offers. */
export const COMBO_STRATEGIES = Object.freeze(['fallback', 'round-robin'])
export const COMBO_DEFAULT_CONTEXT_WINDOW = 131_072
export const COMBO_DEFAULT_MAX_OUTPUT = 32_768

/** The virtual model id a combo is advertised under. */
export function comboId(name) {
  return `combo:${String(name ?? '').trim()}`
}

export function isComboId(id) {
  return typeof id === 'string' && id.startsWith('combo:')
}

/**
 * The members to try for one turn, in order.
 *
 * `fallback` always restarts from the head, which is what makes it predictable:
 * the first member is the one the user put first, and a failure there is a
 * reason to try the second rather than to hammer the first. `round-robin`
 * starts from the cursor and keeps one member for `stickyLimit` consecutive
 * turns before moving on.
 */
export function comboChain(combo, cursor = { index: 0, used: 0 }, options = {}) {
  const members = Array.isArray(combo.models) ? combo.models.map(String) : []
  if (members.length <= 1) return { chain: members, cursor }
  if (combo.strategy !== 'round-robin') return { chain: members, cursor }
  const start = ((Math.trunc(cursor.index ?? 0) % members.length) + members.length) % members.length
  const chain = [...members.slice(start), ...members.slice(0, start)]
  if (options.peek === true) return { chain, cursor }
  const used = (typeof cursor.used === 'number' ? cursor.used : 0) + 1
  const limit = typeof combo.stickyLimit === 'number' && combo.stickyLimit > 0 ? Math.floor(combo.stickyLimit) : 1
  return {
    chain,
    cursor: used >= limit ? { index: (start + 1) % members.length, used: 0 } : { index: start, used },
  }
}

/**
 * Build the catalog row a combo is advertised as.
 *
 * Context window and image support are the INTERSECTION of its members: the host
 * must never size a compaction against a member that cannot take it, and a
 * fallback that cannot read the image is a failed turn.
 */
export function comboRow(combo, resolvable = () => true) {
  const members = (Array.isArray(combo.models) ? combo.models : []).filter(resolvable)
  if (members.length === 0) return null
  const windows = []
  const outputs = []
  let images = true
  for (const memberId of members) {
    const found = findModel(memberId)
    if (found === null) { images = false; continue }
    windows.push(found.model.contextWindow ?? COMBO_DEFAULT_CONTEXT_WINDOW)
    outputs.push(found.model.maxOutputTokens ?? COMBO_DEFAULT_MAX_OUTPUT)
    if (found.model.vision !== true) images = false
  }
  return {
    id: isComboId(combo.id) ? combo.id : comboId(combo.name),
    name: String(combo.name ?? ''),
    models: members.map(String),
    strategy: COMBO_STRATEGIES.includes(combo.strategy) ? combo.strategy : 'fallback',
    contextWindow: windows.length > 0 ? Math.min(...windows) : COMBO_DEFAULT_CONTEXT_WINDOW,
    maxOutputTokens: outputs.length > 0 ? Math.min(...outputs) : COMBO_DEFAULT_MAX_OUTPUT,
    supportsImages: images && members.length > 0,
  }
}

/**
 * Resolve one composite id into the transport facts a request needs.
 *
 * `apiKey` is never accepted here: the plan reports which header a key would be
 * written to and which environment variable the vendor documents, never a value.
 */
export function resolveRoute(composite, options = {}) {
  const parsed = parseProviderModelId(composite)
  if (parsed === null) {
    return { id: String(composite), ok: false, reason: 'not-a-composite-id', detail: 'expected "<providerId>/<modelId>"' }
  }
  const provider = getProvider(parsed.providerId)
  if (provider === null) {
    return { id: String(composite), ok: false, reason: 'unknown-provider', detail: `no registry record for provider "${parsed.providerId}"` }
  }
  const found = findModel(composite)
  if (found === null) {
    return { id: String(composite), ok: false, reason: 'unknown-model', detail: `provider "${provider.id}" declares no model "${parsed.modelId}"` }
  }
  const baseUrl = typeof options.baseUrl === 'string' && options.baseUrl.trim() !== '' ? options.baseUrl.trim() : provider.baseUrl
  const effective = { ...provider, baseUrl }
  const endpoint = chatEndpoint(effective)
  const headers = defaultHeaders(effective, 'PROBE')
  const headerNames = Object.keys(headers).sort()
  const authHeader = provider.auth?.kind === 'apiKey'
    ? (provider.format === 'anthropic-messages' ? 'x-api-key' : 'authorization')
    : null
  return {
    id: composite,
    ok: true,
    provider: provider.id,
    providerName: provider.name,
    model: found.model.id,
    modelName: found.model.name,
    format: provider.format,
    endpoint,
    modelsEndpoint: modelsEndpoint(effective),
    headerNames,
    authKind: provider.auth?.kind ?? null,
    authHeader,
    authEnv: provider.auth?.env ?? null,
    authUrl: provider.auth?.url ?? null,
    local: provider.local === true,
    contextWindow: found.model.contextWindow ?? null,
    vision: found.model.vision ?? null,
    reasoning: found.model.reasoning ?? null,
    notes: provider.notes ?? null,
    warning: endpoint === null ? 'provider declares an empty baseUrl; supply baseUrl for per-deployment hosts' : null,
  }
}

/**
 * The full plan for one requested model: every candidate in try order, each with
 * its transport facts and (when the caller supplied account state) the account
 * that would serve it.
 */
export function planRoute(request, options = {}) {
  const requested = String(request ?? '').trim()
  if (requested === '') return { ok: false, reason: 'empty-model', steps: [] }
  const preferredProvider = options.preferredProvider
  let candidates
  if (isComboId(requested)) {
    candidates = Array.isArray(options.comboModels) ? options.comboModels.map(String) : null
    if (candidates === null) {
      return { ok: false, reason: 'combo-members-required', requested, steps: [], detail: 'combo ids need comboModels from the caller because combos are user config, not registry data' }
    }
    const { chain } = comboChain({ models: candidates, strategy: options.strategy, stickyLimit: options.stickyLimit }, options.cursor ?? { index: 0, used: 0 }, { peek: true })
    candidates = chain
  } else if (options.siblingRoutes === false) {
    candidates = [requested]
  } else {
    candidates = siblingRoutes(requested, preferredProvider)
    if (candidates.length === 0) candidates = [requested]
  }
  const steps = candidates.map((composite, index) => {
    const route = resolveRoute(composite, {})
    return { order: index + 1, ...route }
  })
  return {
    ok: steps.some(step => step.ok),
    requested,
    strategy: isComboId(requested) ? (COMBO_STRATEGIES.includes(options.strategy) ? options.strategy : 'fallback') : 'sibling-routes',
    steps,
    providerCount: PROVIDERS.length,
    note: steps.some(step => step.ok === false)
      ? 'unresolvable candidates are kept in the plan so the caller sees why they were skipped'
      : null,
  }
}
