import { Balances as BalancesV1 } from "./types";
import { Chain, } from "./general";

import { sumSingleBalance, tableToString, } from "./generalUtil";
import computeTVL from "./util/computeTVL";
import { humanizeNumber } from "./computeTVL/humanizeNumber";

const nullAddress = '0x0000000000000000000000000000000000000000'

type BalancesOptions = {
  skipChain?: boolean;
  label?: string;
  tags?: string[];
  tag?: string;
  id?: string; // used only in the addUSDValue function
  isUSDValue?: boolean; // if true, it means the balance being added is already in USD value, so we can store it directly in _usdBalances object instead of _balances
}

type BalancesOptionsWithLabel = BalancesOptions | string


// the last parameter of add function can be either a string or an object with options (or both as last two parameters)
function getOptions({ optionsOrLabel = {}, options = {} }: { optionsOrLabel?: BalancesOptionsWithLabel; options?: BalancesOptions } = {}): BalancesOptions {
  let label: any

  if (optionsOrLabel) {
    if (typeof optionsOrLabel === 'string') {
      label = optionsOrLabel
    } else {
      options = optionsOrLabel as BalancesOptions
      label = options.label;
    }
  }

  return {
    ...options,
    skipChain: options?.skipChain ?? false,
    label,
  }
}

function hasEntries(obj: Record<string, any>): boolean {
  for (const _ in obj) return true
  return false
}

// Duck-type check that also works across module boundaries (when the same package
// is loaded from two different node_modules copies, `instanceof Balances` returns false).
function isLlamaBalancesObject(o: any): boolean {
  return typeof o === 'object' && o !== null && (o as any)._llamaBalancesObject === true
}

export class Balances {
  chain: Chain | string;
  timestamp?: number;
  _balances: BalancesV1;
  _llamaBalancesObject: boolean; // internal flag to identify llama Balances objects
  _breakdownBalances: { [key: string]: Balances };
  _taggedBalances: { [tag: string]: Balances };  // there can be overlap in values between different tags, it's not mutually exclusive like breakdown balances
  _usdBalances: BalancesV1; // sometimes, we have the USD value of tokens instead of raw token balances. We store them in this object

  constructor(params: {
    chain?: Chain | string;
    timestamp?: number;
  }) {
    this.chain = params.chain ?? 'ethereum'
    this.timestamp = params.timestamp
    this._balances = {}
    this._breakdownBalances = {}
    this._taggedBalances = {}
    this._usdBalances = {}

    this._llamaBalancesObject = true
  }

  _add(token: string, balance: any, optionsOrLabel?: BalancesOptionsWithLabel, options?: BalancesOptions) {
    this._addResolved(token, balance, getOptions({ optionsOrLabel, options }))
  }

  private _addResolved(inputToken: string, balance: any, opts: BalancesOptions) {
    const { label, skipChain, tag, tags, isUSDValue } = opts

    // Labels and tags resolve the chain independently, so pass them the original token.
    let token = inputToken
    if (token.includes('/')) token = token.replace(/\//g, ':')
    const isIBCToken = token.startsWith('ibc:')
    let chain: string | undefined = this.chain
    if (skipChain || isIBCToken) {
      chain = undefined
    }
    if (chain === 'injective' && token.startsWith('peggy0x')) {
      chain = 'ethereum'
      token = token.slice(5)
    }

    // pad starknet token addresses back to the canonical 32 byte form
    if (!skipChain && this.chain === 'starknet' && token.startsWith('0x') && token.length < 66) {
      token = '0x' + token.slice(2).padStart(64, '0')
    }

    if (isUSDValue) {
      sumSingleBalance(this._usdBalances, token, balance, chain)
    } else {
      sumSingleBalance(this._balances, token, balance, chain)
    }

    if (label) {
      const sub = this._breakdownBalances[label] ?? (this._breakdownBalances[label] = new Balances({ chain: this.chain, timestamp: this.timestamp }))
      sub._addResolved(inputToken, balance, { skipChain, isUSDValue })
    }

    if (tag || (tags && tags.length > 0)) {
      const hasTag = typeof tag === 'string' && tag.length > 0
      if (tags && tags.length > 0) {
        for (let i = 0; i < tags.length; i++) {
          const t = tags[i]
          const sub = this._taggedBalances[t] ?? (this._taggedBalances[t] = new Balances({ chain: this.chain, timestamp: this.timestamp }))
          sub._addResolved(inputToken, balance, { skipChain, isUSDValue })
        }
        if (hasTag && !tags.includes(tag!)) {
          const sub = this._taggedBalances[tag!] ?? (this._taggedBalances[tag!] = new Balances({ chain: this.chain, timestamp: this.timestamp }))
          sub._addResolved(inputToken, balance, { skipChain, isUSDValue })
        }
      } else if (hasTag) {
        const sub = this._taggedBalances[tag!] ?? (this._taggedBalances[tag!] = new Balances({ chain: this.chain, timestamp: this.timestamp }))
        sub._addResolved(inputToken, balance, { skipChain, isUSDValue })
      }
    }
  }


  add(token: string | string[] | Balances, balance?: any, optionsOrLabel?: BalancesOptionsWithLabel, options?: BalancesOptions) {

    if (isLlamaBalancesObject(token)) {
      if (typeof optionsOrLabel === 'string') throw new Error('When adding a Balances instance, optionsOrLabel must be an object with options, not a string')
      this.addBalances(token as Balances, balance as BalancesOptionsWithLabel, optionsOrLabel as BalancesOptions)
      return;
    }

    options = getOptions({ optionsOrLabel, options })

    if (!token) throw new Error('token is required')
    if (!balance) return;

    if (Array.isArray(balance)) {
      if (Array.isArray(token)) {
        this.addTokens(token, balance, options)
        return;
      } else if (typeof token === 'string') {
        for (let i = 0; i < balance.length; i++) this._addResolved(token, balance[i], options)
        return;
      }
    }

    if (typeof token !== 'string') throw new Error('token must be a string')
    this._addResolved(token, balance, options)
  }

  addToken(token: string, balance: any, optionsOrLabel?: BalancesOptionsWithLabel, options?: BalancesOptions) {
    this._addResolved(token, balance, getOptions({ optionsOrLabel, options }))
  }

  addGasToken(balance: any, optionsOrLabel?: BalancesOptionsWithLabel, options?: BalancesOptions) {
    this._addResolved(nullAddress, balance, getOptions({ optionsOrLabel, options }))
  }

  addCGToken(token: string, balance: any, optionsOrLabel?: BalancesOptionsWithLabel, options?: BalancesOptions) {
    const resolved = getOptions({ optionsOrLabel, options })
    resolved.skipChain = true
    this._addResolved('coingecko:' + token, balance, resolved)
  }

  addTokenVannila(token: string, balance: any, optionsOrLabel?: BalancesOptionsWithLabel, options?: BalancesOptions) {
    const resolved = getOptions({ optionsOrLabel, options })
    resolved.skipChain = true
    this._addResolved(token, balance, resolved)
  }

  addUSDValue(balance: any, optionsOrLabel?: BalancesOptionsWithLabel, options?: BalancesOptions) {
    const resolved = getOptions({ optionsOrLabel, options })

    if (resolved.id) {
      resolved.isUSDValue = true
      resolved.skipChain = true
      this.add(resolved.id, balance, resolved)
      return;
    }

    resolved.skipChain = true
    this._addResolved('coingecko:tether', balance, resolved)
  }

  addTokens(tokens: string[], balances: any[], optionsOrLabel?: BalancesOptionsWithLabel, options?: BalancesOptions) {
    const resolved = getOptions({ optionsOrLabel, options })
    if (!Array.isArray(tokens)) throw new Error('tokens must be an array')
    if (!Array.isArray(balances)) throw new Error('balances must be an array')
    if (tokens.length !== balances.length) throw new Error('token and balance must have the same length')

    for (let i = 0; i < tokens.length; i++) this._addResolved(tokens[i], balances[i], resolved)
  }

  addBalances(balances: BalancesV1 | Balances, optionsOrLabel?: BalancesOptionsWithLabel, options?: (BalancesOptions & { skipBreakdown?: boolean })) {
    const resolved = getOptions({ optionsOrLabel, options }) as BalancesOptions & { skipBreakdown?: boolean }
    if (isLlamaBalancesObject(balances)) {
      const balancesInstance = balances as Balances
      if (balancesInstance === this) return;


      // if balances object has breakdown by label, and overall label is not set, we copy existing breakdown balances into this instance
      if (balancesInstance.hasBreakdownBalances() && !resolved.skipBreakdown && !resolved.label) {
        this._breakdownBalances = this._breakdownBalances ?? {}
        const { label, ...restOptions } = resolved
        Object.entries(balancesInstance.getBreakdownBalances()).forEach(([label, breakdown]) => {
          this._breakdownBalances[label] = this._breakdownBalances[label] ?? new Balances({ chain: this.chain, timestamp: this.timestamp })
          this._breakdownBalances[label].addBalances(breakdown, restOptions)
        })
      }

      if (balancesInstance.hasTaggedBalances()) {
        this._taggedBalances = this._taggedBalances ?? {}
        const { label, ...restOptions } = resolved
        Object.entries(balancesInstance.getTaggedBalances()).forEach(([tag, taggedBalance]) => {
          this._taggedBalances[tag] = this._taggedBalances[tag] ?? new Balances({ chain: this.chain, timestamp: this.timestamp })
          this._taggedBalances[tag].addBalances(taggedBalance, restOptions)
        })
      }

      if (hasEntries(balancesInstance._usdBalances)) {
        const usdOpts = { ...resolved, skipChain: true, isUSDValue: true }
        for (const [token, balance] of Object.entries(balancesInstance._usdBalances)) {
          this._addResolved(token, balance, usdOpts)
        }
      }

      balances = balancesInstance.getBalances()

    }
    if (balances === this._balances) return;
    const mergedOpts = { ...resolved, skipChain: true }
    for (const [token, balance] of Object.entries(balances)) {
      this._addResolved(token, balance, mergedOpts)
    }
  }

  getBalances(): BalancesV1 {
    return this._balances
  }

  removeTokenBalance(token: string) {
    const regex = new RegExp(token, 'i')
    Object.keys(this._balances).forEach((i: string) => {
      if (regex.test(i)) delete this._balances[i]
    })
    Object.keys(this._usdBalances).forEach((i: string) => {
      if (regex.test(i)) delete this._usdBalances[i]
    })

    this._breakdownBalancesAction('removeTokenBalance', [token])
    this._taggedBalancesAction('removeTokenBalance', [token])
  }

  async getUSDValue() {
    let { usdTvl } = await computeTVL(this.getBalances(), this.timestamp) as any
    usdTvl = Object.values(this._usdBalances as any).reduce((a: number, b: any) => a + Number(b), usdTvl as number)
    return usdTvl as number
  }

  async getUSDString() {
    return Number(await this.getUSDValue()).toFixed(0)
  }

  async getUSDJSONs({ debug = false, debugOptions: {
    printTokenTable = true,
    minTokenUSDValue
  } = {} }: {
    debug?: boolean, debugOptions?: {
      printTokenTable?: boolean
      minTokenUSDValue?: number
    }
  } = {}): Promise<{
    usdTvl: number;
    usdTokenBalances: BalancesV1;
    rawTokenBalances: BalancesV1;
    labelBreakdown?: { [key: string]: number };
    tagBreakdown?: { [key: string]: number };
    debugData?: { tokenData: { balance: string | number, price: number, decimals: number, value: number, confidence: number, token: string, symbol: string }[] }
  }> {
    let { usdTvl, usdTokenBalances, debugData } = await computeTVL(this.getBalances(), this.timestamp, { debug }) as any
    const response = { usdTvl, usdTokenBalances, rawTokenBalances: this.getBalances(), labelBreakdown: {} }

    // add the USD value of tokens that were directly added as USD value (instead of raw token balances that need to be converted to USD value using price cache)
    Object.entries(this._usdBalances).forEach(([symbol, balance]) => {
      usdTvl += Number(balance)
      sumSingleBalance(usdTokenBalances, symbol, balance)

      // skipping it from debug table, unlikely that we would mix raw token balances and direct USD value in the same Balances instance, but if we do, it's cleaner to skip these from debug table since they are already in USD value and don't have price/confidence/decimals data
      // if (debug && !isNaN(Number(balance))) debugData.tokenData.push({ symbol, value: Number(balance), token: symbol, price: 1, confidence: 1, balance, decimals: 0 })
    })
    response.usdTvl = usdTvl

    if (debug) {
      (response as any).debugData = debugData
      if (!minTokenUSDValue && minTokenUSDValue !== 0) {
        minTokenUSDValue = usdTvl / 100 // default to 1% of total TVL
      }
      let tokenData = (debugData as any).tokenData

      // filter out tokens with value less than minTokenUSDValue
      if (minTokenUSDValue) tokenData = tokenData.filter((i: any) => +i.value >= minTokenUSDValue!)

      tokenData.sort((a: any, b: any) => b.value - a.value)  // sort descending by value

      if (printTokenTable) {
        const dataClone = tokenData.map((i: any) => ({ ...i, value: humanizeNumber(i.value), }))
        console.log(tableToString(dataClone))
      }


      // add a humanized value field so it's easier to read big numbers
      tokenData.forEach((i: any) => {
        i.valueHN = humanizeNumber(i.value)
      })

      debugData.tokenData = tokenData
    }

    const hasBreakdowns = this.hasBreakdownBalances()
    const hasTags = this.hasTaggedBalances()
    if (hasBreakdowns || hasTags) {
      const breakdownEntries = hasBreakdowns ? Object.entries(this.getBreakdownBalances()) : []
      const tagEntries = hasTags ? Object.entries(this.getTaggedBalances()) : []
      const [breakdownValues, tagValues] = await Promise.all([
        breakdownEntries.length ? Promise.all(breakdownEntries.map(([, breakdown]) => breakdown.getUSDValue())) : Promise.resolve([]),
        tagEntries.length ? Promise.all(tagEntries.map(([, taggedBalance]) => taggedBalance.getUSDValue())) : Promise.resolve([]),
      ])
      breakdownEntries.forEach(([label], idx) => {
        (response as any).labelBreakdown[label] = breakdownValues[idx]
      })
      if (hasTags) {
        (response as any).tagBreakdown = {}
        tagEntries.forEach(([tag], idx) => {
          (response as any).tagBreakdown[tag] = tagValues[idx]
        })
      }
    }


    return response
  }

  async debug({ printTokenTable = true, minTokenUSDValue }: { printTokenTable?: boolean, minTokenUSDValue?: number } = {}) {
    return this.getUSDJSONs({ debug: true, debugOptions: { printTokenTable, minTokenUSDValue } })
  }

  resizeBy(ratio: number) {
    Object.keys(this._balances).forEach((token) => {
      this._balances[token] = Number(this._balances[token]) * ratio
    })
    Object.keys(this._usdBalances).forEach((token) => {
      this._usdBalances[token] = Number(this._usdBalances[token]) * ratio
    })

    this._breakdownBalancesAction('resizeBy', [ratio])
    this._taggedBalancesAction('resizeBy', [ratio])
    return this
  }

  static async getUSDValue(balances: BalancesV1, timestamp?: number) {
    return (await computeTVL(balances, timestamp)).usdTvl
  }

  static async getUSDString(balances: BalancesV1, timestamp?: number) {
    return Number(await Balances.getUSDValue(balances, timestamp)).toFixed(0)
  }

  static async getBalanceObjects(balances: BalancesV1, timestamp?: number) {
    return computeTVL(balances, timestamp)
  }

  static async getUSDJSONs(balances: BalancesV1, timestamp?: number) {
    const { usdTvl, usdTokenBalances } = await computeTVL(balances, timestamp)
    return { usdTvl, usdTokenBalances, rawTokenBalances: balances }
  }

  clone(ratio = 1, optionsOrLabel?: BalancesOptionsWithLabel, options?: BalancesOptions) {
    options = getOptions({ optionsOrLabel, options })
    const newBalances = new Balances({ chain: this.chain, timestamp: this.timestamp })
    newBalances.addBalances(this, options)
    if (ratio !== 1) newBalances.resizeBy(ratio)
    return newBalances
  }

  subtract(balances: BalancesV1 | Balances, optionsOrLabel?: BalancesOptionsWithLabel, options?: BalancesOptions) {
    const resolved = getOptions({ optionsOrLabel, options })
    if (isLlamaBalancesObject(balances)) {
      if (balances === this) return;
      const balancesInstance = balances as Balances
      if (hasEntries(balancesInstance._usdBalances)) {
        const usdOpts = { skipChain: true, label: resolved.label, isUSDValue: true }
        for (const [token, balance] of Object.entries(balancesInstance._usdBalances)) {
          this._addResolved(token, Number(balance) * -1, usdOpts)
        }
      }
      balances = balancesInstance.getBalances()
    }
    const subOpts = { skipChain: true, label: resolved.label }
    for (const [token, balance] of Object.entries(balances)) {
      this._addResolved(token, Number(balance) * -1, subOpts)
    }
  }

  subtractToken(token: string, balance: any, optionsOrLabel?: BalancesOptionsWithLabel, options?: BalancesOptions) {
    this._addResolved(token, Number(balance) * -1, getOptions({ optionsOrLabel, options }))
  }

  removeNegativeBalances() {
    Object.keys(this._balances).forEach((token) => {
      if (Number(this._balances[token]) <= 0) delete this._balances[token]
    })
    Object.keys(this._usdBalances).forEach((token) => {
      if (Number(this._usdBalances[token]) <= 0) delete this._usdBalances[token]
    })

    this._breakdownBalancesAction('removeNegativeBalances')
    this._taggedBalancesAction('removeNegativeBalances')
  }

  async _breakdownBalancesAction(action: string, args: any[] = []) {

    if (!this._breakdownBalances)
      return {};

    const response: { [key: string]: any } = {}
    const entries = Object.entries(this._breakdownBalances)
    for (const [label, breakdown] of entries) {
      if (typeof (breakdown as any)[action] === 'function') {
        response[label] = (breakdown as any)[action](...args)
        if (response[label] instanceof Promise) {
          response[label] = await response[label];
        }
      }
    }

    return response
  }

  async _taggedBalancesAction(action: string, args: any[] = []) {

    if (!this._taggedBalances)
      return {};

    const response: { [key: string]: any } = {}
    const entries = Object.entries(this._taggedBalances)
    for (const [label, breakdown] of entries) {
      if (typeof (breakdown as any)[action] === 'function') {
        response[label] = (breakdown as any)[action](...args)
        if (response[label] instanceof Promise) {
          response[label] = await response[label];
        }
      }
    }

    return response
  }

  hasBreakdownBalances() {
    for (const key in this._breakdownBalances) {
      if (!this._breakdownBalances[key].isEmpty()) return true
    }
    return false
  }

  hasTaggedBalances() {
    for (const key in this._taggedBalances) {
      if (!this._taggedBalances[key].isEmpty()) return true
    }
    return false
  }

  isEmpty() {
    return !hasEntries(this._balances) && !hasEntries(this._usdBalances)
  }

  getBreakdownBalances() {
    return this._breakdownBalances;
  }

  getTaggedBalances() {
    return this._taggedBalances;
  }
}

export default Balances
