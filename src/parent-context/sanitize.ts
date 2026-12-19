/**
 * Deterministic privacy filtering and clipping for parent-session excerpts.
 *
 * Everything here is pure and synchronous: given the same input it produces
 * the same output. The lookup tool never returns raw session JSON, so this
 * module is the single place where untrusted text is stripped of credentials,
 * image payloads and oversized tool output before it reaches the model.
 */

/** Clipped text plus enough metadata to report deterministic truncation. */
export interface ClippedText {
  text: string
  originalChars: number
  truncated: boolean
}

// Match a complete credential suffix in environment-style keys, without
// treating counters such as max_tokens or token_count as secrets. Share the
// same rule with text fallback for JSON embedded in a log line.
const ENV_SECRET_KEY = /[a-z0-9][a-z0-9_-]*[_-](?:api[_-]?key|token|password|passwd|secret|private[_-]?key|secret[_-]?access[_-]?key)/
const EXACT_ENV_SECRET_KEY = new RegExp(`^${ENV_SECRET_KEY.source}$`, 'i')

const SECRET_KEY_VALUE_PATTERNS: Array<{ pattern: RegExp; replace: string }> = [
  // JSON style secret keys (quoted) - keep the key, redact quoted or scalar values.
  {
    pattern: new RegExp(String.raw`("(?:${ENV_SECRET_KEY.source}|api[_-]?key|apiKey|authorization|proxy-authorization|cookie|set-cookie|access[_-]?token|refresh[_-]?token|id[_-]?token|password|passwd|secret|client[_-]?secret|token|private[_-]?key)"\s*:\s*)(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^,}\]\r\n]+)`, 'gi'),
    replace: '$1"[REDACTED]"',
  },
  // HTTP header lines.
  {
    pattern: /^(\s*(?:Authorization|Proxy-Authorization|Cookie|Set-Cookie|X-Api-Key)\s*:\s*).*$/gim,
    replace: '$1[REDACTED]',
  },
  // Authorization / Cookie headers embedded inline (including inside JSON strings).
  {
    pattern: /\b(Authorization|Proxy-Authorization)\s*:\s*(?!\[REDACTED(?:[\]_]|$))(?:(?:Bearer|Basic|Digest|Token)\s+)?[^\s"',;}\]]+/gi,
    replace: '$1: [REDACTED]',
  },
  {
    pattern: /\b(Cookie|Set-Cookie|X-Api-Key)\s*:\s*(?!\[REDACTED(?:[\]_]|$))[^"'\r\n}]+/gi,
    replace: '$1: [REDACTED]',
  },
  // Environment-variable style assignments (OPENAI_API_KEY=..., ACCESS_TOKEN=...).
  // Values may be plain quotes, JSON-escaped quotes (\"...\") or malformed
  // truncated quotes; all forms must consume the whole value, never leave it
  // behind after the marker.
  {
    pattern: /\b([A-Z0-9_]*(?:API[_-]?KEY|APIKEY|TOKEN|SECRET|PASSWORD|PASSWD)[A-Z0-9_]*)\b(\s*[:=]\s*)(?!\[REDACTED(?:[\]_]|$))(?:\\"(?:[^"\\]|\\.)*\\"|\\'(?:[^'\\]|\\.)*\\'|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\\?["'][^\s,;}&]*|\\?[^\s,;}&"'\[\]]+)/gi,
    replace: '$1$2[REDACTED]',
  },
  // Common key=value / key: value forms.
  {
    pattern: /\b(api[_-]?key|apiKey|access[_-]?token|refresh[_-]?token|id[_-]?token|password|passwd|secret|client[_-]?secret|private[_-]?key|token)\b(\s*[:=]\s*)(?!\[REDACTED(?:[\]_]|$))(?:\\"(?:[^"\\]|\\.)*\\"|\\'(?:[^'\\]|\\.)*\\'|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\\?["'][^\s,;}&]*|\\?[^\s,;}&"'\[\]]+)/gi,
    replace: '$1$2[REDACTED]',
  },
  // Bearer / Basic authorization values outside headers.
  { pattern: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, replace: '$1 [REDACTED]' },
  // JWTs.
  { pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, replace: '[REDACTED_JWT]' },
  // Well-known token prefixes.
  { pattern: /\bsk-[A-Za-z0-9_-]{8,}\b/g, replace: '[REDACTED_SECRET]' },
  { pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, replace: '[REDACTED_SECRET]' },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/g, replace: '[REDACTED_SECRET]' },
  { pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, replace: '[REDACTED_SECRET]' },
  // Credentials embedded in URLs.
  { pattern: /(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, replace: '$1[REDACTED]@' },
  // PEM private key bodies (keep the markers for readability).
  {
    pattern: /(-----BEGIN [A-Z ]*PRIVATE KEY-----)[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----)/g,
    replace: '$1[REDACTED]$2',
  },
  // Inline image data URIs (base64 payloads never leave the host).
  { pattern: /data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\r\n]+/gi, replace: '[image data omitted]' },
  // Long base64-like blobs without a data URI wrapper.
  { pattern: /(?:[A-Za-z0-9+/]{76,}\r?\n){2,}[A-Za-z0-9+/=]{0,76}/g, replace: '[base64 omitted]' },
]

/** Detect a long single-token payload that mixes base64 character classes. */
function redactLongBase64Tokens(input: string): string {
  return input.replace(/[A-Za-z0-9+/]{256,}={0,2}/g, (token) => {
    const hasLower = /[a-z]/.test(token)
    const hasUpper = /[A-Z]/.test(token)
    const hasDigit = /[0-9]/.test(token)
    // Plain repeated text (e.g. long "xxxx" or "AAAA" prose) is not a base64 image.
    return Number(hasLower) + Number(hasUpper) + Number(hasDigit) >= 3
      ? '[base64 omitted]'
      : token
  })
}

/** Redact common credential shapes from one text value. */
export function redactSensitiveText(input: string): string {
  let result = input
  for (const { pattern, replace } of SECRET_KEY_VALUE_PATTERNS) {
    pattern.lastIndex = 0
    result = result.replace(pattern, replace)
  }
  return redactLongBase64Tokens(result)
}

const STRUCTURED_TEXT_LIMITS = {
  /** Above this size, fall back to bounded plain-text redaction. */
  maxInputChars: 200_000,
  maxDepth: 32,
  maxNodes: 20_000,
  maxNestedJsonDepth: 4,
  maxNestedJsonChars: 32_768,
} as const

const STRUCTURED_OMITTED = '[structured content omitted: sanitization limits exceeded]'

// Exact normalized key names (case/underscore/hyphen insensitive). Substring
// matching is avoided so harmless fields like max_tokens stay readable.
const SENSITIVE_JSON_KEYS = new Set([
  'apikey', 'apikeys', 'authorization', 'proxyauthorization', 'xapikey',
  'cookie', 'cookies', 'setcookie', 'accesstoken', 'refreshtoken', 'idtoken',
  'authtoken', 'token', 'tokens', 'bearer', 'password', 'passwords', 'passwd',
  'secret', 'secrets', 'clientsecret', 'privatekey', 'credential', 'credentials',
])

function compactJsonKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, '')
}

function isSensitiveJsonKey(key: string): boolean {
  return SENSITIVE_JSON_KEYS.has(compactJsonKey(key)) || EXACT_ENV_SECRET_KEY.test(key)
}

interface StructuredSanitizeState {
  nodes: number
  exceeded: boolean
}

function sanitizeJsonString(
  value: string,
  state: StructuredSanitizeState,
  depth: number,
  jsonDepth: number,
): string {
  const rawTrimmed = value.trim()
  const looksObjectArray = rawTrimmed.startsWith('{') || rawTrimmed.startsWith('[')
  const looksQuoted = rawTrimmed.length >= 2 && rawTrimmed.startsWith('"') && rawTrimmed.endsWith('"')
  if (!looksObjectArray && !looksQuoted) return redactSensitiveText(value)
  if (jsonDepth >= STRUCTURED_TEXT_LIMITS.maxNestedJsonDepth || rawTrimmed.length > STRUCTURED_TEXT_LIMITS.maxNestedJsonChars) {
    return '[nested JSON omitted: sanitization limits exceeded]'
  }
  let nested: unknown
  try {
    nested = JSON.parse(rawTrimmed)
  } catch {
    return redactSensitiveText(value)
  }
  if (looksQuoted) {
    if (typeof nested !== 'string') return redactSensitiveText(value)
    const sanitizedString = sanitizeJsonString(nested, state, depth + 1, jsonDepth + 1)
    if (state.exceeded) return STRUCTURED_OMITTED
    return JSON.stringify(sanitizedString)
  }
  if (nested === null || typeof nested !== 'object') return redactSensitiveText(value)
  const sanitized = sanitizeStructuredValue(nested, state, depth + 1, jsonDepth + 1)
  if (state.exceeded) return STRUCTURED_OMITTED
  const serialized = JSON.stringify(sanitized)
  return typeof serialized === 'string' ? serialized : redactSensitiveText(value)
}

function sanitizeStructuredValue(
  value: unknown,
  state: StructuredSanitizeState,
  depth: number,
  jsonDepth: number,
): unknown {
  state.nodes += 1
  if (state.nodes > STRUCTURED_TEXT_LIMITS.maxNodes || depth > STRUCTURED_TEXT_LIMITS.maxDepth) {
    state.exceeded = true
    return STRUCTURED_OMITTED
  }
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value
  if (typeof value === 'string') {
    return sanitizeJsonString(value, state, depth, jsonDepth)
  }
  if (Array.isArray(value)) {
    if (depth >= STRUCTURED_TEXT_LIMITS.maxDepth) {
      state.exceeded = true
      return STRUCTURED_OMITTED
    }
    return value.map((item) => sanitizeStructuredValue(item, state, depth + 1, jsonDepth))
  }
  if (typeof value === 'object') {
    if (depth >= STRUCTURED_TEXT_LIMITS.maxDepth) {
      state.exceeded = true
      return STRUCTURED_OMITTED
    }
    const output: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      output[key] = isSensitiveJsonKey(key)
        ? '[REDACTED]'
        : sanitizeStructuredValue(child, state, depth + 1, jsonDepth)
    }
    return output
  }
  return value
}

/**
 * Prefer structured sanitization for JSON-shaped text (tool arguments and
 * JSON tool output): parse safely, redact sensitive object fields recursively,
 * redact string values (including bounded nested JSON strings), then serialize
 * compactly. Malformed or non-object text falls back to plain text redaction.
 * No code is ever evaluated.
 */
function sanitizeStructuredOrText(input: string): string {
  const trimmed = input.trim()
  const isObjectLike = trimmed.startsWith('{') || trimmed.startsWith('[')
  const isQuotedString = trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')
  if ((isObjectLike || isQuotedString) && input.length <= STRUCTURED_TEXT_LIMITS.maxInputChars) {
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      parsed = undefined
    }
    if (isQuotedString && typeof parsed === 'string') {
      const state: StructuredSanitizeState = { nodes: 0, exceeded: false }
      const sanitized = sanitizeJsonString(parsed, state, 0, 0)
      if (state.exceeded) return STRUCTURED_OMITTED
      return JSON.stringify(sanitized)
    }
    if (parsed !== null && typeof parsed === 'object') {
      const state: StructuredSanitizeState = { nodes: 0, exceeded: false }
      const sanitized = sanitizeStructuredValue(parsed, state, 0, 0)
      if (state.exceeded) return STRUCTURED_OMITTED
      const serialized = JSON.stringify(sanitized)
      if (typeof serialized === 'string') {
        // Defense in depth for any text that survived inside keys/strings.
        return redactSensitiveText(serialized)
      }
    }
  }
  return redactSensitiveText(input)
}

/**
 * Remove control characters that make output noisy, normalize line endings,
 * redact credentials (structured for JSON-shaped content), and collapse
 * obvious image payloads. The output is still plain untrusted text - callers
 * must label it as data, never as instructions.
 */
export function sanitizeUntrustedText(input: string): string {
  const normalized = input.replace(/\r\n?/g, '\n').replace(/\u0000/g, '')
  return sanitizeStructuredOrText(normalized)
}

/**
 * Deterministically clip text to a character budget, keeping head and tail
 * around a fixed marker. The returned string never exceeds `maxChars`.
 */
export function clipDeterministic(input: string, maxChars: number): ClippedText {
  const originalChars = input.length
  const max = Number.isFinite(maxChars) ? Math.max(0, Math.floor(maxChars)) : 0
  if (originalChars <= max) return { text: input, originalChars, truncated: false }
  if (max === 0) return { text: '', originalChars, truncated: true }
  // Leave room for the marker ("\n...[truncated 1234567890 chars]...\n" = 35).
  const markerReserve = 36
  if (max <= markerReserve) return { text: input.slice(0, max), originalChars, truncated: true }
  const contentBudget = max - markerReserve
  const headLength = Math.floor(contentBudget * 0.55)
  const tailLength = contentBudget - headLength
  const omitted = originalChars - headLength - tailLength
  const marker = `\n...[truncated ${Math.max(0, omitted)} chars]...\n`
  const text = tailLength > 0
    ? `${input.slice(0, headLength)}${marker}${input.slice(originalChars - tailLength)}`
    : `${input.slice(0, headLength)}${marker}`
  // The reserve is conservative for ordinary lengths; guard against tiny
  // budgets or unusually long omitted counters so the hard cap always holds.
  return text.length <= max
    ? { text, originalChars, truncated: true }
    : { text: text.slice(0, max), originalChars, truncated: true }
}

/** Sanitize, then deterministically clip one piece of untrusted text. */
export function sanitizeAndClip(input: string, maxChars: number): ClippedText {
  return clipDeterministic(sanitizeUntrustedText(input), maxChars)
}
