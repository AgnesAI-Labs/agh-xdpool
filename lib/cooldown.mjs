/**
 * Device-level risk cooldown (upstream business code 4100404), ported from the
 * source package's `src/marvis-cooldown.ts`.
 *
 * The upstream rates "request blocked by risk control" PER DEVICE, not per
 * account: once one account on a machine trips 4100404, switching accounts and
 * resending only lengthens the same window. The rule the source implements, and
 * this module reproduces, is therefore:
 *
 *   - trip 4100404 → the device cools down for 10 minutes, doubling on every
 *     further trip up to a 2 hour ceiling;
 *   - while cooling, NO account sharing that device goes out (the caller gets a
 *     reason instead of a silent account switch);
 *   - for two hours AFTER the window expires the streak is retained, so a fresh
 *     trip continues the doubling instead of restarting at 10 minutes;
 *   - any success clears the backoff, but only when it was issued before the
 *     current cooldown version — a request that was already in flight when the
 *     risk tripped must not clear the cooldown it did not observe (the `epoch`
 *     guard; a timestamp would be ambiguous inside one millisecond).
 *
 * The state lives in an instance, never in the module, so a tool call is a pure
 * replay of the caller's own event list: the same events always produce the same
 * answer, and no process-global state leaks between calls.
 */

/** Cooldown after the first 4100404 trip: 10 minutes. */
export const DEVICE_COOLDOWN_BASE_MS = 10 * 60_000

/** Exponential-backoff ceiling: 2 hours. */
export const DEVICE_COOLDOWN_MAX_MS = 2 * 60 * 60_000

/**
 * How long a streak survives an expired window.
 *
 * Mirrors the source's `prune()`: a risk record is only forgotten once
 * `until + 2h` has passed, so a trip inside those two hours doubles (10m → 20m)
 * rather than resetting to 10 minutes. Past the window with no new trip, the
 * streak is gone.
 */
export const DEVICE_STREAK_RETAIN_MS = DEVICE_COOLDOWN_MAX_MS

/** The upstream business code that means "this device is under risk control". */
export const RISK_BUSINESS_CODE = 4100404

/**
 * The cooldown key for one account.
 *
 * The upstream judges per device, so several accounts on one machine must share
 * a key: the device guid wins, and only an account with no guid at all falls
 * back to its openid — which at worst splits the cooldown per account instead of
 * shutting down unrelated ones.
 */
export function deviceKeyOf(account = {}) {
  const guid = typeof account?.guid === 'string' ? account.guid.trim() : ''
  if (guid !== '') return `guid:${guid.toLowerCase()}`
  const openid = typeof account?.openid === 'string' ? account.openid.trim() : ''
  return openid === '' ? '' : `openid:${openid}`
}

/** Cooldown duration for the `streak`-th consecutive trip: 10m → 20m → … → 2h. */
export function deviceBackoffMs(streak) {
  const rounds = Math.max(1, Math.trunc(streak)) - 1
  // 2^20 is already far past the ceiling; clamp before multiplying so the shift
  // cannot overflow into a fractional/Infinity duration.
  const factor = 2 ** Math.min(rounds, 20)
  return Math.min(DEVICE_COOLDOWN_BASE_MS * factor, DEVICE_COOLDOWN_MAX_MS)
}

export class DeviceCooldownRegistry {
  #entries = new Map()
  #epochSeq = 0

  /**
   * Forget a record whose retention window has passed.
   *
   * Expiry alone only lifts the block: the streak stays visible until
   * `until + DEVICE_STREAK_RETAIN_MS` so a quick re-trip keeps doubling.
   */
  #prune(key, nowMs) {
    const entry = this.#entries.get(key)
    if (entry === undefined) return undefined
    if (entry.until + DEVICE_STREAK_RETAIN_MS <= nowMs) {
      this.#entries.delete(key)
      return undefined
    }
    return entry
  }

  /** Milliseconds left before this device may go out again; 0 when it may. */
  remaining(key, nowMs = Date.now()) {
    if (key === '') return 0
    const entry = this.#prune(key, nowMs)
    if (entry === undefined) return 0
    return entry.until > nowMs ? entry.until - nowMs : 0
  }

  /**
   * The current cooldown version, sampled BEFORE a request is sent.
   *
   * With no record the global sequence is returned: any later trip bumps it, so
   * a late success can never match and can never clear a cooldown it did not
   * observe.
   */
  epoch(key) {
    if (key === '') return 0
    return this.#entries.get(key)?.epoch ?? this.#epochSeq
  }

  /** Record one 4100404 trip and return the duration it just applied. */
  note(key, nowMs = Date.now()) {
    if (key === '') return 0
    const kept = this.#prune(key, nowMs)
    const streak = (kept?.streak ?? 0) + 1
    const duration = deviceBackoffMs(streak)
    this.#epochSeq += 1
    this.#entries.set(key, { until: nowMs + duration, streak, epoch: this.#epochSeq })
    return duration
  }

  /**
   * A successful request: clear this device's backoff.
   *
   * When `epoch` is supplied and no longer matches the record, the success came
   * from a request issued before the current cooldown and is ignored.
   */
  clear(key, epoch) {
    if (key === '') return false
    const entry = this.#entries.get(key)
    if (entry === undefined) return false
    if (epoch !== undefined && entry.epoch !== epoch) return false
    this.#entries.delete(key)
    return true
  }

  /** Consecutive risk trips still visible inside the retention window. */
  streak(key, nowMs = Date.now()) {
    if (key === '') return 0
    this.#prune(key, nowMs)
    return this.#entries.get(key)?.streak ?? 0
  }

  /** Diagnostic snapshot: every device with a record, as the caller would see it. */
  snapshot(nowMs = Date.now()) {
    const rows = []
    for (const key of [...this.#entries.keys()]) {
      this.#prune(key, nowMs)
      const entry = this.#entries.get(key)
      if (entry === undefined) continue
      rows.push({
        deviceKey: key,
        streak: entry.streak,
        until: entry.until,
        remainingMs: entry.until > nowMs ? entry.until - nowMs : 0,
        cooling: entry.until > nowMs,
        epoch: entry.epoch,
      })
    }
    return rows.sort((left, right) => (left.deviceKey < right.deviceKey ? -1 : left.deviceKey > right.deviceKey ? 1 : 0))
  }
}

/**
 * Replay one device's event list and answer what the pool would do.
 *
 * `events` is the caller's own history: `{ type: 'risk' | 'success', at, epoch? }`.
 * A `success` event carries the `epoch` that was sampled before that request
 * went out — omitting it means "this success observed the current state" and
 * always clears, which is what a caller without concurrency does.
 */
export function replayDeviceEvents(events = [], options = {}) {
  const registry = new DeviceCooldownRegistry()
  const now = typeof options.now === 'number' ? options.now : Date.now()
  const sorted = [...events]
    .map((event, index) => ({ ...event, index }))
    .sort((left, right) => (Number(left.at ?? 0) - Number(right.at ?? 0)) || left.index - right.index)
  const timeline = []
  for (const event of sorted) {
    const at = typeof event.at === 'number' ? event.at : now
    if (event.type === 'risk') {
      const duration = registry.note(event.deviceKey, at)
      timeline.push({ type: 'risk', at, deviceKey: event.deviceKey, cooldownMs: duration, until: at + duration })
    } else if (event.type === 'success') {
      const cleared = registry.clear(event.deviceKey, typeof event.epoch === 'number' ? event.epoch : undefined)
      timeline.push({ type: 'success', at, deviceKey: event.deviceKey, cleared, epoch: event.epoch ?? null })
    } else {
      timeline.push({ type: 'ignored', at, deviceKey: event.deviceKey ?? null, reason: 'unknown-event-type' })
    }
  }
  const devices = registry.snapshot(now)
  return { now, timeline, devices }
}
