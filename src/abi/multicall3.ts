import { ethers } from "ethers";
import { Chain } from "../general";
import convertResults from "./convertResults";
import makeMultiCallV2 from './multicall'
import { call } from './index'
import { getEnvValue } from "../util/env";
// https://github.com/mds1/multicall
// https://www.multicall3.com/deployments
const MULTICALL_V3_ADDRESS = '0xca11bde05977b3631167028862be2a173976ca11'

const DEPLOYMENT_BLOCK = {
  ethereum: 14353601,
  ethf: 14353601,
  arbitrum: 7654707,
  arbitrum_nova: 1746963,
  optimism: 4286263,
  polygon: 25770160,
  polygon_zkevm: 57746,
  fantom: 33001987,
  bsc: 15921452,
  moonriver: 609002,
  moonbeam: 609002,
  avax: 11907934,
  harmony: 24185753,
  cronos: 1963112,
  klaytn: 96002415,
  godwoken_v1: 15034,
  celo: 13112599,
  oasis: 1481392,
  rsk: 4249540,
  metis: 2338552,
  heco: 14413501,
  okexchain: 10364792,
  astar: 761794,
  aurora: 62907816,
  boba: 446859,
  songbird: 13382504,
  fuse: 16146628,
  flare: 3002461,
  milkomeda: 4377424,
  velas: 55883577,
  telos: 246530709,
  step: 5734583,
  canto: 2905789,
  iotex: 22163670,
  bitgert: 2118034,
  kava: 3661165,
  dfk: 14790551,
  pulse: 14353601,
  onus: 805931,
  rollux: 119222,
  xdai: 21022491,
  evmos: 188483,
  thundercore: 100671921,
  kcc: 11760430,
  linea: 42,
  zora: 5882,
  eos_evm: 7943933,
  // dogechain: 14151696, // for some reason this is not working
  tron: 51067989,
  era: 3908235,
  mantle: 304717,
  base: 5022,
  darwinia: 251739,
  op_bnb: 412254,
  shimmer_evm: 1290,
  manta: 332890,
  neon_evm: 206545524,
  beam: 3,
  pgn: 3380209,
  meter: 41238476,
  meer: 744781,
  lukso: 468183,
  nos: 1578065,
  scroll: 14,
  q: 8357148,
  edg: 18117872,
  chz: 8007643,
  azktn: 31317,
  lightlink_phoenix: 51289975,
  eon: 646592,
  jfin: 13857465,
  ethereumclassic: 18288646,
  core: 6988931,
  callisto: 13811517,
  bittorrent: 31078552,
  zeta: 1632781,
  area: 353286,
  zkfair: 6090959,
  mode: 2465882,
  xai: 222549,
  dos: 161908,
  // xdc: 71542788, // not working for some reason
  fraxtal: 100,
  lyra: 1935198,
  blast: 88189,
  omax: 4750251,
  astrzk: 183817,
  shibarium: 3485946,
  imx: 3680945,
  sapphire: 734531,
  jbc: 2919675,
  rss3_vsl: 14193,
  islm: 10515193,
  're-al': 695,
  real: 695,
  svm: 400460,
  degen: 414273,
  karak: 4475345,
  iotaevm: 25022,
  planq: 8470015,
  bob: 946071,
  bitr: 1045566,
  btr: 3225645,
  dreyerx: 163720,
  cyeth: 1,
  taiko: 11269,
  sei: 79351444,
  aura: 6731307,
  conflux: 97705330,
  etlk: 1,
  alg: 2344547,
  lisk: 4664276,
  gravity: 52682,
  flow: 968659,
  rupx: 35231,
  fluence: 207583,
  ontology_evm: 17984796,
  wc: 4353799,
  unit0: 9727,
  spn: 39,
  starchain: 23898035,
  apechain: 20889,
  zircuit: 5815253,
  qom: 10050,
  matchain: 2598669,
  shape: 3443414,
  morph: 169985,
  sonic: 1,
  ace: 1,
  ink: 1,
  sophon: 1,
  sty: 1,
  vana: 818176,
  swellchain: 878173,
  odyssey: 1,
  aleph_zero: 4603377,
  wemix: 66084281,
  soneium: 1,
  ronin: 1,
  peaq: 1,
  berachain: 1,
  plume: 1,
  plume_mainnet: 39679,
  abstract: 5288,
  zero_network: 11517,
  unichain: 1,
  sanko: 1,
  formnetwork: 1,
  hemi: 1,
  hedera: 1,
  hyperliquid: 13051,
  saga: 467530,
  goat: 1,
  corn: 1,
  hoe: 2589,
  power: 46125,
  bittensor_evm: 5098260,
  wbt: 1,
  tangle: 1,
  nero: 1,
  flame: 1,
  sseed: 1,
  lens: 1,
  basecamp: 1,
  platon: 1,
  xrplevm: 1,
  katana: 1,
  mint: 1,
  btnx: 516999,
  vechain: 22103870,
  tac: 1,
  eventum: 1,
  somnia: 1,
  somnia_tokyo: 1,
  camp: 1,
  bitci: 1,
  plasma: 1,
  eteria: 918,
  gatelayer: 1,
  xone: 3752043,
  mezo: 351760,
  edu_chain: 16410660,
  stratis: 1420372,
  '0g': 6546802,
  besc: 1,
  monad: 9248132,
  incentiv: 1036482,
  bsquared: 1,
  mantra: 1,
  cross: 1,
  doma: 1,
  capx: 30800,
  stable: 2423647,
  megaeth: 1858081,
  injective: 1,
  occ: 1,
  pepu: 1,
  ebc: 1,
  citrea: 1,
  tempo: 1,
  edgex: 2121,
  wchain: 2207643,
  fluent: 754598,
  pharos: 1,
  anubi: 1,
  robinhood: 1,
  srx: 1,
  xo: 1,
  rls: 1,
  quai: 1,
  adi: 1,
  eden: 1,
  intuition: 288,
  mrt: 1,
  ap3x: 1871253,
  bot: 17537440,
  codex: 1,
  gensyn: 1,
  krown: 6666,
  kiteai: 29260,
  eni: 1,
  bitkub: 1,
  shido: 1,
  elysium: 1343,
  prom: 1238475,
  nibiru: 19587573,
  arc: 1,
  btcwchain: 178635,
  horizen: 1,
  metall2: 1,
  rbn: 2714761,
  xpla: 19189761,
  funki: 1,
  etn: 15031577,
  zilliqa: 1,
  tomochain: 87169904,
  syscoin: 287139,
  xlayer: 47416,
  wan: 29597241,
  ethpow: 14353601, // fork of ethereum, same deployment
  map: 23863506,
  neox: 6719042,
  europa: 1,
  rise: 1,
  zero: 71251,
  merlin: 11396486,
} as {
  [key: string | Chain]: number
}

const LOWER_EVM_ADDRESS_RE = /^0x[0-9a-f]{40}$/
const TRY_AGGREGATE_ABI = 'function tryAggregate(bool requireSuccess, tuple(address target, bytes callData)[] calls) payable returns (tuple(bool success, bytes returnData)[] returnData)'
const objInterfaceCache = new WeakMap<object, { contractInterface: ethers.Interface, fd: ethers.FunctionFragment }>()
const strInterfaceCache = new Map<string, { contractInterface: ethers.Interface, fd: ethers.FunctionFragment }>()

function getCachedMulticallInterface(functionABI: any) {
  if (typeof functionABI === 'string') {
    let cached = strInterfaceCache.get(functionABI)
    if (!cached) {
      const contractInterface = new ethers.Interface([functionABI])
      cached = { contractInterface, fd: contractInterface.fragments[0] as ethers.FunctionFragment }
      strInterfaceCache.set(functionABI, cached)
    }
    return cached
  }
  if (functionABI && typeof functionABI === 'object') {
    let cached = objInterfaceCache.get(functionABI)
    if (!cached) {
      const contractInterface = new ethers.Interface([functionABI])
      cached = { contractInterface, fd: contractInterface.fragments[0] as ethers.FunctionFragment }
      objInterfaceCache.set(functionABI, cached)
    }
    return cached
  }
  const contractInterface = new ethers.Interface([functionABI])
  return { contractInterface, fd: contractInterface.fragments[0] as ethers.FunctionFragment }
}

export default async function makeMultiCall(
  functionABI: any,
  calls: {
    contract: string;
    params: any[];
  }[],
  chain: Chain,
  block?: string | number,
): Promise<any> {

  if (!functionABI) throw new Error('Missing ABI parameter')
  if (calls.some(i => !i.contract)) throw new Error('Missing target, abi:' + functionABI)

  if (!isMulticallV3Supported(chain, block)) return makeMultiCallV2(functionABI, calls, chain, block)


  const { contractInterface, fd } = getCachedMulticallInterface(functionABI)
  const failedEncodingIndexes: number[] = []
  const goodEncodingIndexes: number[] = []
  const goodCalls: any = []

  const contractCalls = calls.map((call, idx) => {
    try {

      const data = contractInterface.encodeFunctionData(fd, call.params)
      let contract = call.contract
      if (contract?.startsWith('0x')) {
        contract = contract.toLowerCase() // lowercase so a bad EIP-55 checksum does not reject the call - single `call` passes the target as-is to eth_call, so multiCall should accept the same input
        if (!LOWER_EVM_ADDRESS_RE.test(contract)) throw new Error('Invalid address: ' + contract)
      }

      goodCalls.push(call)
      goodEncodingIndexes.push(idx)

      return {
        to: contract,
        data,
      }
    } catch (e) {
      failedEncodingIndexes.push(idx)
    }
  })


  // if some calls failed to encode, we fetch the good ones and fill the rest with null
  if (failedEncodingIndexes.length) {

    const goodCallResponses = await makeMultiCall(functionABI, goodCalls, chain, block)
    const responses: any[] = []

    failedEncodingIndexes.forEach(idx => {
      responses[idx] = { input: { params: calls[idx].params, target: calls[idx].contract }, success: false, output: null, error: new Error('Bad encoding') }
    })

    goodEncodingIndexes.forEach((goodIdx, i) => {
      responses[goodIdx] = goodCallResponses[i]
    })

    return responses
  }

  let returnValues: any
  try {
    await _call()
  } catch (e) {
    // debugLog(chain, 'Multicall failed, retrying call...')
    await _call()
  }

  return returnValues.map(([success, values]: any, index: number) => {
    let output = null
    let error = null
    try {
      output = convertResults(contractInterface.decodeFunctionResult(fd, values), { functionABI: fd, chain });
    } catch (e) {
      error = e
      success = false
    }
    const res: any = {
      input: {
        params: calls[index].params,
        target: calls[index].contract,
      },
      success, output,
    }
    if (error) res.error = error
    return res;
  });

  async function _call() {
    const multicallAddress = getMulticallAddress(chain, block) as string
    const { output: returnData } = await call({ chain, block, target: multicallAddress, abi: TRY_AGGREGATE_ABI, params: [false, contractCalls.map((call: any) => [call.to, call.data])] })
    returnValues = returnData;
  }
}

const envMulticallCache: any = {}

function getMulticallV3ContractFromEnv(chain: Chain) {
  if (!envMulticallCache.hasOwnProperty(chain)) {
    envMulticallCache[chain] = getEnvValue(`${chain}_RPC_MULTICALL_V3`) ?? null
  }

  return envMulticallCache[chain]
}

export function isMulticallV3Supported(chain: Chain, block?: string | number) {

  const contractFromEnv = getMulticallV3ContractFromEnv(chain)

  if (contractFromEnv) return true

  const startBlock = DEPLOYMENT_BLOCK[chain]
  if (!startBlock) return false
  if (!block) return true
  if (typeof block === 'string') return block === 'latest'
  return block > startBlock
}

export function getMulticallAddress(chain: Chain, block?: string | number) {

  const contractFromEnv = getMulticallV3ContractFromEnv(chain)

  if (contractFromEnv) return contractFromEnv

  if (!isMulticallV3Supported(chain, block)) return null
  return CUSTOM_MULTICALL_ADDRESSES[chain] ?? MULTICALL_V3_ADDRESS
}

const CUSTOM_MULTICALL_ADDRESSES: { [key: string]: string } = {
  'onus': '0x748c384f759cc596f0d9fa96dcabe8a11e443b30',
  'era': '0xF9cda624FBC7e059355ce98a31693d299FACd963',
  'tron': 'TEazPvZwDjDtFeJupyo7QunvnrnUjPH8ED',
  'op_bnb': '0x5eF9501fE659b97C45f3A7efD298c14405b454D1',
  'beam': '0x4956f15efdc3dc16645e90cc356eafa65ffc65ec',
  'nos': '0x337F5fBB75007e59cC4A6132017Bd96748b09F7F',
  'chz': '0x0E6a1Df694c4be9BFFC4D76f2B936bB1A1df7fAC',
  'lightlink_phoenix': '0xb9a543d7B7dF05C8845AeA6627dE4a6622Ac863C',
  'eon': '0x4ea6779581bDAcd376724A52070bE89FfB74eC39',
  'svm': '0x40a3a97ac5d9acadF9F96cB8283a912dDFd05dc8',
  'degen': '0xFBF562a98aB8584178efDcFd09755FF9A1e7E3a2',
  'karak': '0x73331e33f1552E706D56aa453ce19BCE314B4F59',
  'taiko': '0xcb2436774C3e191c85056d248EF4260ce5f27A9D',
  'qom': '0x7A52370716ea730585884F5BDB0f6E60C39b8C64',
  'matchain': '0xDa91510Bd8c50bfa54FC2BE2dD6dAbE03eA8496c',
  'ace': '0x025A2B4fCE1E0bD736D5cebe6C8a52229795376B',
  'sophon': '0x5f4867441d2416cA88B1b3fd38f21811680CD2C8',
  'vana': '0xFe92b91F3326e58557478c28EeAe1936E0c7148a',
  'odyssey': '0xD5F04861e1249F488ef8898607cF7ad0F334d823',
  'zero_network': '0x0307F341a18f1FC1f63a7Ceeac970245A08C5a80',
  'saga': '0x864DDc9B50B9A0dF676d826c9B9EDe9F8913a160',
  'hedera': '0x18fa376d92511dd04090566ab6144847c03557d8',
  'xrplevm': '0xaB3a12b26e72F4D6D9B579aCb5027a0918eF1114',
  'vechain': '0x8B2fF167683c5e1DFD6717d934B560F20cf9F2a3',
  'eventum': '0xc7dEfc896E1Dd9D98AEa402d928C78c0FD1dc36C',
  'somnia': '0x5e44F178E8cF9B2F5409B6f18ce936aB817C5a11',
  'bitci': '0x777238B119cD07e6849b0817f284532DC0F9F8D9',
  'eteria': '0x8cC688B1F99b651ee00bB0Cb0aae61F416F8384b',
  'xone': '0xe39d7BCDdaBBD0526D143185Fb7b459099Fd40c9',
  'besc': '0xBcdb671cBC7711fE533E8B46E52EbC1470145F67',
  'capx': '0x8E1cd29c79dD1Dd4966Cd6A05EeC7d25B5f47f2b',
  'pepu': '0xBB6bf9447031408804af92aE6fBeDc002Dcb20aB',
  'ebc': '0x965b692662d431cc4714f4E6d1191b0B18733243',
  'citrea': '0xA738e84fdE890Bc60b99AF7ccE43990E534304de',
  'anubi': '0x2BaB36196519Ce9Cc31Bc4899FCBB8124A413b02',
  'srx': '0xFd4b34b5763f54a580a0d9f7997A2A993ef9ceE9',
  'xo': '0x7c6d6eAafF566E3B8a6D072ca1825E8F18141fDb',
  'quai': '0x00567637197E6554e2CF47a3988Cb7B819f4E92C',
  'adi': '0xcC5fae7aF4A6684d05D92Db59279B70e827F31BE',
  'krown': '0xBa9E76d893f88B42d90b954921118C269D203a2C',
  'kiteai': '0xE3104A157cc4C0d3c7C3a8c655092668D068c149',
  'eni': '0xbf9d276932DF9c0AA1644b2569482f7a754433be',
  'shido': '0xe3da1EC9e9BfEa1fE8C5905133c36A86351e4561',
  'prom': '0xfF785aF3De8C2cb5727A8665984E741c16679131',
  'btcwchain': '0xA0093EA76633A983364cb2582959870eaffDdea0',
  'merlin': '0x46063722c010AF39E465d286B84936A12aFb81F0',
}
