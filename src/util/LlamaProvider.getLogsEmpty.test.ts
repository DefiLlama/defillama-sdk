import axios from 'axios'
import { JsonRpcProvider } from 'ethers'
import { LlamaProvider } from './LlamaProvider'

// SDK #302: a pruned node can answer eth_getLogs for an old range with []
// and no error. An empty result must therefore be corroborated by a second
// runner before it is accepted; two empties confirm a true zero-log range.

const FILTER = {
  fromBlock: 1000,
  toBlock: 2000,
  address: '0x0000000000000000000000000000000000000000',
  topics: [],
}

const ONE_LOG = [{
  blockNumber: '0x3e9',
  transactionIndex: '0x0',
  logIndex: '0x0',
  address: '0x0000000000000000000000000000000000000000',
  topics: [],
  data: '0x',
  transactionHash: '0x' + '1'.repeat(64),
  blockHash: '0x' + '2'.repeat(64),
}]

function makeProvider(urls: string[]) {
  return new LlamaProvider({
    providers: urls.map(url => ({ url, provider: new JsonRpcProvider(url) })),
    archivalRPCs: [],
    chainId: 1,
    chainName: 'ethereum',
  }, { cacheTimeout: 5_000, quorum: 1, eventQuorum: 1 })
}

// results maps url -> 'empty' | 'logs' | 'error'; anything else throws
function mockRpcs(results: Record<string, 'empty' | 'logs' | 'error'>) {
  return jest.spyOn(axios, 'post').mockImplementation(async (url: any) => {
    const kind = results[String(url)]
    if (kind === undefined) throw new Error(`unexpected RPC ${url}`)
    if (kind === 'error') throw new Error('rpc down')
    return { data: { result: kind === 'empty' ? [] : ONE_LOG.map(i => ({ ...i })) } } as any
  })
}

function calledUrls(post: jest.SpyInstance) {
  return post.mock.calls.map(([url]) => url)
}

describe('LlamaProvider getLogs empty-result corroboration', () => {
  const originalSkipRpcCheck = process.env.SKIP_RPC_CHECK

  beforeAll(() => {
    process.env.SKIP_RPC_CHECK = 'true'
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  afterAll(() => {
    if (originalSkipRpcCheck === undefined) delete process.env.SKIP_RPC_CHECK
    else process.env.SKIP_RPC_CHECK = originalSkipRpcCheck
  })

  test('empty from the first RPC is not accepted when a second RPC returns logs', async () => {
    const provider = makeProvider(['https://rpc1.example', 'https://rpc2.example'])
    const post = mockRpcs({ 'https://rpc1.example': 'empty', 'https://rpc2.example': 'logs' })

    const logs = await provider.getLogs({ ...FILTER })

    expect(logs).toHaveLength(1)
    expect(logs[0].blockNumber).toBe(1001)
    expect(calledUrls(post)).toEqual(['https://rpc1.example', 'https://rpc2.example'])
    // the retry must re-send numeric bounds as hex, never double-hexed 0x0x..
    const secondParams = (post.mock.calls[1][1] as any).params[0]
    expect(secondParams.fromBlock).toBe('0x3e8')
    expect(secondParams.toBlock).toBe('0x7d0')
  })

  test('two empty answers confirm a true zero-log range and return [] without throwing', async () => {
    const provider = makeProvider(['https://rpc1.example', 'https://rpc2.example'])
    const post = mockRpcs({ 'https://rpc1.example': 'empty', 'https://rpc2.example': 'empty' })

    await expect(provider.getLogs({ ...FILTER })).resolves.toEqual([])

    expect(calledUrls(post)).toEqual(['https://rpc1.example', 'https://rpc2.example'])
  })

  test('non-empty from the first RPC returns immediately with a single request', async () => {
    const provider = makeProvider(['https://rpc1.example', 'https://rpc2.example'])
    const post = mockRpcs({ 'https://rpc1.example': 'logs' })

    const logs = await provider.getLogs({ ...FILTER })

    expect(logs).toHaveLength(1)
    expect(post).toHaveBeenCalledTimes(1)
  })

  test('a single RPC returning [] still returns [] (no corroboration available)', async () => {
    const provider = makeProvider(['https://rpc1.example'])
    const post = mockRpcs({ 'https://rpc1.example': 'empty' })

    await expect(provider.getLogs({ ...FILTER })).resolves.toEqual([])

    expect(post).toHaveBeenCalledTimes(1)
  })

  test('first RPC throws, second returns []: corroborated empty still returns []', async () => {
    const provider = makeProvider(['https://rpc1.example', 'https://rpc2.example'])
    const post = mockRpcs({ 'https://rpc1.example': 'error', 'https://rpc2.example': 'empty' })

    await expect(provider.getLogs({ ...FILTER })).resolves.toEqual([])

    expect(calledUrls(post)).toEqual(['https://rpc1.example', 'https://rpc2.example'])
  })

  test('first RPC empty, second throws: the empty answer beats a total failure', async () => {
    const provider = makeProvider(['https://rpc1.example', 'https://rpc2.example'])
    mockRpcs({ 'https://rpc1.example': 'empty', 'https://rpc2.example': 'error' })

    await expect(provider.getLogs({ ...FILTER })).resolves.toEqual([])
  })
})
