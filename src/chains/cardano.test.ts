import * as path from "path";
import {
  DEFAULT_ENDPOINT, getEndpoint, getEndpointList, getApiKey, getApiKeys,
  parseAssetId, buildAssetId, decodeAssetName, isStakeAddress, lovelaceToAda,
  getAssetDecimals, SHELLEY_SLOT_OFFSET, Block,
  getAddress, getAddressAssets, getAdaBalance, getTokenBalance,
  getAddressUtxos, getAddressUtxosByAsset, getAddressTransactions,
  getTxUtxos, getTxRedeemers, getTxMetadata, getScriptDatum,
  getAsset, getAssetSupply, getAssetAddresses, getAccountAddresses,
  getLatestBlock, getBlock, getBlockBySlot, getBlockAtTimestamp, getEpoch,
} from "./cardano";

const DJED = '8db269c3ec630e06ae29f74bc39edd1f87c819f1056206e879a1cd61446a65644d6963726f555344'
const DJED_POLICY = '8db269c3ec630e06ae29f74bc39edd1f87c819f1056206e879a1cd61'
const MINSWAP_POOL = 'addr1z8snz7c4974vzdpxu65ruphl3zjdvtxw8strf2c2tmqnxz2j2c79gy9l76sdg0xwhd7r0c0kna0tycz4y5s6mlenh8pq0xmsha'
const FALLBACK_STAKE_ADDRESS = 'stake1u9ylzsgxaa6xctf4juup682ar3juj85n8tx3hthnljg47zctvm3rc'

/**
 * Live tests need a Demeter key. When none is set, borrow the DefiLlama-Adapters default
 * (sibling checkout) instead of pasting a key into this repo; skip the live suite otherwise.
 */
function ensureApiKey(): boolean {
  if (process.env.DEMETER_API_KEY || process.env.SDK_DEMETER_API_KEY || process.env.LLAMA_SDK_DEMETER_API_KEY) return true
  try {
    const adaptersEnv = path.resolve(__dirname, '../../../adapters/projects/helper/env.js')
    const { getEnv } = require(adaptersEnv)
    const key = getEnv('DEMETER_API_KEY')
    if (key) process.env.DEMETER_API_KEY = key
  } catch (e) { /* adapters checkout not available */ }
  return !!process.env.DEMETER_API_KEY
}

describe('chains.cardano pure helpers', () => {
  test('parseAssetId splits the DJED asset id', () => {
    const parsed = parseAssetId(DJED)
    expect(parsed.policyId).toBe(DJED_POLICY)
    expect(parsed.policyId).toHaveLength(56)
    expect(parsed.assetNameHex).toBe('446a65644d6963726f555344')
    expect(parsed.assetName).toBe('DjedMicroUSD')
  })

  test('parseAssetId handles lovelace and empty asset names', () => {
    expect(parseAssetId('lovelace')).toEqual({ policyId: '', assetNameHex: '', assetName: 'lovelace' })
    expect(parseAssetId(DJED_POLICY)).toEqual({ policyId: DJED_POLICY, assetNameHex: '', assetName: '' })
    expect(() => parseAssetId('not-hex')).toThrow(/invalid asset id/)
  })

  test('decodeAssetName falls back to hex for non printable names', () => {
    expect(decodeAssetName('000643b0' + Buffer.from('ref', 'utf8').toString('hex'))).toBe('000643b0726566')
    expect(decodeAssetName('4d494e')).toBe('MIN')
  })

  test('buildAssetId is the inverse of parseAssetId', () => {
    const { policyId, assetNameHex, assetName } = parseAssetId(DJED)
    expect(buildAssetId(policyId, assetName)).toBe(DJED)
    expect(buildAssetId(policyId, assetNameHex)).toBe(DJED)
    expect(buildAssetId(policyId, assetNameHex, 'hex')).toBe(DJED)
    expect(buildAssetId(policyId, assetName, 'utf8')).toBe(DJED)
    expect(buildAssetId(policyId)).toBe(DJED_POLICY)
    // ambiguous (hex-looking) utf8 name can be forced
    expect(buildAssetId(policyId, 'abcd', 'utf8')).toBe(DJED_POLICY + '61626364')
    expect(() => buildAssetId('short', 'x')).toThrow(/invalid policy id/)
  })

  test('isStakeAddress / lovelaceToAda', () => {
    expect(isStakeAddress(FALLBACK_STAKE_ADDRESS)).toBe(true)
    expect(isStakeAddress(MINSWAP_POOL)).toBe(false)
    expect(lovelaceToAda('2500000')).toBe(2.5)
    expect(lovelaceToAda(BigInt(1000000))).toBe(1)
  })

  test('getAssetDecimals prefers registry metadata, then on-chain metadata', () => {
    expect(getAssetDecimals({ metadata: { decimals: 6 }, onchain_metadata: { decimals: 0 } } as any)).toBe(6)
    expect(getAssetDecimals({ metadata: null, onchain_metadata: { decimals: '8' } } as any)).toBe(8)
    expect(getAssetDecimals({ metadata: { decimals: null }, onchain_metadata: null } as any)).toBeUndefined()
    expect(getAssetDecimals(null)).toBeUndefined()
  })

  test('Shelley slot offset matches the known epoch 208 boundary', () => {
    expect(SHELLEY_SLOT_OFFSET).toBe(1591566291)
  })
})

describe('chains.cardano config', () => {
  const saved: Record<string, string | undefined> = {}
  const keys = [
    'DEMETER_API_KEY', 'SDK_DEMETER_API_KEY', 'LLAMA_SDK_DEMETER_API_KEY',
    'CARDANO_BLOCKFROST', 'SDK_CARDANO_BLOCKFROST', 'LLAMA_SDK_CARDANO_BLOCKFROST',
  ]

  beforeEach(() => {
    keys.forEach(k => { saved[k] = process.env[k]; delete process.env[k] })
  })
  afterEach(() => {
    keys.forEach(k => {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    })
  })

  test('getApiKey throws when the env var is missing', () => {
    expect(() => getApiKey()).toThrow(/DEMETER_API_KEY/)
    process.env.DEMETER_API_KEY = 'test-key'
    expect(getApiKey()).toBe('test-key')
    process.env.DEMETER_API_KEY = ' , '
    expect(() => getApiKey()).toThrow(/DEMETER_API_KEY/)
  })

  test('DEMETER_API_KEY accepts a comma separated list, getApiKey picks one at random', () => {
    process.env.DEMETER_API_KEY = 'keya, keyb,,keyc '
    expect(getApiKeys()).toEqual(['keya', 'keyb', 'keyc'])
    const picked = new Set<string>()
    for (let i = 0; i < 200; i++) picked.add(getApiKey())
    expect([...picked].sort()).toEqual(['keya', 'keyb', 'keyc'])
  })

  test('endpoint defaults to Demeter mainnet, CARDANO_BLOCKFROST entries come first', () => {
    expect(getEndpoint()).toBe(DEFAULT_ENDPOINT)
    process.env.CARDANO_BLOCKFROST = 'https://a.example, https://b.example'
    expect(getEndpointList()).toEqual(['https://a.example', 'https://b.example', DEFAULT_ENDPOINT])
    expect(getEndpoint()).toBe('https://a.example')
    delete process.env.CARDANO_BLOCKFROST
    expect(getEndpoint()).toBe(DEFAULT_ENDPOINT)
  })
})

const liveDescribe = ensureApiKey() ? describe : describe.skip

liveDescribe('chains.cardano live (Demeter)', () => {
  jest.setTimeout(60_000)

  // Shared fixtures populated by earlier 1-request tests to avoid extra lookups
  let sampleStakeAddress: string | undefined
  let sampleNativeAsset: string | undefined
  let sampleTxHash: string | undefined
  let sampleDatumHash: string | undefined
  let latestBlock: Block | undefined

  // --- assets ---

  test('getAssetSupply for DJED', async () => {
    const { supply, decimals } = await getAssetSupply({ assetId: DJED })
    expect(supply).toMatch(/^\d+$/)
    expect(BigInt(supply) > BigInt(0)).toBe(true)
    if (decimals !== undefined) expect(decimals).toBe(6)
  })

  test('getAsset returns null for an unknown asset', async () => {
    expect(await getAsset({ assetId: DJED_POLICY + 'deadbeef' })).toBeNull()
  })

  test('getAssetAddresses (first page only)', async () => {
    const holders = await getAssetAddresses({ assetId: DJED, maxPages: 1 })
    expect(Array.isArray(holders)).toBe(true)
    expect(holders.length).toBeGreaterThan(0)
    expect(typeof holders[0].address).toBe('string')
    expect(holders[0].quantity).toMatch(/^\d+$/)
  })

  // --- addresses ---

  test('getAddress for a Minswap pool script address', async () => {
    const info = await getAddress({ address: MINSWAP_POOL })
    expect(info).not.toBeNull()
    expect(info!.address).toBe(MINSWAP_POOL)
    expect(Array.isArray(info!.amount)).toBe(true)
    if (info!.stake_address) sampleStakeAddress = info!.stake_address
  })

  test('getAdaBalance and getTokenBalance', async () => {
    const balance = await getAdaBalance({ address: MINSWAP_POOL })
    expect(balance).toMatch(/^\d+$/)
    const missing = await getTokenBalance({ address: MINSWAP_POOL, asset: DJED_POLICY + 'deadbeef' })
    expect(missing).toBe('0')
  })

  test('getAddressAssets returns an array with lovelace', async () => {
    const assets = await getAddressAssets({ address: MINSWAP_POOL })
    expect(Array.isArray(assets)).toBe(true)
    expect(assets.some(i => i.unit === 'lovelace')).toBe(true)
  })

  test('getAddressUtxos (first page only)', async () => {
    const utxos = await getAddressUtxos({ address: MINSWAP_POOL, maxPages: 1 })
    expect(Array.isArray(utxos)).toBe(true)
    expect(utxos.length).toBeGreaterThan(0)
    expect(typeof utxos[0].tx_hash).toBe('string')
    sampleNativeAsset = utxos.flatMap(u => u.amount).find(a => a.unit !== 'lovelace')?.unit
    sampleDatumHash = utxos.find(u => u.data_hash)?.data_hash ?? undefined
  })

  test('getAddressUtxosByAsset (first page only)', async () => {
    const asset = sampleNativeAsset ?? DJED
    const utxos = await getAddressUtxosByAsset({ address: MINSWAP_POOL, asset, maxPages: 1 })
    expect(Array.isArray(utxos)).toBe(true)
    if (sampleNativeAsset) {
      expect(utxos.length).toBeGreaterThan(0)
      expect(utxos[0].amount.some(a => a.unit === asset)).toBe(true)
    }
  })

  test('getAddressTransactions (first page only)', async () => {
    const txs = await getAddressTransactions({ address: MINSWAP_POOL, order: 'desc', maxPages: 1 })
    expect(Array.isArray(txs)).toBe(true)
    expect(txs.length).toBeGreaterThan(0)
    expect(typeof txs[0].tx_hash).toBe('string')
    sampleTxHash = txs[0].tx_hash
  })

  // --- transactions & scripts ---

  test('getTxUtxos', async () => {
    if (!sampleTxHash) {
      const txs = await getAddressTransactions({ address: MINSWAP_POOL, order: 'desc', maxPages: 1 })
      sampleTxHash = txs[0].tx_hash
    }
    const tx = await getTxUtxos({ txHash: sampleTxHash })
    expect(tx.hash).toBe(sampleTxHash)
    expect(Array.isArray(tx.inputs)).toBe(true)
    expect(Array.isArray(tx.outputs)).toBe(true)
  })

  test('getTxRedeemers', async () => {
    if (!sampleTxHash) {
      const txs = await getAddressTransactions({ address: MINSWAP_POOL, order: 'desc', maxPages: 1 })
      sampleTxHash = txs[0].tx_hash
    }
    const redeemers = await getTxRedeemers({ txHash: sampleTxHash })
    expect(Array.isArray(redeemers)).toBe(true)
  })

  test('getTxMetadata', async () => {
    if (!sampleTxHash) {
      const txs = await getAddressTransactions({ address: MINSWAP_POOL, order: 'desc', maxPages: 1 })
      sampleTxHash = txs[0].tx_hash
    }
    const metadata = await getTxMetadata({ txHash: sampleTxHash })
    expect(Array.isArray(metadata)).toBe(true)
  })

  test('getScriptDatum returns null for unknown hash (and json_value when present)', async () => {
    expect(await getScriptDatum({ datumHash: '0'.repeat(64) })).toBeNull()
    if (sampleDatumHash) {
      const datum = await getScriptDatum({ datumHash: sampleDatumHash })
      expect(datum).not.toBeNull()
      expect(datum).toHaveProperty('json_value')
    }
  })

  // --- accounts ---

  test('getAccountAddresses (first page only)', async () => {
    const stakeAddress = sampleStakeAddress ?? FALLBACK_STAKE_ADDRESS
    const addresses = await getAccountAddresses({ stakeAddress, maxPages: 1 })
    expect(Array.isArray(addresses)).toBe(true)
    expect(addresses.length).toBeGreaterThan(0)
  })

  // --- blocks & epochs ---

  test('getLatestBlock', async () => {
    const block = await getLatestBlock()
    expect(block.number).toBeGreaterThan(0)
    expect(block.timestamp).toBeGreaterThan(1596059091)
    expect(typeof block.hash).toBe('string')
    latestBlock = block
  })

  test('getBlock and getBlockBySlot', async () => {
    const ref = latestBlock ?? await getLatestBlock()
    const byHeight = await getBlock({ hashOrNumber: ref.number })
    expect(byHeight?.hash).toBe(ref.hash)
    const bySlot = await getBlockBySlot({ slot: ref.slot })
    expect(bySlot?.hash).toBe(ref.hash)
  })

  test('getEpoch', async () => {
    const epoch = await getEpoch()
    expect(epoch.epoch).toBeGreaterThan(0)
  })

  test('getBlockAtTimestamp returns the last block at or before the timestamp', async () => {
    const timestamp = 1700000000 // 2023-11-14
    const block = await getBlockAtTimestamp({ timestamp })
    expect(block.timestamp).toBeLessThanOrEqual(timestamp)
    expect(block.timestamp).toBeGreaterThan(timestamp - 3600)
    expect(block.number).toBeGreaterThan(0)
    // Shelley formula check: block slot maps back to its own time
    expect(block.slot + SHELLEY_SLOT_OFFSET).toBe(block.timestamp)
  })
})
