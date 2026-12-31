import axios from 'axios'
import { JsonRpcProvider } from 'ethers'
import { LlamaProvider, providers } from './LlamaProvider'
import { getLogs } from './logs'
import { isRpcPoolFailure } from '../abi/rpcCall'
import { setProvider } from '../general'

describe('LlamaProvider getLogs runner selection', () => {
  const originalSkipRpcCheck = process.env.SKIP_RPC_CHECK

  beforeAll(() => {
    process.env.SKIP_RPC_CHECK = 'true'
  })

  afterEach(() => {
    jest.restoreAllMocks()
    delete providers.ethereum
  })

  afterAll(() => {
    if (originalSkipRpcCheck === undefined) delete process.env.SKIP_RPC_CHECK
    else process.env.SKIP_RPC_CHECK = originalSkipRpcCheck
  })

  test('tries each RPC once and does not re-add llamarpc for getLogs', async () => {
    const urls = [
      'https://llamarpc.com',
      ...Array.from({ length: 8 }, (_, i) => `https://rpc${i}.example`),
    ]
    const provider = new LlamaProvider({
      providers: urls.map(url => ({ url, provider: new JsonRpcProvider(url) })),
      archivalRPCs: [],
      chainId: 1,
      chainName: 'ethereum',
    }, { cacheTimeout: 5_000, quorum: 1, eventQuorum: 1 })
    const post = jest.spyOn(axios, 'post').mockRejectedValue(new Error('rpc down'))

    await expect(provider._performAction('getLogs', [{
      fromBlock: 1,
      toBlock: 2,
      address: '0x0000000000000000000000000000000000000000',
      topics: [],
    }], 100)).rejects.toMatchObject({ llamaRPCError: true })

    const called = post.mock.calls.map(([url]) => url)
    expect(called).toHaveLength(8)
    expect(new Set(called).size).toBe(called.length)
    expect(called).not.toContain('https://llamarpc.com')
  })

  test('tries the first archival RPC before other getLogs runners', async () => {
    const archivalURL = 'https://archive.example'
    const provider = new LlamaProvider({
      providers: ['https://rpc1.example', 'https://rpc2.example'].map(url => ({
        url,
        provider: new JsonRpcProvider(url),
      })),
      archivalRPCs: [{ url: archivalURL, provider: new JsonRpcProvider(archivalURL) }],
      chainId: 1,
      chainName: 'ethereum',
    }, { cacheTimeout: 5_000, quorum: 1, eventQuorum: 1 })
    const post = jest.spyOn(axios, 'post').mockRejectedValue(new Error('rpc down'))

    await expect(provider._performAction('getLogs', [{
      fromBlock: 1,
      toBlock: 2,
      address: '0x0000000000000000000000000000000000000000',
      topics: [],
    }], 1)).rejects.toMatchObject({ llamaRPCError: true })

    expect(post).toHaveBeenCalledTimes(1)
    expect(post.mock.calls[0][0]).toBe(archivalURL)
  })

  test('calls each distinct URL once when the regular RPC list repeats an entry', async () => {
    const provider = new LlamaProvider({
      providers: ['https://rpc1.example', 'https://rpc1.example', 'https://rpc2.example'].map(url => ({
        url,
        provider: new JsonRpcProvider(url),
      })),
      archivalRPCs: [],
      chainId: 1,
      chainName: 'ethereum',
    }, { cacheTimeout: 5_000, quorum: 1, eventQuorum: 1 })
    const post = jest.spyOn(axios, 'post').mockRejectedValue(new Error('rpc down'))

    await expect(provider._performAction('getLogs', [{
      fromBlock: 1,
      toBlock: 2,
      address: '0x0000000000000000000000000000000000000000',
      topics: [],
    }], 100)).rejects.toMatchObject({ llamaRPCError: true })

    expect(post.mock.calls.map(([url]) => url)).toEqual(['https://rpc1.example', 'https://rpc2.example'])
  })

  test('calls a URL once when it is both an archival and a regular RPC', async () => {
    const shared = 'https://shared.example'
    const provider = new LlamaProvider({
      providers: [shared, 'https://rpc2.example'].map(url => ({
        url,
        provider: new JsonRpcProvider(url),
      })),
      archivalRPCs: [{ url: shared, provider: new JsonRpcProvider(shared) }],
      chainId: 1,
      chainName: 'ethereum',
    }, { cacheTimeout: 5_000, quorum: 1, eventQuorum: 1 })
    const post = jest.spyOn(axios, 'post').mockRejectedValue(new Error('rpc down'))

    await expect(provider._performAction('getLogs', [{
      fromBlock: 1,
      toBlock: 2,
      address: '0x0000000000000000000000000000000000000000',
      topics: [],
    }], 100)).rejects.toMatchObject({ llamaRPCError: true })

    const called = post.mock.calls.map(([url]) => url)
    expect(called).toEqual([shared, 'https://rpc2.example'])
  })

  test('stops at the production seven attempts', async () => {
    const urls = Array.from({ length: 10 }, (_, i) => `https://rpc${i}.example`)
    const provider = new LlamaProvider({
      providers: urls.map(url => ({ url, provider: new JsonRpcProvider(url) })),
      archivalRPCs: [],
      chainId: 1,
      chainName: 'ethereum',
    }, { cacheTimeout: 5_000, quorum: 1, eventQuorum: 1 })
    const post = jest.spyOn(axios, 'post').mockRejectedValue(new Error('rpc down'))

    await expect(provider.getLogs({
      fromBlock: 1,
      toBlock: 2,
      address: '0x0000000000000000000000000000000000000000',
      topics: [],
    })).rejects.toMatchObject({ llamaRPCError: true })

    const called = post.mock.calls.map(([url]) => url)
    expect(called).toHaveLength(7)
    expect(new Set(called).size).toBe(7)
  })

  test('keeps the reason an rpc states in the body of a non-2xx answer', async () => {
    const provider = new LlamaProvider({
      providers: ['https://drpc.example', 'https://sentio.example', 'https://erpc.example'].map(url => ({
        url,
        provider: new JsonRpcProvider(url),
      })),
      archivalRPCs: [],
      chainId: 1,
      chainName: 'ethereum',
    }, { cacheTimeout: 5_000, quorum: 1, eventQuorum: 1 })
    const httpError = (status: number, data: any) => Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data } })
    jest.spyOn(axios, 'post').mockImplementation(async (url: any) => {
      if (String(url) === 'https://drpc.example')
        throw httpError(400, { id: 1, jsonrpc: '2.0', error: { message: 'ranges over 100 blocks are not supported on free plan', code: 35 } })
      if (String(url) === 'https://sentio.example')
        throw httpError(429, { code: 8, message: 'public eth_getLogs is limited to 100 blocks', details: [] })
      return {
        data: {
          jsonrpc: '2.0', id: 1,
          error: { code: -32012, message: 'getLogs request exceeded max allowed range', data: { details: { requestRange: 200001, maxAllowedRange: 3000 } } },
        },
      } as any
    })

    const failure: any = await provider.getLogs({ fromBlock: 1, toBlock: 200001, topics: [] }).catch(e => e)
    expect(failure.llamaRPCError).toBe(true)
    const byHost = Object.fromEntries(failure.errors.map((i: any) => [i.host, i]))
    expect(byHost['https://drpc.example']).toMatchObject({ jsonRpcError: false, error: 'Request failed with status code 400: ranges over 100 blocks are not supported on free plan' })
    expect(byHost['https://sentio.example']).toMatchObject({ jsonRpcError: false, error: 'Request failed with status code 429: public eth_getLogs is limited to 100 blocks' })
    expect(byHost['https://erpc.example']).toMatchObject({ jsonRpcError: true, data: { details: { maxAllowedRange: 3000 } } })
  })

  test('preserves error.data on HTTP 4xx JSON-RPC envelopes and plain-text 4xx bodies', async () => {
    const provider = new LlamaProvider({
      providers: ['https://tenderly.example', 'https://plaintext.example', 'https://html.example'].map(url => ({
        url,
        provider: new JsonRpcProvider(url),
      })),
      archivalRPCs: [],
      chainId: 1,
      chainName: 'ethereum',
    }, { cacheTimeout: 5_000, quorum: 1, eventQuorum: 1 })
    const httpError = (status: number, data: any) => Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data } })
    jest.spyOn(axios, 'post').mockImplementation(async (url: any) => {
      if (String(url) === 'https://tenderly.example')
        throw httpError(400, { jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'invalid params', data: 'Block range too large: maximum 9000 blocks' } })
      if (String(url) === 'https://plaintext.example')
        throw httpError(400, 'Block range too large: max 500 blocks')
      throw httpError(502, '<!DOCTYPE html><html>Bad Gateway</html>')
    })

    const failure: any = await provider.getLogs({ fromBlock: 1, toBlock: 200001, topics: [] }).catch(e => e)
    const byHost = Object.fromEntries(failure.errors.map((i: any) => [i.host, i]))
    expect(byHost['https://tenderly.example']).toMatchObject({ jsonRpcError: false, error: 'Request failed with status code 400: invalid params', data: 'Block range too large: maximum 9000 blocks' })
    expect(byHost['https://plaintext.example']).toMatchObject({ jsonRpcError: false, error: 'Request failed with status code 400: Block range too large: max 500 blocks' })
    expect(byHost['https://html.example']).toMatchObject({ jsonRpcError: false, error: 'Request failed with status code 502' })
  })

  test('does not mutate caller filter bounds and sends valid hex on failover retry', async () => {
    const provider = new LlamaProvider({
      providers: ['https://rpc1.example', 'https://rpc2.example'].map(url => ({
        url,
        provider: new JsonRpcProvider(url),
      })),
      archivalRPCs: [],
      chainId: 1,
      chainName: 'ethereum',
    }, { cacheTimeout: 5_000, quorum: 1, eventQuorum: 1 })
    const post = jest.spyOn(axios, 'post').mockImplementation(async (url: any) => {
      if (String(url) === 'https://rpc1.example') throw new Error('rpc down')
      return { data: { result: [] } } as any
    })

    const filter = {
      fromBlock: 1000,
      toBlock: 2000,
      address: '0x0000000000000000000000000000000000000000',
      topics: [],
    }

    await expect(provider.getLogs(filter)).resolves.toEqual([])
    expect(filter.fromBlock).toBe(1000)
    expect(filter.toBlock).toBe(2000)
    expect(post).toHaveBeenCalledTimes(2)
    expect((post.mock.calls[0][1] as any).params[0]).toMatchObject({ fromBlock: '0x3e8', toBlock: '0x7d0' })
    expect((post.mock.calls[1][1] as any).params[0]).toMatchObject({ fromBlock: '0x3e8', toBlock: '0x7d0' })
  })

  test('tries every archival RPC before the regular ones, the verified ones first', async () => {
    const entry = (url: string) => ({ url, provider: new JsonRpcProvider(url) })
    const list = (name: string, count: number) => Array.from({ length: count }, (_, i) => entry(`https://${name}${i}.example`))
    const provider = new LlamaProvider({
      providers: list('regular', 5), archivalRPCs: list('archive', 2), chainId: 1, chainName: 'ethereum',
    }, { cacheTimeout: 5_000, quorum: 1, eventQuorum: 1 })
    provider.reserveArchivalRPCs = list('reserve', 2)
    const post = jest.spyOn(axios, 'post').mockRejectedValue(new Error('missing trie node'))
    const filter = { fromBlock: 1, toBlock: 2, address: '0x0000000000000000000000000000000000000000', topics: [] }

    await expect(provider.getLogs(filter)).rejects.toMatchObject({ llamaRPCError: true })

    const called = post.mock.calls.map(([url]) => url.slice('https://'.length, -'.example'.length))
    expect(called.slice(0, 2)).toEqual(['archive0', 'archive1'])
    expect(called.slice(2, 4).sort()).toEqual(['reserve0', 'reserve1'])
    expect(called.slice(4).every(name => name.startsWith('regular'))).toBe(true)
    expect(called).toHaveLength(7)
  })

  describe('order', () => {
    const entry = (name: string) => ({ url: `https://${name}.example`, provider: new JsonRpcProvider(`https://${name}.example`) })
    const filter = { fromBlock: 1, toBlock: 2, address: '0x0000000000000000000000000000000000000000', topics: [] }
    const order = async (lists: { regular: string[], archive?: string[], reserveArchive?: string[], cooling?: string[] }) => {
      const provider = new LlamaProvider({
        providers: lists.regular.map(entry), archivalRPCs: (lists.archive ?? []).map(entry), chainId: 1, chainName: 'ethereum',
      }, { cacheTimeout: 5_000, quorum: 1, eventQuorum: 1 })
      provider.reserveArchivalRPCs = (lists.reserveArchive ?? []).map(entry)
      for (const name of lists.cooling ?? []) provider.rpcCooldownUntil[`https://${name}.example`] = Date.now() + 60_000
      const post = jest.spyOn(axios, 'post').mockReset().mockRejectedValue(new Error('missing trie node'))
      await expect(provider.getLogs(filter)).rejects.toMatchObject({ llamaRPCError: true })
      return post.mock.calls.map(([url]) => url.slice('https://'.length, -'.example'.length))
    }

    test('an unchecked archival RPC goes first when none is verified, unless it is failing', async () => {
      expect(await order({ regular: ['a', 'b'], reserveArchive: ['x'] })).toEqual(['x', expect.any(String), expect.any(String)])
      expect((await order({ regular: ['a', 'b'], reserveArchive: ['x'], cooling: ['x'] }))[0]).toBe('a')
    })

    test('an RPC that is both regular and archival keeps its archival place, and is tried once', async () => {
      const called = await order({ regular: ['a', 'both', 'b'], archive: ['x'], reserveArchive: ['both'] })
      expect(called.slice(0, 2)).toEqual(['x', 'both'])
      expect(called).toHaveLength(4)
    })

    test('RPC_NO_PLAYING_AROUND keeps the configured order', async () => {
      const before = process.env.RPC_NO_PLAYING_AROUND
      process.env.RPC_NO_PLAYING_AROUND = 'true'
      try {
        const lists = { archive: ['x0', 'x1', 'x2'], reserveArchive: ['y0', 'y1'], regular: ['a', 'b'] } // 7 is the most it tries
        for (let i = 0; i < 5; i++) expect(await order(lists)).toEqual([...lists.archive, ...lists.reserveArchive, ...lists.regular])
      } finally {
        if (before === undefined) delete process.env.RPC_NO_PLAYING_AROUND
        else process.env.RPC_NO_PLAYING_AROUND = before
      }
    })
  })

  describe('every RPC gives the same error', () => {
    const jsonRpc = (code: number, message: string) => async () => ({ data: { jsonrpc: '2.0', id: 1, error: { code, message } } })
    const http = (status: number) => async () => { throw Object.assign(new Error('slow down'), { response: { status } }) }
    const newProvider = () => new LlamaProvider({
      providers: ['a', 'b'].map(name => ({ url: `https://${name}.example`, provider: new JsonRpcProvider(`https://${name}.example`) })),
      archivalRPCs: [], chainId: 1, chainName: 'ethereum',
    }, { cacheTimeout: 5_000, quorum: 1, eventQuorum: 1 })

    test.each([
      { name: 'JSON-RPC code 429', answer: jsonRpc(429, 'Your app has exceeded its capacity'), poolFailure: true },
      { name: 'HTTP status 429', answer: http(429), poolFailure: true },
      { name: 'a used up quota', answer: jsonRpc(-32005, 'daily request limit exceeded'), poolFailure: true },
      { name: 'rate-limit in the message', answer: jsonRpc(-32005, 'rate-limit exceeded'), poolFailure: true },
      { name: 'a revert that mentions a rate limit', answer: jsonRpc(3, 'execution reverted: rate limit exceeded'), poolFailure: false },
      { name: 'an answer that is too large', answer: jsonRpc(-32000, 'response size exceeded'), poolFailure: false },
    ])('$name counts as a pool failure: $poolFailure', async ({ answer, poolFailure }) => {
      jest.spyOn(axios, 'post').mockImplementation(answer as any)
      const error = await newProvider().call({ to: '0x0000000000000000000000000000000000000001', data: '0x01' }).catch(e => e)
      expect(error.errors.length).toBeGreaterThan(0)
      expect(isRpcPoolFailure(error)).toBe(poolFailure)
    })

    test.each([
      { name: 'code 429', code: 429, message: 'Your app has exceeded its capacity' },
      { name: 'a used up quota', code: -32005, message: 'Your quota exceeds the limit' },
    ])('a batch of log targets is not split when every RPC answers with $name', async ({ code, message }) => {
      const post = jest.spyOn(axios, 'post').mockImplementation(jsonRpc(code, message) as any)
      setProvider('ethereum', newProvider() as any)
      const targets = [1, 2, 3].map(i => `0x${String(i).repeat(40)}`)
      await expect(getLogs({
        chain: 'ethereum', targets, topics: [`0x${'a'.repeat(64)}`], fromBlock: 500, toBlock: 600, skipIndexer: true, skipCache: true, entireLog: true,
      })).rejects.toThrow(message)
      const addresses = post.mock.calls.map(([, body]: any) => body).filter(body => body.method === 'eth_getLogs').map(body => body.params[0].address)
      expect(addresses).toHaveLength(2)
      expect(addresses.every(Array.isArray)).toBe(true)
    })
  })
})
