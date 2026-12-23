/**
 * Balance client for bitcoin-like UTXO chains via public explorer APIs
 * (esplora/blockstream, mempool.space, blockbook, blockcypher, tatum, insight,
 * whatsonchain, blockchair, haskoin, kaspa REST, mvcapi, zecblock).
 *
 * Replaces the chain access parts of:
 *   - DefiLlama-Adapters  projects/helper/chain/bitcoin.js (getBalanceNow,
 *     getBalance(addr, timestamp), getCachedBitcoinBalances / cachedBTCBalCall,
 *     blockchain.info multiaddr batching)
 *   - DefiLlama-Adapters  projects/helper/chain/litecoin.js, doge.js, dash.js,
 *     bsv.js, zcash.js, kaspa.js, mvc.js, bitcoincash.js (per-chain getBalance)
 *   - defillama-server    coins/src/adapters/other/others2.ts getBtcBalanceSats
 *     (blockstream -> mempool.space failover)
 *
 * TVL coupling (sumTokens, Balances, getUniqueAddresses) is intentionally left
 * out; every balance is returned in base units (satoshis, litoshis, zatoshi,
 * sompi, ...) as a decimal string.
 *
 * Explorer base urls are overridable per chain with `<CHAIN>_EXPLORER_API`
 * (comma separated fallbacks, also `SDK_` / `LLAMA_SDK_` prefixed). Known hosts
 * pick their dialect automatically; unknown hosts use `<CHAIN>_EXPLORER_PROVIDER`
 * (one of the provider kinds below) and otherwise the chain's default dialect.
 *
 * Chains not listed in `CHAINS` can be enabled purely through env: setting
 * `<CHAIN>_EXPLORER_API` (or `<CHAIN>_WHITELISTED_RPC`) makes `isUtxoChain`
 * accept the chain, with `<CHAIN>_DECIMALS` (default 8), `<CHAIN>_EXPLORER_PROVIDER`
 * (default esplora) and `<CHAIN>_RPC_CONCURRENCY` (default 5) completing the config.
 *
 * Usage: `sdk.chains.utxo.getBalance({ chain: 'bitcoin', address: 'bc1q...' })`
 */
import { debugLog } from "../util/debugLog";
import { getEnvValue, getWhitelistedRPCs } from "../util/env";
import { getEndpoints as resolveEndpoints, getLimiter, httpGet, httpPost, runInChunks, sliceIntoChunks, sleep, toEndpointList, } from "./rpc";

// ---------------------------------------------------------------------------
// config
// ---------------------------------------------------------------------------

export type ProviderKind = 'esplora' | 'blockbook' | 'blockcypher' | 'tatum' | 'insight' | 'whatsonchain' | 'blockchair' | 'haskoin' | 'kaspa' | 'mvc' | 'zecblock'

export interface UtxoChainConfig {
  decimals: number
  /** explorer base urls in fallback order, overridable with `<CHAIN>_EXPLORER_API` */
  endpoints: string[]
  /** max parallel explorer requests, overridable with `<CHAIN>_RPC_CONCURRENCY` */
  concurrency: number
  /** pause before every request (free-tier rate limits), applied inside the limiter */
  sleepMs?: number
  /** dialect for endpoints whose host is not recognised, overridable with `<CHAIN>_EXPLORER_PROVIDER` */
  provider?: ProviderKind
}

export const CHAINS: Record<string, UtxoChainConfig> = {
  bitcoin: {
    decimals: 8,
    endpoints: ['https://blockstream.info/api', 'https://mempool.space/api', 'https://rpc.ankr.com/http/btc_blockbook/api/v2'],
    concurrency: 5,
  },
  bitcoincash: {
    decimals: 8,
    // haskoin (also mirrored by blockchain.com) takes cashaddr with or without the
    // `bitcoincash:` prefix as well as legacy base58 addresses
    endpoints: ['https://api.haskoin.com/bch', 'https://api.blockchain.info/haskoin-store/bch', 'https://api.tatum.io/v3/bcash', 'https://api.blockchair.com/bitcoin-cash'],
    concurrency: 5,
  },
  litecoin: {
    decimals: 8,
    endpoints: ['https://litecoinspace.org/api', 'https://api.blockchair.com/litecoin'],
    concurrency: 5,
  },
  doge: {
    decimals: 8,
    // blockcypher free tier: ~3 req/s, 100 req/h per IP
    endpoints: ['https://api.blockcypher.com/v1/doge/main', 'https://api.tatum.io/v3/dogecoin', 'https://api.blockchair.com/dogecoin'],
    concurrency: 1,
    sleepMs: 2000,
  },
  dash: {
    decimals: 8,
    endpoints: ['https://insight.dash.org/insight-api', 'https://api.blockchair.com/dash'],
    concurrency: 5,
  },
  bsv: {
    decimals: 8,
    // whatsonchain throttles aggressively and answers with a body missing `confirmed`; bitails serves the same `/address/<a>/balance` shape
    endpoints: ['https://api.whatsonchain.com/v1/bsv/main', 'https://api.bitails.io'],
    concurrency: 1,
  },
  zcash: {
    decimals: 8,
    // blockchair free tier: ~30 req/min per IP; zelcore blockbook is unthrottled; nownodes needs NOWNODES_API_KEY.
    // zecblock is keyless, 600 req/min shared by all keyless clients; also serves getBitcoinBalanceAt for zcash.
    // Dead or gated as of 2026-10: zcha.in, zcashblockexplorer.com, zcashnetwork.info, zcashexplorer.app (403),
    // trezor blockbooks (cloudflare), ankr zec_blockbook (plan-gated), cryptoid (no zec), tatum (no zec), 3xpl (token)
    endpoints: ['https://api.blockchair.com/zcash', 'https://blockbook.zec.zelcore.io/api/v2', 'https://api.zecblock.com/v1', 'https://zecbook.nownodes.io/api/v2'],
    concurrency: 1,
    sleepMs: 5000,
  },
  kaspa: {
    decimals: 8,
    endpoints: ['https://api.kaspa.org'],
    concurrency: 5,
  },
  mvc: {
    decimals: 8,
    endpoints: ['https://mainnet.mvcapi.com'],
    concurrency: 5,
  },
}

/** Built-in chains; env-defined chains (see `getChainConfig`) are not listed here. */
export const utxoChains: string[] = Object.keys(CHAINS)

export const PROVIDER_KINDS: ProviderKind[] = ['esplora', 'blockbook', 'blockcypher', 'tatum', 'insight', 'whatsonchain', 'blockchair', 'haskoin', 'kaspa', 'mvc', 'zecblock']
const ENV_CHAIN_DEFAULT_DECIMALS = 8
const ENV_CHAIN_DEFAULT_CONCURRENCY = 5

/** mempool.space base url, used for the timestamp -> block lookup (`BITCOIN_MEMPOOL_API`). */
export const DEFAULT_MEMPOOL_API = 'https://mempool.space/api'
/** blockchain.info multiaddr endpoint for bulk bitcoin balances (`BITCOIN_MULTIADDR_API`). */
export const DEFAULT_MULTIADDR_API = 'https://blockchain.info/multiaddr'
/** blockchain.info multiaddr accepts ~100 addresses per call */
export const MULTIADDR_CHUNK_SIZE = 100
/** pause between multiaddr chunks (blockchain.info rate limit), as in the adapters helper */
export const MULTIADDR_SLEEP_MS = 10_000
/** bitcoin cache api accepts up to 700 addresses per call */
export const CACHE_API_CHUNK_SIZE = 700

const DEFAULT_CHAIN = 'bitcoin'
/** UTXO snapshots newer than this are read from `/utxo`, older ones by replaying `/txs` */
const RECENT_WINDOW_SECONDS = 30 * 60

/** True for built-in chains and for chains enabled through env (`<CHAIN>_EXPLORER_API` / `<CHAIN>_WHITELISTED_RPC`). */
export function isUtxoChain(chain: any): boolean {
  if (typeof chain !== 'string') return false
  if (Object.prototype.hasOwnProperty.call(CHAINS, chain)) return true
  return getEnvChainConfig(chain) !== undefined
}

function parseProviderKind(value: string | undefined, chain: string): ProviderKind | undefined {
  if (!value) return undefined
  const kind = value.trim().toLowerCase() as ProviderKind
  if (!PROVIDER_KINDS.includes(kind)) throw new Error(`utxo: unknown provider "${value}" for ${chain} (${chain.toUpperCase()}_EXPLORER_PROVIDER), expected one of ${PROVIDER_KINDS.join(', ')}`)
  return kind
}

/**
 * Config for a chain that is not in `CHAINS`, built from env: `<CHAIN>_EXPLORER_API`
 * (or `<CHAIN>_WHITELISTED_RPC`) enables it, `<CHAIN>_DECIMALS` defaults to 8 and
 * `<CHAIN>_EXPLORER_PROVIDER` picks the dialect for unrecognised hosts (default esplora).
 */
function getEnvChainConfig(chain: string): UtxoChainConfig | undefined {
  if (!/^[a-z0-9_-]+$/i.test(chain)) return undefined
  const key = chain.toUpperCase()
  const endpoints = toEndpointList(getEnvValue(`${key}_EXPLORER_API`))
  if (!endpoints.length && !toEndpointList(getWhitelistedRPCs(key)).length) return undefined
  const decimals = getEnvValue(`${key}_DECIMALS`)
  if (decimals !== undefined && !/^\d+$/.test(decimals.trim())) throw new Error(`utxo: invalid ${key}_DECIMALS "${decimals}"`)
  return {
    decimals: decimals === undefined ? ENV_CHAIN_DEFAULT_DECIMALS : +decimals,
    // env endpoints are picked up by resolveEndpoints, keep defaults empty so they are not listed twice
    endpoints: [],
    concurrency: ENV_CHAIN_DEFAULT_CONCURRENCY,
    provider: parseProviderKind(getEnvValue(`${key}_EXPLORER_PROVIDER`), chain) ?? 'esplora',
  }
}

/** Resolved config for `chain`: `CHAINS[chain]` or the env-defined config. Throws for unknown chains. */
export function getChainConfig(chain: string): UtxoChainConfig {
  const config = CHAINS[chain] ?? getEnvChainConfig(chain)
  if (!config) throw new Error(`utxo: unsupported chain "${chain}" (known: ${utxoChains.join(', ')}; set ${String(chain).toUpperCase()}_EXPLORER_API to add it)`)
  return config
}

const getConfig = getChainConfig

/** Explorer base urls for `chain`: env `<CHAIN>_EXPLORER_API` wins, then `CHAINS[chain].endpoints`. */
export function getEndpoints({ chain = DEFAULT_CHAIN }: { chain?: string } = {}): string[] {
  const config = getConfig(chain)
  return resolveEndpoints(chain, config.endpoints, { envKey: `${chain.toUpperCase()}_EXPLORER_API` })
}

function limiter(chain: string) {
  return getLimiter(chain.toUpperCase(), getConfig(chain).concurrency)
}

/** Run `fn` under the chain limiter, honouring the chain's `sleepMs` pause. */
async function throttled<T>(chain: string, fn: () => Promise<T>): Promise<T> {
  const { sleepMs } = getConfig(chain)
  return limiter(chain)(async () => {
    if (sleepMs) await sleep(sleepMs)
    return fn()
  })
}

// ---------------------------------------------------------------------------
// types
// ---------------------------------------------------------------------------

export type NumLike = string | number | bigint

export interface AddressStats {
  address?: string
  /** confirmed balance in base units */
  confirmed: string
  /** mempool (unconfirmed) delta in base units, may be negative */
  unconfirmed: string
  /** confirmed + unconfirmed */
  total: string
  /** confirmed tx count */
  txCount: number
}

export interface Utxo {
  txid: string
  vout: number
  /** value in base units */
  value: string
  status: { confirmed: boolean, block_height?: number, block_hash?: string, block_time?: number }
}

export interface BlockInfo {
  /** block height */
  number: number
  /** unix timestamp in seconds */
  timestamp: number
  hash: string
}

// ---------------------------------------------------------------------------
// pure helpers
// ---------------------------------------------------------------------------

const BECH32_RE = /^(bc1[ac-hj-np-z02-9]{25,87}|BC1[AC-HJ-NP-Z02-9]{25,87})$/
const BASE58_RE = /^[13][1-9A-HJ-NP-Za-km-z]{25,34}$/

/**
 * Basic shape check for a bitcoin mainnet address: bech32 / bech32m (`bc1...`,
 * single case) or base58 P2PKH / P2SH (`1...` / `3...`). No checksum validation.
 */
export function isBitcoinAddress(str: any): boolean {
  if (typeof str !== 'string') return false
  return BECH32_RE.test(str) || BASE58_RE.test(str)
}

/** Coerce integer-like values (decimal / bigint / integer number / integer string) to BigInt. */
export function toBigInt(value: NumLike | null | undefined): bigint {
  if (value === null || value === undefined || value === '') return BigInt(0)
  if (typeof value === 'bigint') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`utxo.toBigInt: not a finite number: ${value}`)
    return BigInt(Math.trunc(value))
  }
  const s = String(value).trim()
  if (/^-?\d+$/.test(s)) return BigInt(s)
  if (/^-?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(s)) {
    const n = Number(s)
    if (!Number.isFinite(n)) throw new Error(`utxo.toBigInt: cannot parse ${s}`)
    return BigInt(Math.trunc(n))
  }
  throw new Error(`utxo.toBigInt: cannot parse ${s}`)
}

/**
 * Whole-coin amount (`'1.5'`, `1.5`, `'2e-3'`) -> base units as a decimal string,
 * using string arithmetic so 8-decimal values never go through float rounding.
 * Extra fractional digits are truncated.
 */
export function toBaseUnits(value: NumLike, decimals: number): string {
  if (typeof value === 'bigint') return (value * BigInt(10) ** BigInt(decimals)).toString()
  let s = String(value).trim()
  if (s === '') return '0'
  if (/e/i.test(s)) {
    const n = Number(s)
    if (!Number.isFinite(n)) throw new Error(`utxo.toBaseUnits: cannot parse ${value}`)
    s = n.toFixed(Math.min(decimals, 100))
  }
  const match = /^(-)?(\d*)(?:\.(\d*))?$/.exec(s)
  if (!match || (match[2] === '' && (match[3] === undefined || match[3] === ''))) throw new Error(`utxo.toBaseUnits: cannot parse ${value}`)
  const sign = match[1] ? '-' : ''
  const whole = match[2] || '0'
  const fraction = (match[3] || '').slice(0, decimals).padEnd(decimals, '0')
  const raw = BigInt(whole + fraction)
  if (raw === BigInt(0)) return '0'
  return sign + raw.toString()
}

/** Base units -> whole coins as a JS number (`fromBaseUnits('150000000', 8) === 1.5`). */
export function fromBaseUnits(raw: NumLike, decimals: number): number {
  return Number(toBigInt(raw)) / 10 ** decimals
}

/**
 * Parse an esplora `/address/{addr}` response (blockstream, mempool.space,
 * litecoinspace) into base-unit strings. `confirmed` is `chain_stats.funded - spent`,
 * matching the adapters' getBalanceNow and the coins server getBtcBalanceSats.
 */
export function parseBlockstreamAddressStats(json: any): AddressStats {
  const chainStats = json?.chain_stats
  if (!chainStats || chainStats.funded_txo_sum === undefined || chainStats.spent_txo_sum === undefined)
    throw new Error('utxo: malformed esplora address response (missing chain_stats)')
  const mempoolStats = json.mempool_stats ?? {}
  const confirmed = toBigInt(chainStats.funded_txo_sum) - toBigInt(chainStats.spent_txo_sum)
  const unconfirmed = toBigInt(mempoolStats.funded_txo_sum ?? 0) - toBigInt(mempoolStats.spent_txo_sum ?? 0)
  return {
    address: json.address,
    confirmed: confirmed.toString(),
    unconfirmed: unconfirmed.toString(),
    total: (confirmed + unconfirmed).toString(),
    txCount: Number(chainStats.tx_count ?? 0),
  }
}

/**
 * Confirmed balance in base units from any of the supported explorer dialects.
 * Shape detection is ordered so ambiguous `balance` fields (coins vs base units)
 * are only reached for providers that report base units (blockbook v2, kaspa).
 */
export function parseBalanceResponse(json: any, { address, decimals }: { address: string, decimals: number }): string {
  if (json === null || json === undefined || typeof json !== 'object') throw new Error('utxo: empty balance response')
  // esplora: blockstream / mempool.space / litecoinspace
  if (json.chain_stats) return parseBlockstreamAddressStats(json).confirmed
  // blockcypher (`final_balance` includes unconfirmed, `balance` is confirmed only)
  if (json.final_balance !== undefined) return toBigInt(json.balance ?? json.final_balance).toString()
  // insight (dash): `balance` is in coins, `balanceSat` in base units
  if (json.balanceSat !== undefined) return toBigInt(json.balanceSat).toString()
  // whatsonchain (bsv) / mvcapi / haskoin (bitcoincash): `{ confirmed, unconfirmed }` in base units
  if (json.confirmed !== undefined) {
    if (typeof json.confirmed !== 'number' && typeof json.confirmed !== 'string') throw new Error(`utxo: unexpected balance response for ${address}`)
    return toBigInt(json.confirmed).toString()
  }
  // zecblock: `{ data: { address, balance, balanceZat } }`, zatoshi strings (`balanceZat` is absent for unused
  // addresses, `balance` is null for shielded ones, which must not be read as 0)
  if (typeof json.data?.address === 'string' && json.data.balance !== undefined) {
    const zats = json.data.balanceZat ?? json.data.balance
    if (typeof zats !== 'string' || !/^\d+$/.test(zats)) throw new Error(`utxo: zecblock has no public balance for ${address}`)
    return zats
  }
  // blockchair dashboards
  const blockchair = json.data?.[address]?.address
  if (blockchair && blockchair.balance !== undefined) return toBigInt(blockchair.balance).toString()
  if (json.data && typeof json.data === 'object' && !Array.isArray(json.data) && Object.keys(json.data).length && json.data[address] === null)
    throw new Error(`utxo: blockchair has no data for ${address}`)
  // tatum: `{ incoming, outgoing }` in whole coins
  if (json.incoming !== undefined && json.outgoing !== undefined)
    return (BigInt(toBaseUnits(json.incoming, decimals)) - BigInt(toBaseUnits(json.outgoing, decimals))).toString()
  // blockbook v2 (string sats) / kaspa (`balance` in sompi)
  if (json.balance !== undefined) return toBigInt(json.balance).toString()
  throw new Error(`utxo: unrecognised balance response for ${address}: ${JSON.stringify(json).slice(0, 200)}`)
}

// ---------------------------------------------------------------------------
// providers (explorer dialects)
// ---------------------------------------------------------------------------

interface Provider {
  kind: ProviderKind
  match: RegExp
  balancePath: (address: string) => string
  /** returns undefined when the required api key is not configured; the endpoint is then skipped */
  headers?: () => Record<string, string> | undefined
  /** env var holding the api key, for the skip message */
  keyEnv?: string
}

const PROVIDERS: Provider[] = [
  { kind: 'blockchair', match: /blockchair\.com/i, balancePath: (a) => `/dashboards/address/${a}?limit=0` },
  { kind: 'tatum', match: /tatum\.io/i, balancePath: (a) => `/address/balance/${a}`, headers: tatumHeaders, keyEnv: 'TATUM_API_KEY' },
  // nownodes `<coin>book.nownodes.io` hosts are blockbooks behind an `api-key` header
  { kind: 'blockbook', match: /nownodes\.io/i, balancePath: (a) => `/address/${a}`, headers: nownodesHeaders, keyEnv: 'NOWNODES_API_KEY' },
  { kind: 'blockcypher', match: /blockcypher\.com/i, balancePath: (a) => `/addrs/${a}/balance` },
  { kind: 'insight', match: /insight/i, balancePath: (a) => `/addr/${a}` },
  { kind: 'whatsonchain', match: /whatsonchain\.com/i, balancePath: (a) => `/address/${a}/balance` },
  // haskoin store (api.haskoin.com, api.blockchain.info/haskoin-store): `{ confirmed, unconfirmed }` in base units
  { kind: 'haskoin', match: /haskoin/i, balancePath: (a) => `/address/${a}/balance` },
  { kind: 'kaspa', match: /kaspa/i, balancePath: (a) => `/addresses/${encodeURIComponent(a)}/balance` },
  { kind: 'mvc', match: /mvcapi\.com/i, balancePath: (a) => `/address/${a}/balance` },
  { kind: 'zecblock', match: /zecblock\.com/i, balancePath: (a) => `/addresses/${a}?limit=1` },
  { kind: 'blockbook', match: /blockbook/i, balancePath: (a) => `/address/${a}` },
  { kind: 'esplora', match: /blockstream\.info|mempool\.space|litecoinspace\.org/i, balancePath: (a) => `/address/${a}` },
]

function tatumHeaders(): Record<string, string> | undefined {
  const key = getEnvValue('TATUM_API_KEY') ?? getEnvValue('TATUM_PUBLIC_API_KEY')
  if (!key) return undefined
  return { 'x-api-key': key, 'User-Agent': 'Thunder Client (https://www.thunderclient.com)' }
}

function nownodesHeaders(): Record<string, string> | undefined {
  const key = getEnvValue('NOWNODES_API_KEY')
  if (!key) return undefined
  return { 'api-key': key }
}

const ESPLORA_PROVIDER = PROVIDERS[PROVIDERS.length - 1]

/** Provider for an explicitly requested dialect; keyless entries win over keyed host-specific ones. */
function providerByKind(kind: ProviderKind): Provider {
  return PROVIDERS.find(p => p.kind === kind && !p.headers) ?? PROVIDERS.find(p => p.kind === kind)!
}

/**
 * Provider dialect for an endpoint. Known hosts match directly; otherwise
 * `<CHAIN>_EXPLORER_PROVIDER` / `config.provider` wins, then the dialect of the
 * chain's first default endpoint, then esplora.
 */
function detectProvider(endpoint: string, chain: string): Provider {
  const found = PROVIDERS.find(p => p.match.test(endpoint))
  if (found) return found
  const config = getConfig(chain)
  const kind = parseProviderKind(getEnvValue(`${chain.toUpperCase()}_EXPLORER_PROVIDER`), chain) ?? config.provider
  if (kind) return providerByKind(kind)
  const firstDefault = config.endpoints[0]
  const fallback = firstDefault ? PROVIDERS.find(p => p.match.test(firstDefault)) : undefined
  return fallback ?? ESPLORA_PROVIDER
}

/** Endpoints of `chain` that speak esplora (needed for utxo / tx / block calls). */
function esploraEndpoints(chain: string): string[] {
  const list = getEndpoints({ chain }).filter(e => detectProvider(e, chain).kind === 'esplora')
  if (!list.length) throw new Error(`utxo: no esplora endpoint configured for ${chain} (set ${chain.toUpperCase()}_EXPLORER_API)`)
  return list
}

async function esploraGet(chain: string, path: string, { retries, timeout }: { retries?: number, timeout?: number } = {}): Promise<any> {
  return throttled(chain, () => httpGet(esploraEndpoints(chain), { path, retries, timeout }))
}

// ---------------------------------------------------------------------------
// balances
// ---------------------------------------------------------------------------

export interface GetBalanceOptions {
  chain?: string
  address: string
  /** attempts per endpoint before moving to the next one, default 2 */
  retries?: number
  timeout?: number
}

/**
 * Confirmed balance of `address` in base units. Tries every configured endpoint in
 * order (blockstream -> mempool.space -> blockbook for bitcoin) and throws only
 * when all of them fail.
 */
export async function getBalance({ chain = DEFAULT_CHAIN, address, retries = 2, timeout }: GetBalanceOptions): Promise<string> {
  const { decimals } = getConfig(chain)
  const endpoints = getEndpoints({ chain })
  const errors: string[] = []
  for (const endpoint of endpoints) {
    const provider = detectProvider(endpoint, chain)
    const headers = provider.headers ? provider.headers() : undefined
    if (provider.headers && !headers) {
      debugLog(`[chains.utxo] ${chain}: skipping ${endpoint}, no api key configured (${provider.keyEnv ?? 'api key env'})`)
      continue
    }
    try {
      const data = await throttled(chain, () => httpGet(endpoint, { path: provider.balancePath(address), headers, retries, timeout }))
      return parseBalanceResponse(data, { address, decimals })
    } catch (e: any) {
      const message = String(e?.message ?? e).slice(0, 200)
      errors.push(`${endpoint}: ${message}`)
      debugLog(`[chains.utxo] ${chain} balance error for ${address} via ${endpoint}: ${message}`)
    }
  }
  throw new Error(`utxo: all explorers failed for ${chain} ${address}: ${errors.join(' | ') || 'no usable endpoint'}`)
}

export interface GetBalancesOptions {
  chain?: string
  addresses: string[]
  /** bitcoin only: skip blockchain.info multiaddr and go per address, default false */
  skipMultiaddr?: boolean
  retries?: number
  timeout?: number
}

/**
 * Confirmed balances of many addresses as `{ [address]: baseUnits }`. Bitcoin
 * batches through blockchain.info `multiaddr` (100 per call, 10s between chunks)
 * and falls back to per-address explorer lookups; other chains go per address
 * under the chain limiter.
 */
export async function getBalances({ chain = DEFAULT_CHAIN, addresses, skipMultiaddr = false, retries, timeout }: GetBalancesOptions): Promise<Record<string, string>> {
  getConfig(chain)
  const unique = uniqueAddresses(addresses)
  if (!unique.length) return {}
  if (chain === 'bitcoin' && !skipMultiaddr && unique.length > 1) {
    try {
      return await getBitcoinBalancesMultiaddr({ addresses: unique })
    } catch (e: any) {
      debugLog(`[chains.utxo] bitcoin multiaddr failed, falling back to per-address lookups: ${String(e?.message ?? e).slice(0, 200)}`)
    }
  }
  const res: Record<string, string> = {}
  await Promise.all(unique.map(async (address) => {
    res[address] = await getBalance({ chain, address, retries, timeout })
  }))
  return res
}

/** blockchain.info `multiaddr` base url (`BITCOIN_MULTIADDR_API` overrides). */
export function getMultiaddrEndpoints(): string[] {
  return resolveEndpoints('bitcoin', DEFAULT_MULTIADDR_API, { envKey: 'BITCOIN_MULTIADDR_API' })
}

/**
 * Bitcoin balances via blockchain.info `multiaddr?active=a|b|c` in chunks of 100.
 * `final_balance` includes unconfirmed outputs, as in the adapters helper.
 */
export async function getBitcoinBalancesMultiaddr({ addresses, chunkSize = MULTIADDR_CHUNK_SIZE, sleepMs = MULTIADDR_SLEEP_MS }: { addresses: string[], chunkSize?: number, sleepMs?: number }): Promise<Record<string, string>> {
  const unique = uniqueAddresses(addresses)
  const res: Record<string, string> = {}
  const endpoints = getMultiaddrEndpoints()
  await runInChunks(unique, async (chunk) => {
    const data = await httpGet(endpoints, { params: { active: chunk.join('|') } })
    if (!Array.isArray(data?.addresses)) throw new Error('utxo: malformed multiaddr response')
    for (const entry of data.addresses) res[entry.address] = toBigInt(entry.final_balance).toString()
    const missing = chunk.filter(a => res[a] === undefined)
    if (missing.length) throw new Error(`utxo: multiaddr returned no balance for ${missing.length} address(es): ${missing.slice(0, 3).join(', ')}`)
    return []
  }, { chunkSize, concurrency: 1, sleepTime: sleepMs })
  return res
}

/** `BITCOIN_CACHE_API` url when configured (bulk bitcoin balance cache used by the adapters). */
export function getBitcoinCacheApi(): string | undefined {
  return getEnvValue('BITCOIN_CACHE_API')
}

/**
 * Sum of bitcoin balances via the `BITCOIN_CACHE_API` bulk endpoint
 * (`POST { addresses, network: 'BTC' }` -> total sats, 700 addresses per call),
 * mirroring getCachedBitcoinBalances in the adapters. Throws when the env is not set.
 */
export async function getCachedBitcoinTotal({ addresses, chunkSize = CACHE_API_CHUNK_SIZE }: { addresses: string[], chunkSize?: number }): Promise<string> {
  const cacheApi = getBitcoinCacheApi()
  if (!cacheApi) throw new Error('utxo: BITCOIN_CACHE_API is not set')
  const unique = uniqueAddresses(addresses)
  const chunks = sliceIntoChunks(unique, chunkSize)
  debugLog(`[chains.utxo] bitcoin cache api call: ${unique.length} addresses, ${chunks.length} chunk(s)`)
  let sum = BigInt(0)
  for (const chunk of chunks) {
    const res = await httpPost(cacheApi, { addresses: chunk, network: 'BTC' }, { retries: 3 })
    const value = typeof res === 'object' && res !== null ? (res.balance ?? res.total ?? res.result) : res
    sum += toBigInt(value)
  }
  return sum.toString()
}

export interface GetTotalBalanceOptions extends GetBalancesOptions {
  /** bitcoin only: use `BITCOIN_CACHE_API` when set and there are more than this many addresses, default 51 */
  cacheThreshold?: number
  /** bitcoin only: throw instead of falling back when the cache api fails, default false (forced above 1000 addresses) */
  forceCacheUse?: boolean
}

/**
 * Sum of confirmed balances in base units. For bitcoin with `BITCOIN_CACHE_API`
 * set and more than `cacheThreshold` addresses the bulk cache is used first
 * (the adapters' `_sumTokensBlockchain` flow), then `getBalances` is summed.
 */
export async function getTotalBalance({ chain = DEFAULT_CHAIN, addresses, cacheThreshold = 51, forceCacheUse = false, ...rest }: GetTotalBalanceOptions): Promise<string> {
  const unique = uniqueAddresses(addresses)
  if (chain === 'bitcoin' && getBitcoinCacheApi() && unique.length > cacheThreshold) {
    if (unique.length > 1000) forceCacheUse = true
    try {
      return await getCachedBitcoinTotal({ addresses: unique })
    } catch (e: any) {
      if (forceCacheUse) throw e
      debugLog(`[chains.utxo] bitcoin cache error, falling back to explorers: ${String(e?.message ?? e).slice(0, 200)}`)
    }
  }
  const balances = await getBalances({ chain, addresses: unique, ...rest })
  let sum = BigInt(0)
  for (const value of Object.values(balances)) sum += toBigInt(value)
  return sum.toString()
}

// ---------------------------------------------------------------------------
// esplora: utxos, txs, historical balance
// ---------------------------------------------------------------------------

/**
 * Unspent outputs of `address` (`/address/{addr}/utxo`), values as base-unit strings.
 * Blockstream answers 400 "Too many unspent outputs" for very large utxo sets
 * (e.g. the genesis address); use `getBalance` for those.
 */
export async function getUtxos({ chain = DEFAULT_CHAIN, address }: { chain?: string, address: string }): Promise<Utxo[]> {
  const utxos = await esploraGet(chain, `/address/${address}/utxo`)
  if (!Array.isArray(utxos)) throw new Error(`utxo: malformed utxo response for ${address}`)
  return utxos.map((u: any) => ({ txid: u.txid, vout: u.vout, value: toBigInt(u.value).toString(), status: u.status ?? { confirmed: false } }))
}

/**
 * One page of transactions for `address`: `/address/{addr}/txs` (up to 25 mempool
 * + 25 confirmed) or, with `lastSeenTxid`, `/address/{addr}/txs/chain/{txid}`
 * (next 25 confirmed). An empty array means no more pages.
 */
export async function getAddressTxs({ chain = DEFAULT_CHAIN, address, lastSeenTxid }: { chain?: string, address: string, lastSeenTxid?: string }): Promise<any[]> {
  const path = lastSeenTxid ? `/address/${address}/txs/chain/${lastSeenTxid}` : `/address/${address}/txs`
  const txs = await esploraGet(chain, path)
  if (!Array.isArray(txs)) throw new Error(`utxo: malformed txs response for ${address}`)
  return txs
}

/**
 * Bitcoin balance of `address` at `timestamp` (unix seconds) in base units, ported
 * from the adapters' archive getBalance: for timestamps within the last 30 minutes
 * the current utxo set is filtered by `block_time`; otherwise every confirmed tx is
 * replayed (vout adds, vin.prevout subtracts) until the page list is exhausted.
 * Unconfirmed txs (no `block_time`) are ignored.
 * Chains without an esplora endpoint but with a zecblock one (zcash) use `getZecblockBalanceAt`.
 */
export async function getBitcoinBalanceAt({ chain = DEFAULT_CHAIN, address, timestamp, maxPages }: { chain?: string, address: string, timestamp: number, maxPages?: number }): Promise<string> {
  const kinds = getEndpoints({ chain }).map(e => detectProvider(e, chain).kind)
  if (!kinds.includes('esplora') && kinds.includes('zecblock')) return getZecblockBalanceAt({ chain, address, timestamp, maxPages })
  const now = Date.now() / 1e3
  let balance = BigInt(0)
  if (timestamp > now - RECENT_WINDOW_SECONDS) {
    const utxos = await getUtxos({ chain, address })
    for (const utxo of utxos) {
      const blockTime = utxo.status?.block_time
      if (blockTime !== undefined && blockTime <= timestamp) balance += BigInt(utxo.value)
    }
    return balance.toString()
  }
  let txs = await getAddressTxs({ chain, address })
  let page = 0
  while (txs.length) {
    for (const tx of txs) {
      const blockTime = tx.status?.block_time
      if (blockTime === undefined || blockTime > timestamp) continue
      for (const vin of tx.vin ?? [])
        if (vin.prevout?.scriptpubkey_address === address) balance -= toBigInt(vin.prevout.value)
      for (const vout of tx.vout ?? [])
        if (vout.scriptpubkey_address === address) balance += toBigInt(vout.value)
    }
    page++
    if (maxPages !== undefined && page >= maxPages) {
      debugLog(`[chains.utxo] getBitcoinBalanceAt ${address}: stopped after ${maxPages} pages`)
      break
    }
    txs = await getAddressTxs({ chain, address, lastSeenTxid: txs[txs.length - 1].txid })
  }
  return balance.toString()
}

/** zecblock `/addresses/{addr}` page size limit */
const ZECBLOCK_PAGE_SIZE = 100
/**
 * Block times are not strictly increasing: a zcash block may be stamped up to 90 minutes
 * ahead of the median time past, so an older block can carry a later time than a newer one.
 */
const ZECBLOCK_TIME_MARGIN_SECONDS = 2 * 60 * 60

/**
 * Balance at `timestamp` from the zecblock address history (newest first): starts from the
 * current confirmed balance and undoes the net change of every tx mined after `timestamp`,
 * so only the pages newer than `timestamp` are read. Throws rather than return a partial result.
 */
async function getZecblockBalanceAt({ chain, address, timestamp, maxPages }: { chain: string, address: string, timestamp: number, maxPages?: number }): Promise<string> {
  const { decimals } = getConfig(chain)
  const endpoints = getEndpoints({ chain }).filter(e => detectProvider(e, chain).kind === 'zecblock')
  let balance: bigint | undefined
  let seen = 0
  let cursor: string | undefined
  for (let page = 1; ; page++) {
    if (maxPages !== undefined && page > maxPages) throw new Error(`utxo: zecblock history of ${address} back to ${timestamp} needs more than ${maxPages} pages`)
    const params = { limit: ZECBLOCK_PAGE_SIZE, page, ...(cursor ? { cursor } : {}) }
    const res = await throttled(chain, () => httpGet(endpoints, { path: `/addresses/${address}`, params }))
    const { transactions, pagination, txCount } = res?.data ?? {}
    if (balance === undefined) {
      balance = BigInt(parseBalanceResponse(res, { address, decimals }))
      // the balance is live while the tx list is a snapshot: make sure both describe the same history
      if (txCount !== pagination?.total) throw new Error(`utxo: zecblock balance and history of ${address} are out of sync`)
    }
    if (!Array.isArray(transactions) || typeof pagination?.hasNext !== 'boolean') throw new Error(`utxo: malformed zecblock history for ${address}`)
    let done = !pagination.hasNext
    for (const tx of transactions) {
      const blockTime = Number(tx.blockTime)
      if (!blockTime || !Number.isSafeInteger(tx.netChange)) throw new Error(`utxo: malformed zecblock tx ${tx.txid} for ${address}`)
      if (blockTime > timestamp) balance -= BigInt(tx.netChange)
      else if (blockTime <= timestamp - ZECBLOCK_TIME_MARGIN_SECONDS) done = true
    }
    seen += transactions.length
    if (done) {
      if (!pagination.hasNext && seen !== pagination.total) throw new Error(`utxo: incomplete zecblock history for ${address} (${seen} of ${pagination.total} txs)`)
      if (balance < BigInt(0)) throw new Error(`utxo: inconsistent zecblock history for ${address}`)
      return balance.toString()
    }
    cursor = pagination.nextCursor
    if (!cursor) throw new Error(`utxo: malformed zecblock history for ${address} (no cursor for page ${page + 1})`)
  }
}

// ---------------------------------------------------------------------------
// esplora: blocks
// ---------------------------------------------------------------------------

async function getBlockByHeight(chain: string, height: number): Promise<BlockInfo> {
  const hash = String(await esploraGet(chain, `/block-height/${height}`)).trim()
  if (!/^[0-9a-f]{64}$/i.test(hash)) throw new Error(`utxo: no block hash for ${chain} height ${height}`)
  const block = await esploraGet(chain, `/block/${hash}`)
  return { number: Number(block.height ?? height), timestamp: Number(block.timestamp), hash }
}

/** Chain tip via `/blocks/tip/height` + `/block-height/{h}` + `/block/{hash}`. */
export async function getLatestBlock({ chain = DEFAULT_CHAIN }: { chain?: string } = {}): Promise<BlockInfo> {
  const height = Number(await esploraGet(chain, '/blocks/tip/height'))
  if (!Number.isFinite(height)) throw new Error(`utxo: malformed tip height for ${chain}`)
  return getBlockByHeight(chain, height)
}

/** Block by height (`/block-height/{h}` then `/block/{hash}`). */
export async function getBlock({ chain = DEFAULT_CHAIN, height }: { chain?: string, height: number }): Promise<BlockInfo> {
  return getBlockByHeight(chain, height)
}

/** mempool.space base urls (`BITCOIN_MEMPOOL_API` overrides; falls back to any configured mempool endpoint). */
export function getMempoolEndpoints(): string[] {
  const configured = getEndpoints({ chain: 'bitcoin' }).filter(e => /mempool/i.test(e))
  return resolveEndpoints('bitcoin', configured.length ? configured : DEFAULT_MEMPOOL_API, { envKey: 'BITCOIN_MEMPOOL_API' })
}

/**
 * Latest block mined at or before `timestamp` (unix seconds). Bitcoin asks
 * mempool.space `/v1/mining/blocks/timestamp/{ts}` first (then walks back if the
 * returned block is newer than `timestamp`); otherwise / on failure a binary
 * search over `/block-height/{h}` is used.
 */
export async function getBlockAtTimestamp({ chain = DEFAULT_CHAIN, timestamp }: { chain?: string, timestamp: number }): Promise<BlockInfo> {
  timestamp = Math.floor(timestamp > 1e12 ? timestamp / 1000 : timestamp)
  if (chain === 'bitcoin') {
    try {
      const res = await throttled(chain, () => httpGet(getMempoolEndpoints(), { path: `/v1/mining/blocks/timestamp/${timestamp}` }))
      const height = Number(res?.height)
      if (!Number.isFinite(height)) throw new Error('malformed mempool response')
      let block = await getBlockByHeight(chain, height)
      // mempool returns the closest block, which may be just after the timestamp
      while (block.timestamp > timestamp && block.number > 0) block = await getBlockByHeight(chain, block.number - 1)
      return block
    } catch (e: any) {
      debugLog(`[chains.utxo] mempool timestamp lookup failed, falling back to binary search: ${String(e?.message ?? e).slice(0, 200)}`)
    }
  }
  const tip = await getLatestBlock({ chain })
  if (tip.timestamp <= timestamp) return tip
  let lo = 0
  let hi = tip.number
  let best: BlockInfo | undefined
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2)
    const block = await getBlockByHeight(chain, mid)
    if (block.timestamp <= timestamp) {
      best = block
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  if (!best) throw new Error(`utxo: no ${chain} block at or before ${timestamp}`)
  return best
}

// ---------------------------------------------------------------------------
// misc
// ---------------------------------------------------------------------------

function uniqueAddresses(addresses: string[]): string[] {
  const seen = new Set<string>()
  const res: string[] = []
  for (const address of addresses ?? []) {
    if (typeof address !== 'string') continue
    const trimmed = address.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    res.push(trimmed)
  }
  return res
}
