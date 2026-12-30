import axios from 'axios'
import { getProvider } from './LlamaProvider'

jest.mock('axios', () => ({ post: jest.fn() }))

const post = axios.post as jest.Mock

// Multicall3 getBlockNumber(), the probe a historical read sends once per rpc
const PROBE_DATA = '0x42cbb15c'
const TARGET = '0x0000000000000000000000000000000000000001'
const HEAD = 1000

const word = (n: number) => '0x' + n.toString(16).padStart(64, '0')

type Node = { readFails?: boolean, head?: number, probe: (block: number, attempt: number) => string | Error, answer: string }

let nodes: Record<string, Node>
let chainCounter = 0

// every test gets its own chain key, so the provider (and what it learned about its rpcs) is not shared between tests
function providerFor(urls: string[]) {
  const chain = `testblocktag${++chainCounter}`
  process.env[`${chain.toUpperCase()}_RPC`] = urls.join(',')
  return getProvider(chain as any) as any
}

const probes = (url: string) => post.mock.calls.filter(([u, body]) => u === url && body.method === 'eth_call' && body.params[0].data === PROBE_DATA).length
const reads = (url: string) => post.mock.calls.filter(([u, body]) => u === url && !(body.method === 'eth_call' && body.params[0].data === PROBE_DATA) && body.method !== 'eth_blockNumber').length

beforeAll(() => {
  process.env.SKIP_RPC_CHECK = 'true' // keep the request count to the probe and the read itself
  process.env.RPC_NO_PLAYING_AROUND = 'true' // keep the listed order, so the first rpc is always tried first
})

beforeEach(() => {
  jest.clearAllMocks()
  const attempts: Record<string, number> = {}
  post.mockImplementation(async (url: string, body: any) => {
    const node = nodes[url]
    if (body.method === 'eth_blockNumber') return { data: { jsonrpc: '2.0', id: 1, result: '0x' + (node.head ?? HEAD).toString(16) } }
    if (body.method === 'eth_call' && body.params[0].data === PROBE_DATA) {
      attempts[url] = (attempts[url] ?? 0) + 1
      const out = node.probe(parseInt(body.params[1], 16), attempts[url])
      if (out instanceof Error) throw out
      return { data: { jsonrpc: '2.0', id: 1, result: out } }
    }
    if (node.readFails) return { data: { jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'header not found' } } }
    return { data: { jsonrpc: '2.0', id: 1, result: node.answer } }
  })
})

const atHead = () => word(HEAD)
const atBlock = (block: number) => word(block)

test('a historical eth_call is not served by an rpc that executes it at the latest block when another rpc can', async () => {
  nodes = {
    'https://latest.example': { probe: atHead, answer: word(111) },
    'https://archive.example': { probe: atBlock, answer: word(222) },
  }
  const out = await providerFor(['https://latest.example', 'https://archive.example']).call({ to: TARGET, data: '0x01', blockTag: 100 })
  expect(out).toBe(word(222))
  expect(reads('https://latest.example')).toBe(0)
})

test('a historical getBalance is not served by an rpc that executes it at the latest block when another rpc can', async () => {
  nodes = {
    'https://latest.example': { probe: atHead, answer: '0x5' },
    'https://archive.example': { probe: atBlock, answer: '0x7' },
  }
  const out = await providerFor(['https://latest.example', 'https://archive.example']).getBalance(TARGET, 100)
  expect(out).toBe('7')
  expect(reads('https://latest.example')).toBe(0)
})

test('an rpc that executes at the requested block serves the call and the next rpc is not contacted', async () => {
  nodes = {
    'https://archive.example': { probe: atBlock, answer: word(222) },
    'https://latest.example': { probe: atHead, answer: word(111) },
  }
  const out = await providerFor(['https://archive.example', 'https://latest.example']).call({ to: TARGET, data: '0x01', blockTag: 100 })
  expect(out).toBe(word(222))
  expect(post.mock.calls.some(([u]) => u === 'https://latest.example')).toBe(false)
})

test('each rpc is probed once, also when historical calls run concurrently', async () => {
  nodes = {
    'https://latest.example': { probe: atHead, answer: word(111) },
    'https://archive.example': { probe: atBlock, answer: word(222) },
  }
  const p = providerFor(['https://latest.example', 'https://archive.example'])
  await Promise.all([
    p.call({ to: TARGET, data: '0x01', blockTag: 100 }),
    p.call({ to: TARGET, data: '0x02', blockTag: 100 }),
  ])
  await p.call({ to: TARGET, data: '0x03', blockTag: 200 })
  expect(probes('https://latest.example')).toBe(1)
  expect(probes('https://archive.example')).toBe(1)
  expect(reads('https://archive.example')).toBe(3)
})

test('a call at latest sends no probe', async () => {
  nodes = {
    'https://latest.example': { probe: atHead, answer: word(111) },
  }
  const out = await providerFor(['https://latest.example']).call({ to: TARGET, data: '0x01' })
  expect(out).toBe(word(111))
  expect(probes('https://latest.example')).toBe(0)
})

test('when every rpc executes at the latest block, the call is still served as before', async () => {
  nodes = {
    'https://latest-a.example': { probe: atHead, answer: word(111) },
    'https://latest-b.example': { probe: atHead, answer: word(333) },
  }
  const out = await providerFor(['https://latest-a.example', 'https://latest-b.example']).call({ to: TARGET, data: '0x01', blockTag: 100 })
  expect(out).toBe(word(111))
})

test('an rpc that runs the call in the next block context (N + 1) is not put last', async () => {
  nodes = {
    'https://next.example': { probe: (block) => word(block + 1), answer: word(444) },
    'https://archive.example': { probe: atBlock, answer: word(222) },
  }
  const out = await providerFor(['https://next.example', 'https://archive.example']).call({ to: TARGET, data: '0x01', blockTag: 100 })
  expect(out).toBe(word(444))
})

test('a block within a few blocks of the head is not used to judge the rpc', async () => {
  nodes = {
    'https://latest.example': { probe: atHead, answer: word(111) },
    'https://archive.example': { probe: atBlock, answer: word(222) },
  }
  const out = await providerFor(['https://latest.example', 'https://archive.example']).call({ to: TARGET, data: '0x01', blockTag: HEAD - 5 })
  expect(out).toBe(word(111))
})

test('a block near the head is not judged and not probed again, an older block still finds the rpc out', async () => {
  nodes = {
    'https://latest.example': { probe: atHead, answer: word(111) },
    'https://archive.example': { probe: atBlock, answer: word(222) },
  }
  const p = providerFor(['https://latest.example', 'https://archive.example'])
  expect(await p.call({ to: TARGET, data: '0x01', blockTag: HEAD - 5 })).toBe(word(111))
  expect(await p.call({ to: TARGET, data: '0x02', blockTag: HEAD - 3 })).toBe(word(111))
  expect(probes('https://latest.example')).toBe(1)
  expect(await p.call({ to: TARGET, data: '0x03', blockTag: 100 })).toBe(word(222))
  expect(probes('https://latest.example')).toBe(2)
})

test('cached near-head skip expires as the chain advances', async () => {
  let currentHead = HEAD
  nodes = {
    'https://latest.example': { get head() { return currentHead }, probe: () => word(currentHead), answer: word(111) },
    'https://archive.example': { get head() { return currentHead }, probe: atBlock, answer: word(222) },
  }
  const p = providerFor(['https://latest.example', 'https://archive.example'])
  const nowSpy = jest.spyOn(Date, 'now')
  try {
    nowSpy.mockReturnValue(1_000_000)
    expect(await p.call({ to: TARGET, data: '0x01', blockTag: HEAD - 5 })).toBe(word(111))
    expect(probes('https://latest.example')).toBe(1)

    // chain moves well past HEAD and TTL elapses; block HEAD + 100 is now historical
    currentHead = HEAD + 5000
    nowSpy.mockReturnValue(1_000_000 + 61_000)
    expect(await p.call({ to: TARGET, data: '0x02', blockTag: HEAD + 100 })).toBe(word(222))
    expect(probes('https://latest.example')).toBe(2)
  } finally {
    nowSpy.mockRestore()
  }
})

test('an rpc that executes at the latest block is still tried last when the other rpcs fail', async () => {
  nodes = {
    'https://latest.example': { probe: atHead, answer: word(111) },
    'https://down.example': { readFails: true, probe: atBlock, answer: word(222) },
  }
  const out = await providerFor(['https://latest.example', 'https://down.example']).call({ to: TARGET, data: '0x01', blockTag: 100 })
  expect(out).toBe(word(111))
  const readOrder = post.mock.calls.filter(([, body]) => !(body.method === 'eth_call' && body.params[0].data === PROBE_DATA) && body.method !== 'eth_blockNumber').map(([u]) => u)
  expect(readOrder).toEqual(['https://down.example', 'https://latest.example'])
})

test('a block number from another chain (Arbitrum-family block.number is the parent chain block) is not taken for the head', async () => {
  nodes = {
    'https://orbit.example': { probe: () => word(50), answer: word(555) },
    'https://archive.example': { probe: atBlock, answer: word(222) },
  }
  const out = await providerFor(['https://orbit.example', 'https://archive.example']).call({ to: TARGET, data: '0x01', blockTag: 100 })
  expect(out).toBe(word(555))
})

test('an empty probe answer (no Multicall3 at that block) does not put the rpc last', async () => {
  nodes = {
    'https://archive.example': { probe: () => '0x', answer: word(222) },
    'https://other.example': { probe: atBlock, answer: word(666) },
  }
  const out = await providerFor(['https://archive.example', 'https://other.example']).call({ to: TARGET, data: '0x01', blockTag: 100 })
  expect(out).toBe(word(222))
})

test('an rpc whose probe fails is tried after the others for that read only, and probed again on the next one', async () => {
  nodes = {
    'https://flaky.example': { probe: (block, attempt) => attempt === 1 ? new Error('socket hang up') : word(block), answer: word(777) },
    'https://archive.example': { probe: atBlock, answer: word(222) },
  }
  const p = providerFor(['https://flaky.example', 'https://archive.example'])
  expect(await p.call({ to: TARGET, data: '0x01', blockTag: 100 })).toBe(word(222))
  expect(await p.call({ to: TARGET, data: '0x02', blockTag: 200 })).toBe(word(777))
  expect(probes('https://flaky.example')).toBe(2)
})

test('an rpc whose probe keeps failing is probed at most 3 times', async () => {
  nodes = {
    'https://pruned.example': { probe: () => new Error('missing trie node'), answer: word(999) },
    'https://archive.example': { probe: atBlock, answer: word(222) },
  }
  const p = providerFor(['https://pruned.example', 'https://archive.example'])
  const out = []
  for (const block of [100, 200, 300, 400, 500]) out.push(await p.call({ to: TARGET, data: '0x01', blockTag: block }))
  expect(probes('https://pruned.example')).toBe(3)
  expect(out).toEqual([word(222), word(222), word(222), word(999), word(999)])
})

test('parallel reads on an rpc whose probe fails send one probe and try that rpc last', async () => {
  nodes = {
    'https://pruned.example': { probe: () => new Error('missing trie node'), answer: word(999) },
    'https://archive.example': { probe: atBlock, answer: word(222) },
  }
  const p = providerFor(['https://pruned.example', 'https://archive.example'])
  const out = await Promise.all([100, 200, 300, 400, 500].map(block => p.call({ to: TARGET, data: '0x01', blockTag: block })))
  expect(probes('https://pruned.example')).toBe(1)
  expect(out).toEqual([word(222), word(222), word(222), word(222), word(222)])
})

test('parallel reads at older blocks, waiting on a probe near the head, send one more probe between them', async () => {
  nodes = {
    'https://latest.example': { probe: atHead, answer: word(111) },
    'https://archive.example': { probe: atBlock, answer: word(222) },
  }
  const p = providerFor(['https://latest.example', 'https://archive.example'])
  const out = await Promise.all([HEAD - 5, 100, 200, 300].map(block => p.call({ to: TARGET, data: '0x01', blockTag: block })))
  expect(probes('https://latest.example')).toBe(2)
  expect(out).toEqual([word(111), word(222), word(222), word(222)])
})

test('a hex block tag is judged like a number', async () => {
  nodes = {
    'https://latest.example': { probe: atHead, answer: word(111) },
    'https://archive.example': { probe: atBlock, answer: word(222) },
  }
  const out = await providerFor(['https://latest.example', 'https://archive.example']).call({ to: TARGET, data: '0x01', blockTag: '0x64' })
  expect(out).toBe(word(222))
})

test('a named block tag (finalized) sends no probe', async () => {
  nodes = {
    'https://latest.example': { probe: atHead, answer: word(111) },
  }
  const out = await providerFor(['https://latest.example']).call({ to: TARGET, data: '0x01', blockTag: 'finalized' })
  expect(out).toBe(word(111))
  expect(probes('https://latest.example')).toBe(0)
})

test('the rpcs after one whose read failed are still probed at the block asked for', async () => {
  nodes = {
    'https://broken-read.example': { readFails: true, probe: atBlock, answer: word(0) },
    'https://latest-a.example': { probe: atHead, answer: word(111) },
    'https://latest-b.example': { probe: atHead, answer: word(333) },
  }
  await providerFor(['https://broken-read.example', 'https://latest-a.example', 'https://latest-b.example']).call({ to: TARGET, data: '0x01', blockTag: 100 })
  expect(probes('https://latest-a.example')).toBe(1)
  expect(probes('https://latest-b.example')).toBe(1)
})

test.each([HEAD, HEAD - 1])('a first numeric read at %s does not mark a tag-ignoring rpc honest for older blocks', async (nearHeadBlock) => {
  nodes = {
    'https://latest.example': { probe: atHead, answer: word(111) },
    'https://archive.example': { probe: atBlock, answer: word(222) },
  }
  const p = providerFor(['https://latest.example', 'https://archive.example'])
  expect(await p.call({ to: TARGET, data: '0x01', blockTag: nearHeadBlock })).toBe(word(111))
  expect(await p.call({ to: TARGET, data: '0x02', blockTag: 100 })).toBe(word(222))
  expect(probes('https://latest.example')).toBe(2)
})

test('probes custom Multicall3 address for chains like era instead of canonical address', async () => {
  // whitelisted, not ERA_RPC: that one is put in front of era's public rpcs, and with 15 rpcs, a shuffled tail and 7 attempts
  // the archive rpc was only reached in some of the runs
  process.env.ERA_WHITELISTED_RPC = 'https://era-latest.example,https://era-archive.example'
  const eraHead = 5_000_000
  try {
    nodes = {
      'https://era-latest.example': { head: eraHead, probe: () => word(eraHead), answer: word(111) },
      'https://era-archive.example': { head: eraHead, probe: atBlock, answer: word(222) },
    }
    const p = getProvider('era' as any) as any
    // block 4_000_000 is after era's Multicall3 deployment block (3_908_235)
    const out = await p.call({ to: TARGET, data: '0x01', blockTag: 4_000_000 })
    expect(out).toBe(word(222))
    const probeCall = post.mock.calls.find(([, body]) => body.method === 'eth_call' && body.params[0].data === PROBE_DATA)
    expect(probeCall).toBeDefined()
    expect(probeCall![1].params[0].to).toBe('0xF9cda624FBC7e059355ce98a31693d299FACd963')
  } finally {
    delete process.env.ERA_WHITELISTED_RPC
  }
})
