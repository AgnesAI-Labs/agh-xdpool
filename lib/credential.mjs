/**
 * Credential diagnostics: what a failed status MEANS, and when a refresh failure
 * is a durable verdict instead of a hiccup.
 *
 * Ported from the source package's `src/credential-errors.ts` and the refresh
 * verdict in `src/accounts.ts`. The source's own note is the reason this is a
 * module rather than an inline `throw`: every channel used to report a bare
 * `HTTP 401`, which reads as "the request failed" and sends the user to check
 * their network, when the actual fix was to sign in again. A 401, a 403 and a
 * 429 each need a different action, and everything else must stay unclassified
 * so a genuinely unexpected status still reads as what it is.
 *
 * The second half is the durable part: a revoked refresh token must park an
 * account until the next sign-in, while a DNS blip must not — marking a healthy
 * account dead over a timeout takes it out of rotation for as long as the mark
 * lasts. The source therefore records a SHA-256 DIGEST of the revoked token
 * (never the token) and compares it with the token the account carries now, so
 * the mark clears itself the moment a new sign-in brings a different token.
 *
 * Nothing here performs I/O and nothing returns a credential value.
 */
import { createHash } from 'node:crypto'

/**
 * Failures that say NOTHING about the credential.
 *
 * A DNS blip, a timeout, a 429 or a 5xx must never be recorded as a durable
 * verdict: the verdict survives restarts, so a hiccup would park a healthy
 * account until the user signed in again.
 */
export const TRANSIENT_FAILURE_PATTERN = /fetch failed|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|socket hang up|aborted|timeout|\bHTTP (?:429|5\d\d)\b/iu

/** The upstream business code that means "the refresh token failed". */
export const REFRESH_TOKEN_FAILED_CODE = 12153

/** Longest slice of a vendor body kept in a sentence. */
const BODY_SLICE = 200

/** What a status means for a credential, or undefined when it means nothing special. */
export function credentialMessage(status, channel) {
  const name = typeof channel === 'string' && channel.trim() !== '' ? channel.trim() : '上游'
  if (status === 401) return `${name} 的登录态已失效，请重新登录一次`
  if (status === 403) return `${name} 拒绝了这个凭据（可能权限不足或被风控），请重新登录或换一个账号`
  if (status === 429) return `${name} 触发了限流，稍等一会儿再试`
  return undefined
}

/**
 * Turn a failed response into a sentence.
 *
 * `body` is whatever text the vendor returned; when it carries something
 * readable the sentence keeps it, because a vendor's own words are often more
 * specific than anything generic.
 */
export function explainFailure(input = {}) {
  const status = Number(input.status)
  const channel = input.channel
  const known = credentialMessage(status, channel)
  const detail = input.body === undefined || input.body === null ? '' : String(input.body).trim().slice(0, BODY_SLICE)
  if (known !== undefined) return detail === '' ? known : `${known}（上游：${detail}）`
  return detail === '' ? `HTTP ${String(status)}` : `HTTP ${String(status)}：${detail}`
}

/**
 * Digest of a refresh token the upstream said it had revoked.
 *
 * Salted with a fixed prefix so a digest can never be confused with one taken
 * for another purpose (the account id in the source is a sha256 of the billing
 * identity). Only the digest is ever stored or reported.
 */
export function refreshTokenDigest(token) {
  const value = typeof token === 'string' ? token : ''
  return createHash('sha256').update(`workbuddy-refresh\0${value}`).digest('hex')
}

/**
 * Does a REFRESH failure prove the refresh token itself is gone?
 *
 * Deliberately narrow: business code `12153` ("refresh token failed"), a body
 * saying `invalid_grant`, or HTTP 401 together with `refresh token revoked`.
 * `invalid_token` is EXCLUDED on purpose — the upstream uses it for an expired
 * ACCESS token, which one refresh fixes; treating it as terminal would park an
 * account that a single refresh revives. A bare 401/403, a 5xx, a 429, a
 * timeout and the network's own errors are not verdicts either.
 *
 * Returns the evidence that decided it, because a caller that logs a durable
 * verdict should log why.
 */
export function refreshTokenRevoked(error) {
  const message = error instanceof Error
    ? error.message
    : typeof error === 'string'
      ? error
      : String(error?.message ?? JSON.stringify(error ?? ''))
  const text = String(message ?? '')
  if (TRANSIENT_FAILURE_PATTERN.test(text)) {
    return { revoked: false, reason: 'transient-failure', evidence: text.slice(0, BODY_SLICE) }
  }
  const record = typeof error === 'object' && error !== null ? error : {}
  const businessCode = typeof record.businessCode === 'number' ? record.businessCode : undefined
  const httpStatus = typeof record.httpStatus === 'number' ? record.httpStatus : undefined
  // The business code is tested structurally first: `12153` is a field, and the
  // formatted message carries only `msg`, which the gateway does not have to
  // repeat the number in.
  if (businessCode === REFRESH_TOKEN_FAILED_CODE) {
    return { revoked: true, reason: 'business-code', evidence: String(businessCode) }
  }
  if (/invalid_grant/iu.test(text)) {
    return { revoked: true, reason: 'invalid-grant', evidence: text.slice(0, BODY_SLICE) }
  }
  if (httpStatus === 401 && /refresh token revoked/iu.test(text)) {
    return { revoked: true, reason: 'revoked-401', evidence: text.slice(0, BODY_SLICE) }
  }
  // Fallbacks for errors that never went through the envelope (a bare 401 from a
  // proxy, an error rebuilt from a log line).
  if (/(?:^|\D)12153(?!\d)/u.test(text)) {
    return { revoked: true, reason: 'business-code-in-message', evidence: text.slice(0, BODY_SLICE) }
  }
  const status = /\(http (\d{3})\)/u.exec(text)
  if (status?.[1] === '401' && /refresh token revoked/iu.test(text)) {
    return { revoked: true, reason: 'revoked-401-in-message', evidence: text.slice(0, BODY_SLICE) }
  }
  return { revoked: false, reason: 'no-durable-verdict', evidence: text.slice(0, BODY_SLICE) }
}

/**
 * Is this account's CURRENT refresh token the one already known revoked?
 *
 * Comparison is by digest of the credential's own token, which is what makes the
 * mark self-clearing: a new sign-in brings a different token, the digests stop
 * matching, and the account is eligible again without anyone having to remember
 * to clear it.
 */
export function refreshMarkStillCurrent(account = {}) {
  const digest = account.revokedRefreshSha256
  const token = account.credential?.refreshToken
  if (typeof digest !== 'string' || digest === '') return { marked: false, current: false }
  if (typeof token !== 'string' || token === '') return { marked: true, current: false }
  return { marked: true, current: digest === refreshTokenDigest(token) }
}

/** Actions the caller can take, in the order the source ranks them. */
export const CREDENTIAL_ACTIONS = Object.freeze(['sign-in-again', 'switch-account', 'retry-later', 'retry', 'report'])

/**
 * One failure → one action.
 *
 * `status` is the HTTP status when there was a response; `error` is the thrown
 * value when there was not. A durable refresh verdict outranks the status
 * reading, because "sign in again" is the only thing that clears it and
 * retrying a revoked token is what gets a whole sign-in chain revoked.
 */
export function diagnoseCredential(input = {}) {
  const channel = typeof input.channel === 'string' ? input.channel : '上游'
  const status = input.status === undefined || input.status === null ? undefined : Number(input.status)
  const bodyText = input.body === undefined || input.body === null ? '' : String(input.body)
  // A response-side failure carries its evidence in the body; the source reads it
  // from a rebuilt error, so the same reading applies here. Without this a 401
  // whose body says "refresh token revoked" would look like a plain 401 and lose
  // the durable verdict that stops a revoked refresh token being replayed.
  const error = input.error === undefined || input.error === null
    ? (bodyText.trim() === '' ? undefined : { message: bodyText, httpStatus: status })
    : input.error
  const verdict = error === undefined
    ? { revoked: false, reason: 'no-error-supplied', evidence: '' }
    : refreshTokenRevoked(error)
  let action
  let retryable = false
  if (verdict.revoked) {
    action = 'sign-in-again'
  } else if (status === 401) {
    action = 'sign-in-again'
  } else if (status === 403) {
    action = 'switch-account'
  } else if (status === 429) {
    action = 'retry-later'
    retryable = true
  } else if (status !== undefined && (status === 408 || status >= 500)) {
    action = 'retry'
    retryable = true
  } else if (status === undefined && error !== undefined && error !== null) {
    action = TRANSIENT_FAILURE_PATTERN.test(String(error?.message ?? error)) ? 'retry' : 'report'
    retryable = action === 'retry'
  } else {
    action = 'report'
  }
  return {
    channel,
    status: status ?? null,
    action,
    retryable,
    durable: verdict.revoked,
    verdict: verdict.reason,
    message: status === undefined || Number.isNaN(status)
      ? (error === undefined || error === null ? '没有可判定的失败信息' : String(error?.message ?? error).slice(0, BODY_SLICE))
      : explainFailure({ status, channel, body: input.body }),
    evidence: verdict.evidence,
    note: verdict.revoked
      ? '这条失败是终态：重放被撤销的刷新令牌会让整条登录链被撤销，必须先重新登录。'
      : '仅凭这条失败不足以判定凭据失效；按 action 处理，不要把临时故障记成终态。',
  }
}
