import { bytecodeCall, call, fetchList, multiCall } from './abi/abi2';
import Balances from "./Balances";
import { getBlockNumber } from './computeTVL/blocks';
import { Chain, getProvider } from "./general";
import providerList from './providers.json';
import { Balances as BalancesV1, Block, ByteCodeCallOptions, CallOptions, FetchListOptions, MulticallOptions } from "./types";

import { Provider } from "ethers";
import { getBalances } from "./eth";
import { getUniqueAddresses, } from "./util/common";
import { debugLog, debugTable, } from "./util/debugLog";
import getLogs, { GetLogsOptions } from "./util/logs";
import { GetTransactionOptions, getTransactions } from "./util/transactions";

type Erc4626SumOptions = { calls: string[], tokenAbi?: string, balanceAbi?: string, balanceCalls?: any[], permitFailure?: boolean, isOG4626?: boolean }

type GetTokenBalancesOptions = {
  token?: string,
  tokens?: string[],
  owner?: string,
  owners?: string[],
  tokensAndOwners?: [string, string][],
  tokensAndOwners2?: [string[], string[]],
  ownerTokens?: [string[], string][],
  blacklistedTokens?: string[],
  blacklistedOwners?: string[],
  skipDuplicates?: boolean,
  permitFailure?: boolean,
  withTokenData?: boolean,
}

type SumTokensOptions = GetTokenBalancesOptions & {
  balancesV2Options?: BalancesV2Options,
}

const callStatsByProject: Record<string, DebugStats> = {}

type DebugStats = {
  total: number,
  [key: string]: any,
}

type BalancesV2Options = {
  skipChain?: boolean,
  label?: string,
}

const nullAddress = '0x0000000000000000000000000000000000000000'
// ERC-20 views of the native coin: balanceOf returns the same balance as eth_getBalance, so when summing
// they are read as the native coin and deduped per owner, otherwise listing both counts the coin twice
const nativeTokenAliases: { [chain: string]: string } = {
  polygon: '0x0000000000000000000000000000000000001010', // POL (MRC20)
  celo: '0x471ece3750da237f93b8e339c536989b8978a438', // CELO (GoldToken)
  metis: '0xdeaddeaddeaddeaddeaddeaddeaddeaddead0000', // METIS
  arc: '0x3600000000000000000000000000000000000000', // USDC (6 decimals, native is 18)
  stable: '0x779ded0c9e1022225f8e0630b35a9b54be713736', // USDT0 (6 decimals, native is 18)
}

export class ChainApi {
  block?: Block;
  chain: Chain | string;
  chainId?: number;
  timestamp?: number;
  provider: Provider;
  _balances: Balances;
  storedKey?: string;
  stats: DebugStats;
  api: ChainApi
  private _blockPromise?: Promise<number>;

  constructor(params: {
    block?: Block;
    chain?: Chain | string;
    storedKey?: string;
    timestamp?: number;
    protocol?: string;
  }) {
    this.block = params.block
    this.chain = params.chain ?? 'ethereum'
    this.timestamp = params.timestamp
    this.provider = getProvider(this.chain as Chain)
    this._balances = new Balances({ chain: this.chain, timestamp: this.timestamp })
    // @ts-ignore
    this.chainId = providerList[this.chain]?.chainId
    this.storedKey = params.storedKey
    this.api = this
    const uKey = this.storedKey ? `${params.protocol}:${this.storedKey}` : (params.protocol ? `${params.protocol}` : `chain-${this.chain}`)
    const stats = {
      meta: {
        chain: this.chain as string,
        storedKey: this.storedKey,
        protocol: params.protocol,
      },
      label: uKey,
      total: 0,
    }
    callStatsByProject[uKey] = stats
    this.stats = stats
  }

  addStat(method: string, value: any = 1, skipTotal = false) {
    if (!skipTotal) this.stats.total += value
    if (!this.stats[method]) this.stats[method] = 0
    this.stats[method] += value
  }

  // autoset block if timestamp is older than 2 hours
  async _setBlockFromTimestamp() {
    if (this.timestamp && !this.block) {
      const twoHoursAgo = Date.now() / 1000 - 2 * 60 * 60
      if (this.timestamp > twoHoursAgo) return;
      await this.getBlock()
    }
  }

  private _readAt(block?: Block | string) {
    if (block === undefined || block === null || block === this.block) return { block: this.block, timestamp: this.timestamp }
    return { block, timestamp: undefined }
  }

  async call(params: CallOptions) {
    await this._setBlockFromTimestamp()

    this.addStat('call')
    return call({
      ...params,
      ...this._readAt(params.block),
      chain: this.chain,
    })
  }

  async batchCall(params: CallOptions[]) {
    return Promise.all(params.map(i => this.call(i)))
  }

  async multiCall(params: MulticallOptions) {
    this.addStat('multiCall', params.calls.length, true)
    this.addStat('call')

    await this._setBlockFromTimestamp()

    return multiCall({
      ...params,
      ...this._readAt(params.block),
      chain: this.chain,
    })
  }

  async fetchList(params: FetchListOptions) {
    this.addStat('fetchList')
    await this._setBlockFromTimestamp()

    return fetchList({
      ...params,
      ...this._readAt(params.block),
      chain: this.chain,
    })
  }

  async bytecodeCall(params: ByteCodeCallOptions) {
    await this._setBlockFromTimestamp()

    return bytecodeCall({
      ...params,
      block: params.block ?? this.block,
      chain: this.chain,
    })
  }

  async getBlock(): Promise<number> {
    if (this.block) return this.block as number
    if (!this._blockPromise) {
      this.addStat('getBlock')
      this._blockPromise = getBlockNumber(this.chain as Chain, this.timestamp)
        .then((block) => {
          this.block = block
          return block
        })
        .finally(() => {
          this._blockPromise = undefined
        })
    }
    return this._blockPromise
  }

  log(...args: any) {
    debugLog(...args)
  }

  logTable(...args: any) {
    debugTable(...args)
  }

  add(token: any, balance: any, options: BalancesV2Options = {}) {
    this._balances.add(token, balance, options)
  }

  addToken(token: string, balance: any, options: BalancesV2Options = {}) {
    this.add(token, balance, options)
  }

  addGasToken(balance: any, options: BalancesV2Options = {}) {
    this.add(nullAddress, balance, options)
  }

  addUSDValue(balance: any, options: BalancesV2Options = {}) {
    this._balances.addUSDValue(balance, options)
  }

  addTokens(tokens: string[], balances: any[], options: BalancesV2Options = {}) {
    this.add(tokens, balances, options)
  }

  addBalances(balances: Balances | BalancesV1, options: BalancesV2Options = {}) {
    this._balances.addBalances(balances, options)
  }

  addCGToken(token: string, balance: any, options: BalancesV2Options = {}) {
    this._balances.addCGToken(token, balance, options)
  }

  addTokenVannila(token: string, balance: any, options: BalancesV2Options = {}) {
    this._balances.addTokenVannila(token, balance, options)
  }

  getBalances(): BalancesV1 {
    return this._balances.getBalances()
  }

  getChainId(): number | undefined {
    return this.chainId
  }

  removeTokenBalance(token: string) {
    this._balances.removeTokenBalance(token)
  }

  deleteToken(token: string) {
    this._balances.removeTokenBalance(token)
  }

  deleteTokens(tokens: string[]) {
    tokens.forEach(i => this.deleteToken(i))
  }

  async erc4626Sum2(options: Erc4626SumOptions) {
    if (options.isOG4626 !== false) options.isOG4626 = true
    return this.erc4626Sum(options)
  }

  async erc4626Sum({ calls, tokenAbi, balanceAbi, balanceCalls, permitFailure = false, isOG4626 = false }: Erc4626SumOptions) {
    if (isOG4626 && !tokenAbi && !balanceAbi) {
      tokenAbi = 'asset'
      balanceAbi = 'totalAssets'
    }
    if (!tokenAbi) tokenAbi = 'address:token'
    if (!balanceAbi) balanceAbi = 'uint256:balance'
    if (typeof tokenAbi === 'string' && (!tokenAbi.includes(':') && !tokenAbi.includes('('))) tokenAbi = `address:${tokenAbi}`
    if (typeof balanceAbi === 'string' && (!balanceAbi.includes(':') && !balanceAbi.includes('('))) balanceAbi = `uint256:${balanceAbi}`

    const [tokens, balances] = await Promise.all([
      this.multiCall({ calls, abi: tokenAbi, permitFailure }),
      this.multiCall({ calls: calls ?? balanceCalls, abi: balanceAbi, permitFailure }),
    ])
    if (!permitFailure) this.addTokens(tokens, balances)
    else
      tokens.forEach((i: any, j: number) => {
        if (i && balances[j]) this.addToken(i, balances[j])
      })
    return this.getBalances()
  }

  async getTokenBalances({
    token,
    tokens = [],
    owners = [],
    owner,
    tokensAndOwners = [],
    tokensAndOwners2 = [] as any,
    blacklistedTokens = [],
    blacklistedOwners = [],
    ownerTokens = [],
    skipDuplicates = false,
    permitFailure = false,
    withTokenData = false,
  }: GetTokenBalancesOptions) {

    await this._setBlockFromTimestamp()

    const pairs: [string, string][] = tokensAndOwners.slice()

    if (tokensAndOwners2.length) {
      const [t2, o2] = tokensAndOwners2
      for (let i = 0; i < t2.length; i++) pairs.push([t2[i], o2[i]])
    }

    const tokenList = token ? [...tokens, token] : tokens
    if (tokenList.length) {
      const ownerList = owner ? [...owners, owner] : owners
      for (let i = 0; i < tokenList.length; i++) {
        const t = tokenList[i]
        for (let j = 0; j < ownerList.length; j++) pairs.push([t, ownerList[j]])
      }
    }

    for (const [oTokens, oOwner] of ownerTokens) {
      for (let i = 0; i < oTokens.length; i++) pairs.push([oTokens[i], oOwner])
    }

    const chainStr = this.chain as string
    const isTron = chainStr === 'tron'
    const normAddr = (addr: any) => typeof addr === 'string' ? (isTron && addr.includes('T') ? addr : addr.toLowerCase()) : ''

    const blacklistedOwnerSet = new Set(getUniqueAddresses([...blacklistedOwners, nullAddress], chainStr))
    const blacklistedTokenSet = new Set(getUniqueAddresses(blacklistedTokens, chainStr))
    const nativeAlias = skipDuplicates ? nativeTokenAliases[chainStr] : undefined

    const tokenBalances: [token: string, balance: string][] = []
    const erc20TokensResponseIndex: number[] = []
    const ethBalanceResponseIndex: number[] = []
    const erc20TokensAndOwners: [string, string][] = []
    const ethBalOwners: string[] = []
    const seenPairs = skipDuplicates ? new Set<string>() : undefined

    let outIdx = 0
    for (let i = 0; i < pairs.length; i++) {
      let [t, o] = pairs[i]
      if (typeof t !== 'string' || typeof o !== 'string') {
        throw new Error(`Invalid token/owner pair in getTokenBalances: token=${String(t)}, owner=${String(o)}`)
      }
      const normT = normAddr(t)
      const normO = normAddr(o)
      if (skipDuplicates) {
        t = normT
        o = normO
      }
      if (blacklistedTokenSet.has(normT) || blacklistedOwnerSet.has(normO)) continue
      if (nativeAlias && t === nativeAlias) t = nullAddress
      if (seenPairs) {
        const pairKey = `${t}~${o}`
        if (seenPairs.has(pairKey)) continue
        seenPairs.add(pairKey)
      }
      if (t !== nullAddress) {
        erc20TokensAndOwners.push([t, o])
        erc20TokensResponseIndex.push(outIdx)
      } else {
        ethBalOwners.push(o)
        ethBalanceResponseIndex.push(outIdx)
      }
      outIdx++
    }

    this.addStat('sumTokens', erc20TokensAndOwners.length + ethBalOwners.length, true)

    const [bals, ethRes] = await Promise.all([
      erc20TokensAndOwners.length
        ? this.multiCall({
          calls: erc20TokensAndOwners.map(([t, o]) => ({ target: t, params: [o] })),
          abi: 'erc20:balanceOf',
          permitFailure,
        })
        : Promise.resolve([]),
      ethBalOwners.length
        ? getBalances({ chain: chainStr, targets: ethBalOwners, block: this.block as number, permitFailure })
        : Promise.resolve(null),
    ])
    bals.forEach((i: any, j: number) => {
      if (!i) i = '0'
      const token = erc20TokensAndOwners[j][0]
      const responseIndex = erc20TokensResponseIndex[j]
      tokenBalances[responseIndex] = [token, i]
    })

    if (ethRes) {
      ethRes.output.forEach((i: any, idx: number) => {
        tokenBalances[ethBalanceResponseIndex[idx]] = [nullAddress, i.balance]
      })
    }

    if (!withTokenData) return tokenBalances.map(i => i[1])

    return tokenBalances
  }

  async sumTokens({
    balancesV2Options = {},
    ...tokenBalanceOptions
  }: SumTokensOptions): Promise<BalancesV1> {
    const tokenBalances = await this.getTokenBalances({ ...tokenBalanceOptions, skipDuplicates: true, withTokenData: true })
    tokenBalances.forEach(([token, balance]) => this.addToken(token, balance, balancesV2Options))

    return this.getBalances()
  }

  async getERC20TokenBalances(options: GetTokenBalancesOptions) {
    return this.getTokenBalances(options)
  }

  async getGasTokenBalance(owner: string, options?: GetTokenBalancesOptions) {
    return (await this.getGasTokenBalances({ ...options, owner, }))[0]
  }

  async getGasTokenBalances(options: GetTokenBalancesOptions) {
    return this.getTokenBalances({ ...options, token: nullAddress })
  }

  async getEthBalance(owner: string, options?: GetTokenBalancesOptions) {
    return this.getGasTokenBalance(owner, options ?? {})
  }

  async getEthBalances(options: GetTokenBalancesOptions) {
    return this.getGasTokenBalances(options)
  }

  async getUSDValue() {
    return this._balances.getUSDValue()
  }

  async getUSDString() {
    return this._balances.getUSDString()
  }

  async getUSDJSONs() {
    return this._balances.getUSDJSONs()
  }

  async getLogs(params: GetLogsOptions) {
    this.addStat('getLogs', params.targets?.length || 1)
    params.chain = this.chain
    return getLogs(params)
  }

  getBalancesV2() {
    return this._balances
  }

  async getTransactions(params: GetTransactionOptions) {
    this.addStat('getTransactions')
    return getTransactions({ ...params, chain: this.chain as string });
  }

  async getTransactionReceipt(tx: string) {
    this.addStat('getTransactionReceipt')
    return this.provider.getTransactionReceipt(tx)
  }

  getStats() {
    return this.stats
  }
}

export default ChainApi

export function getDebugStats() {
  return callStatsByProject
}