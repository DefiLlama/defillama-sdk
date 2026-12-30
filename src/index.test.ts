import { getTimestamp } from "./util";
import { types } from "./index";
type Address = types.Address;
type Chain = types.Chain;

test("imports", async () => {
  let data = await import('./index')
  let chainUtils: any = { ...data.chainUtils }
  expect(data.providerListJSON).toBeDefined()
  expect(data.providerListJSON.ethereum).toBeDefined()

  // exclude dynamic data from snapshot
  delete chainUtils.chainKeyToChainLabelMap
  delete chainUtils.chainLabelsToKeyMap
  
  
  const {providers,  ...configCopy } = data.api2.config 
  const dataCopy = { ...data, api2: { ...data.api2, config: configCopy }, chainUtils }
  delete (dataCopy as any).providerListJSON

  // chains has hundreds of exports, snapshot only the module list here (each module has its own test file)
  expect(Object.keys(data.chains).sort()).toEqual([
    'algorand', 'aptos', 'cardano', 'cosmos', 'icon', 'icp', 'near', 'ontology', 'rpc', 'starknet', 'stellar', 'substrate', 'sui', 'svm', 'tezos', 'ton', 'tron', 'utxo', 'xrpl', 'zilliqa',
  ])
  expect(typeof data.chains.svm.getAccounts).toBe('function')
  expect(typeof data.chains.cosmos.queryContract).toBe('function')
  delete (dataCopy as any).chains
  let _testChainTypeImport: Chain
  let _testAddressTypeImport: Address = '0x'

  expect(dataCopy).toMatchInlineSnapshot(`
{
  "Balances": [Function],
  "ChainApi": [Function],
  "api": {
    "abi": {
      "bytecodeCall": [Function],
      "call": [Function],
      "multiCall": [Function],
    },
    "config": {
      "getProvider": [Function],
      "setProvider": [Function],
    },
    "erc20": {
      "balanceOf": [Function],
      "decimals": [Function],
      "info": [Function],
      "symbol": [Function],
      "totalSupply": [Function],
    },
    "eth": {
      "getBalance": [Function],
      "getBalances": [Function],
    },
    "util": {
      "convertToBigInt": [Function],
      "getLatestBlock": [Function],
      "getLogs": [Function],
      "getTimestamp": [Function],
      "lookupBlock": [Function],
      "normalizeAddress": [Function],
      "normalizeBalances": [Function],
      "normalizePrefixes": [Function],
      "runInPromisePool": [Function],
      "sliceIntoChunks": [Function],
      "tableToString": [Function],
    },
  },
  "api2": {
    "abi": {
      "bytecodeCall": [Function],
      "call": [Function],
      "fetchList": [Function],
      "multiCall": [Function],
    },
    "config": {
      "ETHER_ADDRESS": "0x0000000000000000000000000000000000000000",
      "TEN": 10n,
      "getProvider": [Function],
      "handleDecimals": [Function],
      "setProvider": [Function],
    },
    "erc20": {
      "balanceOf": [Function],
      "decimals": [Function],
      "info": [Function],
      "symbol": [Function],
      "totalSupply": [Function],
    },
    "eth": {
      "getBalance": [Function],
      "getBalances": [Function],
    },
    "util": {
      "convertToBigInt": [Function],
      "getLatestBlock": [Function],
      "getLogs": [Function],
      "getTimestamp": [Function],
      "lookupBlock": [Function],
      "normalizeAddress": [Function],
      "normalizeBalances": [Function],
      "normalizePrefixes": [Function],
      "runInPromisePool": [Function],
      "sliceIntoChunks": [Function],
      "tableToString": [Function],
    },
  },
  "blocks": {
    "chainsForBlocks": [
      "avax",
      "bsc",
      "polygon",
      "arbitrum",
    ],
    "getBlock": [Function],
    "getBlockNumber": [Function],
    "getBlocks": [Function],
    "getChainBlocks": [Function],
    "getCurrentBlocks": [Function],
    "getLatestBlock": [Function],
    "lookupBlock": [Function],
  },
  "cache": {
    "ONE_WEEK": 604800000,
    "cachedFetch": [Function],
    "compressCache": [Function],
    "currentVersion": "zlib-1.0",
    "deleteCache": [Function],
    "getTempLocalCache": [Function],
    "parseCache": [Function],
    "readCache": [Function],
    "readExpiringJsonCache": [Function],
    "writeCache": [Function],
    "writeExpiringJsonCache": [Function],
  },
  "callStats": {
    "DEFAULT_MIN_CALLS": 1,
    "DEFAULT_READS_MAX": 2000,
    "ES_HOST_INDEX": "adapter-call-hosts",
    "ES_INDEX": "adapter-calls",
    "ES_READS_INDEX": "adapter-reads",
    "INDEXER_METHOD": "indexer",
    "MAX_HOSTS_PER_RUN": 25,
    "OTHER_CHAIN": "_other",
    "buildDocs": [Function],
    "flushActive": [Function],
    "getCurrent": [Function],
    "getMinCalls": [Function],
    "ignoreHost": [Function],
    "install": [Function],
    "mergeSnapshots": [Function],
    "recordBalanceRead": [Function],
    "recordLogs": [Function],
    "recordMethod": [Function],
    "recordReads": [Function],
    "registerEndpoints": [Function],
    "report": [Function],
    "resolveChain": [Function],
    "run": [Function],
    "snapshot": [Function],
  },
  "chainUtils": {
    "getChainKeyFromLabel": [Function],
    "getChainLabelFromKey": [Function],
    "getDeadChains": [Function],
    "getDeadChainsSet": [Function],
    "getSluggifiedChainLabel": [Function],
    "isDeadChain": [Function],
    "sluggifyString": [Function],
    "updateChainLabels": [Function],
    "updateData": [Function],
  },
  "coins": {
    "getMcaps": [Function],
    "getPrices": [Function],
  },
  "elastic": {
    "addDebugLog": [Function],
    "addErrorLog": [Function],
    "addRuntimeLog": [Function],
    "dayOf": [Function],
    "getAllLogs": [Function],
    "getClient": [Function],
    "reportIssues": [Function],
    "search": [Function],
    "writeLog": [Function],
  },
  "erc20": {
    "balanceOf": [Function],
    "decimals": [Function],
    "info": [Function],
    "symbol": [Function],
    "totalSupply": [Function],
  },
  "getEventLogs": [Function],
  "getProvider": [Function],
  "graph": {
    "modifyEndpoint": [Function],
    "request": [Function],
  },
  "humanizeNumber": [Function],
  "indexer": {
    "getChainIndexerVersion": [Function],
    "getLogs": [Function],
    "getTokenTransfers": [Function],
    "getTransactions": [Function],
    "isIndexer2Enabled": [Function],
    "isIndexerEnabled": [Function],
    "supportedChainSet2": Set {
      "ethereum",
      "optimism",
      "bsc",
      "xdai",
      "unichain",
      "polygon",
      "monad",
      "sonic",
      "xlayer",
      "op_bnb",
      "era",
      "hyperliquid",
      "polygon_zkevm",
      "soneium",
      "megaeth",
      "robinhood",
      "base",
      "mode",
      "arbitrum",
      "arbitrum_nova",
      "avax",
      "linea",
      "berachain",
      "blast",
      "scroll",
    },
  },
  "isIndexerSqlEnabled": [Function],
  "log": [Function],
  "logTable": [Function],
  "queryClickhouse": [Function],
  "queryIndexerSql": [Function],
  "rpcCallCache": {
    "RPC_CALL_CACHE_FAILURE_CONFIRM_GAP": 600,
    "RPC_CALL_CACHE_TTL": {
      "empty": 43200,
      "failure": 86400,
      "generic": 43200,
      "immutable": 2592000,
    },
    "closeRpcCallCache": [Function],
    "getRpcCallCacheKey": [Function],
    "getRpcCallCacheRule": [Function],
    "isRpcCallCacheAddressEnabled": [Function],
    "isRpcCallCacheEmptyEnabled": [Function],
    "isRpcCallCacheEnabled": [Function],
    "isRpcCallCacheErrorEnabled": [Function],
    "isRpcCallCacheHit": [Function],
    "isRpcCallCacheInMemoryEnabled": [Function],
    "isRpcCallCacheRuleActive": [Function],
    "readRpcCallCache": [Function],
    "rpcCallCacheStats": {
      "errors": 0,
      "hits": 0,
      "l1Hits": 0,
      "misses": 0,
      "writes": 0,
    },
    "writeRpcCallCache": [Function],
  },
  "sdkCache": {
    "getCache": [Function],
    "retriveCache": [Function],
    "saveCache": [Function],
    "setCache": [Function],
    "startCache": [Function],
  },
  "setProvider": [Function],
  "tron": {
    "call": [Function],
    "getBalance": [Function],
    "getBalances": [Function],
    "hexifyTarget": [Function],
    "multiCall": [Function],
    "unhexifyTarget": [Function],
  },
  "types": {},
  "util": {
    "blocks": {
      "chainsForBlocks": [
        "avax",
        "bsc",
        "polygon",
        "arbitrum",
      ],
      "getBlock": [Function],
      "getBlockNumber": [Function],
      "getBlocks": [Function],
      "getChainBlocks": [Function],
      "getCurrentBlocks": [Function],
      "getLatestBlock": [Function],
      "lookupBlock": [Function],
    },
    "convertToBigInt": [Function],
    "discord": {
      "sendMessage": [Function],
    },
    "evmToTronAddress": [Function],
    "fetchJson": [Function],
    "formError": [Function],
    "formErrorString": [Function],
    "getEVMChainSet": [Function],
    "getEVMProvidersConfigMap": [Function],
    "getHash": [Function],
    "getProviderUrl": [Function],
    "getTimestamp": [Function],
    "getUniqueAddresses": [Function],
    "humanizeNumber": {
      "humanizeNumber": [Function],
    },
    "isEvmChain": [Function],
    "mergeBalances": [Function],
    "normalizeAddress": [Function],
    "postJson": [Function],
    "removeTokenBalance": [Function],
    "runInPromisePool": [Function],
    "shortenString": [Function],
    "sleep": [Function],
    "sleepRandom": [Function],
    "sliceIntoChunks": [Function],
    "sumChainTvls": [Function],
    "sumMultiBalanceOf": [Function],
    "sumSingleBalance": [Function],
    "tableToString": [Function],
    "tronToEvmAddress": [Function],
  },
}
`);
});
test("getTimestamp", async () => {
  type Block = {
    block: number;
    chain: any;
  };
  const blocks: Block[] = [
    { block: 16527520, chain: "ethereum" },
    { block: 20265031, chain: "bsc" },
    { block: 38247545, chain: "polygon" },
    { block: 22, chain: "arbitrum" },
  ];
  const timestamps: number[] = await Promise.all(
    blocks.map((b: Block) => getTimestamp(b.block, b.chain)),
  );
  expect(timestamps).toEqual([1675176719, 1659972621, 1674081829, 1622251195]);
});
