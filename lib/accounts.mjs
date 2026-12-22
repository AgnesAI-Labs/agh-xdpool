/**
 * Account pool scheduling: how the pool chooses which signed-in account serves
 * the next request, ported from the source package's `src/accounts.ts`.
 *
 * Pure functions over CALLER-SUPPLIED account state. This module never scans a
 * desktop sign-in directory, never refreshes a token and never writes a state
 * file: the AGH host has no WorkBuddy credential store, and pretending to read
 * one would produce plausible-but-wrong answers. The caller supplies what it
 * knows (cooldown, region, credit balance, reserve, expiry reading) and gets the
 * same decision the pool would make.
 */

/** How the pool chooses which account serves the next request. */
export const ACCOUNT_DISTRIBUTIONS = Object.freeze(['priority', 'round-robin', 'balanced', 'sticky', 'expiry'])

/** Idle bonus per hour an account has been unused. */
const IDLE_WEIGHT_PER_HOUR = 0.5
/** Ceiling for the idle bonus, so an idle account cannot dominate forever. */
const IDLE_WEIGHT_MAX = 5

/**
 * Weight one account by how long it has been idle.
 *
 * The base of 1 keeps every eligible account in play; `lastUsedAt === undefined`
 * means "never used in this process" and earns the full bonus, so a fresh pool
 * spreads its first requests instead of always picking the first entry.
 */
export function idleWeight(lastUsedAt, now) {
  if (lastUsedAt === undefined) return 1 + IDLE_WEIGHT_MAX
  const hours = (now - lastUsedAt) / 3_600_000
  const idle = Math.min(Math.max(hours, 0) * IDLE_WEIGHT_PER_HOUR, IDLE_WEIGHT_MAX)
  return 1 + idle
}

/**
 * Slice the pool into the bands the source's `rankedPool` produces.
 *
 * `ready` can serve now; `limited` is cooling for the requested model; `resting`
 * has a rejected credential; `reserve` sits at or below its balance floor;
 * `disabled` and `out-of-region` are user choices, not runtime state. Only
 * `ready` is offered to a strategy while it is non-empty — a cooling account is
 * never chosen while a healthy one exists.
 */
export function rankedPool(accounts, options = {}) {
  const now = typeof options.now === 'number' ? options.now : Date.now()
  const modelId = options.modelId
  const region = options.region
  const bands = { ready: [], limited: [], resting: [], reserve: [], disabled: [], outOfRegion: [] }
  for (const account of accounts) {
    if (account.disabled === true) { bands.disabled.push(account); continue }
    if (region !== undefined && account.region !== undefined && account.region !== region) {
      bands.outOfRegion.push(account)
      continue
    }
    if (account.credentialDead === true) { bands.resting.push(account); continue }
    const reserve = typeof account.reserve === 'number' ? account.reserve : 0
    const balance = typeof account.creditBalance === 'number' ? account.creditBalance : undefined
    if (reserve > 0 && balance !== undefined && balance <= reserve) { bands.reserve.push(account); continue }
    const cooling = cooldownUntilOf(account, modelId)
    if (cooling !== undefined && cooling > now) { bands.limited.push(account); continue }
    bands.ready.push(account)
  }
  return bands
}

/** When an account is cooling for one model, or undefined. */
function cooldownUntilOf(account, modelId) {
  const cooldowns = account.cooldowns
  if (cooldowns === undefined || cooldowns === null) return undefined
  if (typeof cooldowns === 'number') return cooldowns
  if (modelId === undefined) return undefined
  const value = cooldowns[modelId]
  return typeof value === 'number' ? value : undefined
}

/** Priority mode: weighted random over the eligible accounts. */
export function pickByWeight(pool, options = {}) {
  if (pool.length === 0) return undefined
  if (pool.length === 1) return pool[0]
  const now = typeof options.now === 'number' ? options.now : Date.now()
  const random = typeof options.random === 'function' ? options.random : Math.random
  const weights = pool.map(account => idleWeight(account.lastUsedAt, now))
  const total = weights.reduce((sum, weight) => sum + weight, 0)
  if (!Number.isFinite(total) || total <= 0) return pool[0]
  let roll = random() * total
  for (let index = 0; index < pool.length; index += 1) {
    roll -= weights[index] ?? 0
    if (roll < 0) return pool[index]
  }
  return pool[pool.length - 1]
}

/** round-robin / sticky-new-conversation: walk the cursor. */
export function pickRoundRobin(pool, cursor = 0) {
  if (pool.length === 0) return undefined
  const index = ((Math.trunc(cursor) % pool.length) + pool.length) % pool.length
  return pool[index]
}

/**
 * `expiry` mode: the account whose one-off credit packs die soonest.
 *
 * An account with no trusted reading sorts LAST, because "we have not looked"
 * must never outrank a real deadline. When any account in the ready band lacks a
 * reading, the source deliberately falls back to pool order instead of picking
 * the earliest of the accounts that happen to have answered — a plausible wrong
 * pick spends the wrong credits. Set `strict: true` to reproduce that fallback.
 */
export function pickByExpiry(pool, options = {}) {
  if (pool.length === 0) return undefined
  const now = typeof options.now === 'number' ? options.now : Date.now()
  const ttl = typeof options.expiryReadingTtlMs === 'number' ? options.expiryReadingTtlMs : 3_600_000
  let best
  let bestAt = Number.POSITIVE_INFINITY
  let unread = 0
  for (const account of pool) {
    const at = account.expiresAt
    const readAt = account.expiryReadAt
    const trusted = typeof at === 'number' && (readAt === undefined || now - readAt <= ttl)
    if (!trusted) { unread += 1; continue }
    if (at < bestAt) { best = account; bestAt = at }
  }
  if (options.strict === true && unread > 0) return pool[0]
  return best ?? pool[0]
}

/**
 * Choose the account to serve one request.
 *
 * Mirrors the source's `acquire` order of precedence on a single, already-ranked
 * pool: explicit pin, then sticky binding, then the distribution strategy, and
 * always inside the `ready` band. Returns the pick plus the cursor the caller
 * should persist for the next call.
 */
export function pickAccount(accounts, options = {}) {
  const distribution = ACCOUNT_DISTRIBUTIONS.includes(options.distribution) ? options.distribution : 'priority'
  const bands = rankedPool(accounts, options)
  const ready = bands.ready
  if (ready.length === 0) {
    return {
      account: null,
      distribution,
      reason: unavailableReason(bands),
      bands: bandCounts(bands),
    }
  }
  const preferredId = options.preferredAccountId
  if (typeof preferredId === 'string' && preferredId !== '') {
    const pinned = ready.find(account => account.id === preferredId)
    if (pinned !== undefined) {
      return { account: pinned, distribution, reason: 'preferred', bands: bandCounts(bands) }
    }
  }
  if (distribution === 'sticky') {
    const key = options.conversationKey
    const bindings = options.bindings ?? {}
    const boundId = typeof key === 'string' && key !== '' ? bindings[key] : undefined
    if (typeof boundId === 'string') {
      const bound = ready.find(account => account.id === boundId)
      if (bound !== undefined) {
        return { account: bound, distribution, reason: 'sticky-binding', bands: bandCounts(bands) }
      }
    }
  }
  const cursor = typeof options.cursor === 'number' ? options.cursor : 0
  let account
  let reason
  if (distribution === 'round-robin' || distribution === 'sticky') {
    account = pickRoundRobin(ready, cursor)
    reason = distribution === 'sticky' ? 'sticky-new-conversation' : 'round-robin'
  } else if (distribution === 'balanced') {
    account = pickByWeight(ready, options)
    reason = 'balanced'
  } else if (distribution === 'expiry') {
    account = pickByExpiry(ready, options)
    reason = 'expiry'
  } else {
    account = ready[0]
    reason = 'priority'
  }
  const index = account === undefined ? -1 : ready.indexOf(account)
  return {
    account: account ?? null,
    distribution,
    reason,
    bands: bandCounts(bands),
    nextCursor: ready.length === 0 ? cursor : (index + 1) % ready.length,
  }
}

/** Why an empty pool is empty, in the order the pool itself answers. */
export function unavailableReason(bands) {
  if (bands.ready.length > 0) return 'ready'
  if (bands.limited.length > 0) return 'cooling'
  if (bands.resting.length > 0) return 'session_dead'
  if (bands.reserve.length > 0) return 'reserve'
  if (bands.disabled.length > 0) return 'disabled'
  return 'empty'
}

function bandCounts(bands) {
  return {
    ready: bands.ready.length,
    limited: bands.limited.length,
    resting: bands.resting.length,
    reserve: bands.reserve.length,
    disabled: bands.disabled.length,
    outOfRegion: bands.outOfRegion.length,
  }
}

/** Validate the caller-supplied account list, returning a readable message. */
export function validateAccounts(accounts) {
  if (!Array.isArray(accounts)) return 'accounts must be an array'
  const seen = new Set()
  for (const [index, account] of accounts.entries()) {
    if (account === null || typeof account !== 'object' || Array.isArray(account)) {
      return `accounts[${index}] must be an object`
    }
    if (typeof account.id !== 'string' || account.id.trim() === '') {
      return `accounts[${index}].id must be a non-empty string`
    }
    if (seen.has(account.id)) return `accounts[${index}].id "${account.id}" is duplicated`
    seen.add(account.id)
  }
  return null
}
