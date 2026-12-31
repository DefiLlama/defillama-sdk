
export const whitelistedEnvConstants = [
  'R2_ENDPOINT', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_CONFIG', 'TRON_PRO_API_KEY', 'COINS_API_KEY', 'INTERNAL_API_KEY',
  'ELASTICSEARCH_CONFIG', 'GRAPH_API_KEY', 'LLAMA_INDEXER_V2_ENDPOINT', 'LLAMA_INDEXER_V2_API_KEY', 'LLAMA_INDEXER_TIMEOUT_MS',
  'LLAMA_INDEXER_V4_ENDPOINT', 'LLAMA_INDEXER_V4_API_KEY', 'LLAMA_INDEXER_PREFER_V4', 'LLAMA_INDEXER_V4_ONLY_CHAINS',
  'LLAMA_INDEXER_SQL_ENDPOINT', 'LLAMA_INDEXER_SQL_USER', 'LLAMA_INDEXER_SQL_PASSWORD',
  'BLOCK_SERVICE_URL', 'BLOCK_SERVICE_URL_DISABLED',
]

const isDebugLevel3 = process.env.LLAMA_SDK_DEBUG_LEVEL_3 === 'true'

const defaultEnvValues = {
  EVMOS_MULTICALL_CHUNK_SIZE: "3", // evmos reduced gas limit, this is a workaround to make multicall work
  HEDERA_MULTICALL_CHUNK_SIZE: "50",
  KATANA_MULTICALL_CHUNK_SIZE: "50",
  QUAI_RPC_GET_LOGS_CONCURRENCY_LIMIT: "5",
  ELYSIUM_RPC_MAX_PARALLEL: "5",
  ELYSIUM_RPC_GET_LOGS_CONCURRENCY_LIMIT: "1",
  PLASMA_RPC_MAX_PARALLEL: "5",
  PLASMA_RPC_GET_LOGS_CONCURRENCY_LIMIT: "2",
  BITKUB_RPC_MAX_PARALLEL: "10",
  BITKUB_RPC_GET_LOGS_CONCURRENCY_LIMIT: "10",
  FLARE_RPC_MAX_PARALLEL: "10",
  FLARE_RPC_GET_LOGS_CONCURRENCY_LIMIT: "5",
  DOMA_RPC_GET_LOGS_CONCURRENCY_LIMIT: "2",
  // INTERNAL_SDK_CACHE_FILE: './cache.json', // deprecated
  TRON_RPC_CONCURRENCY_LIMIT: '1',
  LLAMA_INDEXER_ADDRESS_CHUNK_SIZE: '20',
  LLAMA_INDEXER_TIMEOUT_MS: '300000',
  TRON_WALLET_RPC: 'https://api.trongrid.io',
  // TRON_EVM_RPC: 'https://rpc.ankr.com/tron_jsonrpc', // no longer used
  NAKA_RPC: 'https://node.nakachain.xyz',
  ETHF_RPC: 'https://rpc.dischain.xyz/',
  CORE_RPC: "https://rpc.coredao.org,https://rpc.ankr.com/core,https://1rpc.io/core,https://rpc-core.icecreamswap.com",
  BITGERT_RPC: "https://flux-rpc2.brisescan.com,https://mainnet-rpc.brisescan.com,https://chainrpc.com,https://serverrpc.com,https://flux-rpc.brisescan.com",
  BITCHAIN_RPC: "https://rpc.bitchain.biz/",
  OZONE_RPC: "https://node1.ozonechain.io",
  ZETA_RPC: "https://zetachain-evm.blockpi.network/v1/rpc/public,https://zetachain-mainnet-archive.allthatnode.com:8545",
  DEFIVERSE_RPC: "https://rpc.defi-verse.org/",
  ELYSIUM_RPC: "https://elysium.drpc.org,https://rpc.elysium.kinetiq.xyz",
  MANTRA_ARCHIVAL_RPC: "https://evm.archive.mantrachain.io,https://blockscout.mantrascan.io/api/eth-rpc",
} as {
  [key: string]: string
}

const _ENV_CONSTANTS = {
  DEBUG_ENABLED: getEnvValue('DEBUG') === "true" || process.env.LLAMA_DEBUG_MODE ? 'true' : 'false',
  DEBUG_ERROR_STACK: getEnvValue('DEBUG_ERROR_STACK') === "true",
  DEBUG_LEVEL2: process.env.LLAMA_DEBUG_LEVEL2 || process.env.LLAMA_SDK_DEBUG_LEVEL_3 ? 'true' : 'false',
  DEBUG_LEBEL_3: isDebugLevel3,
  LOG_LLAMA_PROVIDER_CALLS: isDebugLevel3 || process.env.LLAMA_SDK_LOG_LLAMA_PROVIDER_CALLS === 'true',
  GET_BLOCK_STATS: isDebugLevel3 || process.env.LLAMA_SDK_GET_BLOCK_STATS === 'true',
  // GET_LOGS_ERRORS:  isDebugLevel3 || process.env.LLAMA_SDK_GET_LOGS_ERRORS === 'true',
  GET_LOGS_DEBUG: isDebugLevel3 || process.env.LLAMA_SDK_GET_LOGS_DEBUG === 'true',
  GET_LOGS_INDEXER: isDebugLevel3 || process.env.LLAMA_SDK_GET_LOGS_INDEXER === 'true',
  DEFAULT_SHORTEN_STRING_LENGTH: process.env.LLAMA_SDK_DEFAULT_SHORTEN_STRING_LENGTH ?? '120',
} as {
  [key: string]: string | undefined | boolean
}

whitelistedEnvConstants.forEach(key => _ENV_CONSTANTS[key] = getEnvValue(key))
Object.keys(defaultEnvValues).forEach(key => _ENV_CONSTANTS[key] = getEnvValue(key, defaultEnvValues[key]))

// doing this as I am paranoid that that empty object when first declared might be exported before values are set
export const ENV_CONSTANTS = { ..._ENV_CONSTANTS }

export function getChainId(chain: string, chainId: number): number {
  const value = getEnvValue(`${chain}_RPC_CHAIN_ID`) ?? chainId
  return +value
}

export function getMaxParallelRequests(chain: string): number {
  const val = getEnvValue(`${chain}_RPC_MAX_PARALLEL`)
  if (val) return +val
  if (chain === 'harmony' || chain === 'avax') return 20
  return +getEnvValue('MAX_PARALLEL', '100')!
}

export function getParallelGetLogsLimit(chain: string, providerUrl?: string) {
  let defaultLimit = getEnvValue('GET_LOGS_CONCURRENCY_LIMIT', '25')
  if (chain === 'fantom') defaultLimit = '10'
  const defaultAlchemyLimit = getEnvValue('ALCHEMY_GET_LOGS_CONCURRENCY_LIMIT', '25')
  if (providerUrl && providerUrl.includes('alchemy.com')) return +(defaultAlchemyLimit!)
  return +(getEnvValue(`${chain}_RPC_GET_LOGS_CONCURRENCY_LIMIT`, defaultLimit)!)
}

// url of a block-service deployment, lookups go there first and fall back to the local search
let blockServiceUrl: string | undefined
let blockServiceUrlSet = false

export function getBlockServiceUrl(): string | undefined {
  if (!blockServiceUrlSet) {
    blockServiceUrl = _getBlockServiceUrl()
    blockServiceUrlSet = true
  }
  return blockServiceUrl
}

function _getBlockServiceUrl(): string | undefined {
  const url = getEnvValue('BLOCK_SERVICE_URL')
  const disabled = getEnvValue('BLOCK_SERVICE_URL_DISABLED') === 'true'
  return disabled ? undefined : url?.replace(/\/$/, '')
}

export function getParallelGetBlocksLimit(chain: string) {
  const defaultLimit = getEnvValue('GET_BLOCKS_CONCURRENCY_LIMIT', '5')
  return +(getEnvValue(`${chain}_RPC_GET_BLOCKS_CONCURRENCY_LIMIT`, defaultLimit)!)
}

export function getEnvRPC(chain: string): string | undefined {
  const key = `${chain}_RPC`.toUpperCase()
  return getEnvValue(key, defaultEnvValues[key])
}

export function getEnvValue(key: string, defaultValue?: string) {
  key = key.toUpperCase()
  defaultValue = defaultValue ?? defaultEnvValues[key]
  return process.env['LLAMA_SDK_' + key] ?? process.env['SDK_' + key] ?? process.env[key] ?? defaultValue
}

export function getEnvCacheFolder(defaultCacheFolder: string): string {
  return getEnvValue('TVL_LOCAL_CACHE_ROOT_FOLDER', defaultCacheFolder) as string
}

export function getEnvMulticallAddress(chain: string): string | undefined {
  return getEnvValue(`${chain}_RPC_MULTICALL`)
}

export function getDefaultChunkSize(chain: string) {
  const val = getEnvValue(chain + '_MULTICALL_CHUNK_SIZE')
  if (val) return +val
  return +(getEnvValue('MULTICALL_CHUNK_SIZE', '300')!)
}

export function getBatchMaxCount(chain: string): number {
  const val = getEnvValue(chain + '_BATCH_MAX_COUNT')
  if (val) return +val
  switch (chain) {
    case 'zkfair': return 1
    default: return +getEnvValue('BATCH_MAX_COUNT', '5')!
  }
}

export function getArchivalRPCs(chain: string): string[] {
  const val = getEnvValue(chain + '_ARCHIVAL_RPC')
  if (val) return val.split(',')
  return []
}

export function getChainRPCs(chain: string, defaultList: string[] = []): string | undefined {
  const envValue = getEnvRPC(chain)
  if (defaultList.length) {
    const listString = defaultList.join(',')
    if (envValue) return envValue + ',' + listString
    return listString
  }
  return envValue || undefined
}

export function getWhitelistedRPCs(chain: string): string[] {
  const val = getEnvValue(chain + '_WHITELISTED_RPC')
  if (val) return val.split(',')
  return []
}

// Comma-separated hostnames, wildcards (*.example.com), host/path prefixes (api.onfinality.io/public), or full URLs.
// Supports both global BLACKLISTED_RPC_HOSTS and per-chain <CHAIN>_BLACKLISTED_RPC_HOSTS (with SDK_/LLAMA_SDK_ prefixes).
export function getBlacklistedRpcHosts(chain?: string): string[] {
  const raw = [
    getEnvValue('BLACKLISTED_RPC_HOSTS'),
    chain ? getEnvValue(chain + '_BLACKLISTED_RPC_HOSTS') : undefined,
  ].filter(Boolean).join(',')
  if (!raw) return []
  return raw.split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
}

function parseBlacklistEntry(entry: string): { host: string; pathPrefix?: string } | null {
  let normalized = entry.trim().toLowerCase()
  if (!normalized) return null
  if (/^https?:\/\//.test(normalized)) {
    try {
      const parsed = new URL(normalized)
      const path = parsed.pathname.replace(/\/+$/, '')
      return { host: parsed.hostname.toLowerCase(), pathPrefix: path || undefined }
    } catch {
      return null
    }
  }
  normalized = normalized.replace(/^\*\./, '').replace(/^\./, '')
  const slashIdx = normalized.indexOf('/')
  if (slashIdx !== -1) {
    const host = normalized.slice(0, slashIdx).replace(/:\d+$/, '')
    const path = normalized.slice(slashIdx).replace(/\/+$/, '')
    return host ? { host, pathPrefix: path || undefined } : null
  }
  const host = normalized.replace(/:\d+$/, '')
  return host ? { host } : null
}

function matchesBlacklist(url: string, entries: { host: string; pathPrefix?: string }[]): boolean {
  if (!entries.length) return false
  let hostname: string
  let pathname: string
  try {
    const parsed = new URL(url)
    hostname = parsed.hostname.toLowerCase()
    pathname = parsed.pathname.toLowerCase()
  } catch {
    return false
  }
  for (const { host, pathPrefix } of entries) {
    const hostMatch = hostname === host || hostname.endsWith('.' + host)
    if (!hostMatch) continue
    if (!pathPrefix) return true
    if (pathname === pathPrefix || pathname.startsWith(pathPrefix + '/')) return true
  }
  return false
}

export function isBlacklistedRpcHost(url: string, chain?: string): boolean {
  const entries = getBlacklistedRpcHosts(chain).map(parseBlacklistEntry).filter(Boolean) as { host: string; pathPrefix?: string }[]
  return matchesBlacklist(url, entries)
}

export function filterBlacklistedRPCs(rpcs: string[], chain?: string): string[] {
  const entries = getBlacklistedRpcHosts(chain).map(parseBlacklistEntry).filter(Boolean) as { host: string; pathPrefix?: string }[]
  if (!entries.length) return rpcs
  return rpcs.filter(url => !matchesBlacklist(url, entries))
}

let skipBlockValidationChainSet: Set<string> | null = null

export function shouldSkipBlockValidation(chain: string): boolean {
  if (!skipBlockValidationChainSet) {
    const envValue = getEnvValue('SKIP_BLOCK_VALIDATION_CHAINS', '')
    const chainList = envValue ? envValue.split(',').map(c => c.trim()) : []
    skipBlockValidationChainSet = new Set(chainList)
  }
  return skipBlockValidationChainSet.has(chain)
}

export function getBoolEnvValue(key: string, defaultValue: boolean = false): boolean {
  const envValue = getEnvValue(key)
  if (envValue === undefined) return defaultValue
  return envValue === 'true'
}