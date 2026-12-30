const errorMessageFields = ['message', 'shortMessage', 'reason', 'data', '_underlyingError', 'error', 'info', 'response', 'errors']

export function getErrorText(e: any, depth = 0): string {
  if (typeof e === 'string') return e
  if (!e || typeof e !== 'object' || depth > 5) return ''
  if (Array.isArray(e)) return e.map((i) => getErrorText(i, depth + 1)).filter(Boolean).join(' ')
  return errorMessageFields
    .map((key) => getErrorText(e[key], depth + 1))
    .filter(Boolean)
    .join(' ')
}

const transportRangeComplaint = [
  /payload too large/i,
  /query (?:timed out|timeout)/i,
  /timeout of \d+ms exceeded/i,
  /gateway time-?out/i,
  /(?:status code|http)\s*(?:413|504)\b/i,
]

const explicitRangeComplaint = [
  /too many results/i,
  /max(?:imum)? results/i,
  /more than \d+ results/i,
  /result set too large/i,
  /response size/i,
  /block ?range/i,
  /range too (?:large|wide|big)/i,
  /must not exceed/i,
  /limited to/i,
  /too many blocks/i,
  /exceeds? the (?:maximum|limit)/i,
  // wordings below are what public rpcs answered in production (2026-12), each one failed an adapter until it was listed
  /blocks? distance/i, // cosmos evm (cronos, injective, nibiru, stable): "maximum [from, to] blocks distance: 10000"
  /ranges? over [\d,]+ blocks/i, // drpc free plan: "ranges over 100 blocks are not supported on free plan"
  /more than [\d,]+ blocks/i, // etherlink: "Cannot request logs over more than 500 blocks"
  /range[ _]exceeded/i, // matchain: "E_LOGS_RANGE_EXCEEDED"
  /exceed(?:s|ed)? max(?:imum)? (?:allowed )?(?:block|range|log|result|response|query|limit)/i, // erpc (tac, pharos): "getLogs request exceeded max allowed range"
  /range exceeds/i, // erpc (pharos): "eth_getLogs range exceeds fallback limit 10000 blocks"
]

const notAboutRange = [
  /unauthor/i,
  /(?:invalid|missing|wrong|bad|no) api ?key/i,
  /api ?key (?:is )?(?:invalid|missing|required|not valid|not found)/i,
  /rate[- ]?limit/i,
  /requests? per (?:second|minute|sec|min)\b/i,
  /too many requests/i,
  // a plain "request limit" is left out: "block range exceeds request limit of 1000 blocks" is about the range
  /throttl|quota|compute units|(?:daily|monthly) (?:request )?limit/i,
  /personal token/i,
  /forbidden/i,
  /authenticate/i,
  /payment required/i,
  /method (?:not|is not) (?:available|supported|found)/i,
  /unsupported method/i,
  /archive (?:requests?|node|mode|data|state) (?:require|not|unavail)/i,
]

export function getErrorEntries(e: any): any[] {
  if (e?.llamaRPCError && Array.isArray(e.errors) && e.errors.length) return e.errors
  return [e]
}

export function isNotAboutRange(text: string): boolean {
  return notAboutRange.some((p) => p.test(text))
}

function isEntryExplicitRangeTooWide(entry: any): boolean {
  const text = getErrorText(entry)
  if (isNotAboutRange(text)) return false
  if (getStructuredSpan(entry) !== undefined) return true
  if (!text) return false
  return explicitRangeComplaint.some((p) => p.test(text))
}

function isEntryRangeTooWide(entry: any): boolean {
  const text = getErrorText(entry)
  if (isNotAboutRange(text)) return false
  if (getStructuredSpan(entry) !== undefined) return true
  if (!text) return false
  return explicitRangeComplaint.some((p) => p.test(text)) || transportRangeComplaint.some((p) => p.test(text))
}

export function isRangeTooWideError(e: any): boolean {
  return getErrorEntries(e).some(isEntryRangeTooWide)
}

const spanHints = [
  /limited to\s+\d[\d,]*\s*-\s*(\d[\d,]*)\s*blocks?/i,
  /maximum allowed(?:\s+number of requested blocks)? is\s+(\d[\d,]*)/i,
  /max(?:imum)?\s+block\s*range\s+(?:is\s+)?(\d[\d,]*)/i,
  /must not exceed\s+(\d[\d,]*)\s*blocks?/i,
  /limited to\s+(\d[\d,]*)\s*blocks?/i,
  /up to\s+(\d[\d,]*)\s*blocks?/i,
  /(\d[\d,]*)\s*blocks?\s+max/i,
  /blocks? distance:?\s*(\d[\d,]*)/i,
  /ranges? over\s+(\d[\d,]*)\s*blocks?/i,
  /more than\s+(\d[\d,]*)\s*blocks?/i,
  /block range greater than\s+(\d[\d,]*)/i,
  /within\s+(\d[\d,]*)\s*blocks?/i,
  /\blimit\s+(\d[\d,]*)\s*blocks?/i,
  /maximum\s+(\d[\d,]*)\s*blocks?/i,
]

const windowHint = /retry with the (?:block )?range\s+(\d+)\s*-\s*(\d+)/i

// erpc puts the cap in the structured part of the error: { data: { details: { requestRange, maxAllowedRange } } }
function getStructuredSpan(entry: any, depth = 0): number | undefined {
  if (!entry || typeof entry !== 'object' || depth > 5) return undefined
  const cap = Number(entry.maxAllowedRange)
  if (Number.isFinite(cap) && cap > 0) return cap
  for (const key of ['error', 'data', 'details', 'info']) {
    const found = getStructuredSpan(entry[key], depth + 1)
    if (found !== undefined) return found
  }
  return undefined
}

function getEntryHintedSpan(entry: any): number | undefined {
  const structured = getStructuredSpan(entry)
  const text = getErrorText(entry)
  if (!text) return structured

  const window = text.match(windowHint)
  if (window) {
    const span = Number(window[2]) - Number(window[1]) + 1
    if (span > 0) return span
  }

  const spans = spanHints
    .map((p) => text.match(p)?.[1])
    .filter(Boolean)
    .map((n) => Number(String(n).replace(/,/g, '')))
    .filter((n) => n > 0)
  if (structured !== undefined) spans.push(structured)
  return spans.length ? Math.min(...spans) : undefined
}

// True when another RPC in a multi-RPC pool explicitly complained about range without stating a cap
// (excluding timeouts/504/413, which don't suggest a wider working RPC). Used by narrowBlockSpan to halve
// down to the hinted cap as a floor instead of jumping straight to a tiny cap like dRPC's 100 blocks.
export function hasUnhintedRangeComplaint(e: any): boolean {
  const entries = getErrorEntries(e)
  if (entries.length <= 1) return false
  return entries.some((entry) => isEntryExplicitRangeTooWide(entry) && getEntryHintedSpan(entry) === undefined)
}

export function getHintedBlockSpan(e: any): number | undefined {
  const entries = getErrorEntries(e)
  const spans: number[] = []
  for (const entry of entries) {
    if (entries.length > 1 && !isEntryRangeTooWide(entry)) continue
    const span = getEntryHintedSpan(entry)
    if (span !== undefined) spans.push(span)
  }
  return spans.length ? Math.max(...spans) : undefined
}
