import axios from "axios";
import { getEnvValue } from "./env";
import runInPromisePool from "./promisePool";
import { formError, sleepRandom } from "./common";
import { sliceIntoChunks } from ".";

type CoinsApiData = {
  decimals: number;
  price: number;
  symbol: string;
  timestamp: number;
  PK?: string;
  isDistressed?: boolean;
};

type McapsApiData = {
  mcap: number;
  timestamp: number;
};

const coinsApiKey = getEnvValue("COINS_API_KEY")
const proApiKey = getEnvValue("INTERNAL_API_KEY")
const bodySize = 150;
const UNPRICED = Symbol("UNPRICED");

// A key the coins api left out of a successful response. The api answers with whatever its redis layer had as soon as half
// of the requested keys are found (server/coins servingLayer), so a missing key is no proof that the coin has no price: the
// marker only saves the repeated lookups of one run, and the key is asked again once unpricedTTL has passed
const unpricedTTL = 1000 * 60 * 2
class Unpriced { constructor(public until: number) { } }

// the cached coin data, undefined when the key has to be fetched, UNPRICED when it was asked a moment ago and had no price
function readCachedCoin(cache: { [PK: string]: any }, pkNormalized: string): any {
  const cached = cache[pkNormalized]
  if (cached == null) return undefined
  if (!(cached instanceof Unpriced)) return cached
  if (cached.until > Date.now()) return UNPRICED
  delete cache[pkNormalized]
  return undefined
}

function getBodies(readKeys: string[], timestamp: number | "now") {
  const chunks = sliceIntoChunks(readKeys, bodySize);
  return chunks.map(chunk => {
    const body: any = { coins: chunk };
    if (timestamp !== "now") body.timestamp = timestamp;
    return body;
  })
}


async function restCallWrapper(
  request: () => Promise<any>,
  retries: number = 3,
  name: string = "-"
) {

  retries--;

  try {
    const res = await request();
    return res;
  } catch (e: any) {
    if (retries <= 0)
      throw formError(e);
  }
  await sleepRandom(2_000 + 10_000, 2_000);
  return restCallWrapper(request, retries, name);
}

async function fetchWithProFallback(body: any, subRoute: string) {
  // if pro api key is set, try the pro route first and fall back to the normal route on failure
  if (proApiKey) {
    try {
      return await restCallWrapper(() => axios.post(
        `https://pro-api.llama.fi/${proApiKey}/coins/${subRoute}`, body, {
        headers: { "Content-Type": "application/json" },
      }), 2);
    } catch (e) {
      // fall through to the normal route below
    }
  }

  return restCallWrapper(() => axios.post(
    `https://coins.llama.fi/${subRoute}`, body, {
    headers: { "Content-Type": "application/json" },
    params: { source: "internal", apikey: coinsApiKey },
  }));
}

const nowCacheTTL = 1000 * 60 * 30 // 30 minutes, matches priceUpdateTime in computeTVL
let lastNowCacheClear = +Date.now();

function seedNowPriceCache() {
  return {
    "coingecko:tether": {
      price: 1,
      symbol: "USDT",
      timestamp: Math.floor(Date.now() / 1e3 + 3600), // an hour from script start time
    },
  };
}

const priceCacheAll: { [timestamp: string]: { [PK: string]: any } } = {
  now: seedNowPriceCache()
};

const mcapCacheAll: { [timestamp: string]: { [PK: string]: any } } = {};
const inflightCoins = new Map<string, Promise<void>>();

// Micro-batch concurrent getPrices/getMcaps requests sharing (dataType, timestamp) within a short window
// so parallel adapters requesting 1-5 coins each collapse into a single POST (up to `bodySize` keys).
const coalesceWindowMs = (() => {
  const raw = process.env.COINS_COALESCE_MS;
  if (raw === undefined || raw === "") return 10;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 10;
})();

type PendingCoinsBatch = {
  bucketKey: string;
  dataType: "price" | "mcap";
  timestamp: number | "now";
  timestampString: string;
  subRoute: string;
  priceCache: { [PK: string]: any };
  keysByNorm: Map<string, string>; // normalized -> first caller's PK string
  trackedInflightKeys: string[];
  promise: Promise<void>;
  resolve: () => void;
  reject: (e: any) => void;
  timer?: ReturnType<typeof setTimeout>;
};

const pendingBatches = new Map<string, PendingCoinsBatch>();

function flushCoinsBatch(batch: PendingCoinsBatch) {
  if (pendingBatches.get(batch.bucketKey) !== batch) return;
  pendingBatches.delete(batch.bucketKey);
  if (batch.timer) { clearTimeout(batch.timer); batch.timer = undefined; }

  const keys = Array.from(batch.keysByNorm.values());
  const bodies = getBodies(keys, batch.timestamp);

  runInPromisePool({
    items: bodies,
    concurrency: 10,
    processor: async (body: any) => {
      if (!body.coins.length) return;
      const res = await fetchWithProFallback(body, batch.subRoute);
      const data = batch.dataType === "price" ? res.data.coins : res.data;

      const liveCache = (batch.dataType === "price" ? priceCacheAll : mcapCacheAll)[batch.timestampString];
      Object.entries(data).forEach(([PK, value]) => {
        if (value == null) return; // a null entry is a coin without data, same as a key that is missing
        const pkNormalized = PK.toLowerCase();
        batch.priceCache[pkNormalized] = value;
        if (liveCache && liveCache !== batch.priceCache) liveCache[pkNormalized] = value;
      });

      body.coins.forEach((PK: string) => {
        const pkNormalized = PK.toLowerCase();
        const coinData = readCachedCoin(batch.priceCache, pkNormalized);
        if (coinData === undefined) {
          // only after a successful response, and only for unpricedTTL
          const marker = new Unpriced(Date.now() + unpricedTTL);
          batch.priceCache[pkNormalized] = marker;
          if (liveCache && liveCache !== batch.priceCache) liveCache[pkNormalized] = marker;
        }
      });
    },
  }).then(
    () => batch.resolve(),
    (err) => batch.reject(err),
  ).finally(() => {
    for (const k of batch.trackedInflightKeys) {
      if (inflightCoins.get(k) === batch.promise) inflightCoins.delete(k);
    }
  });
}

function enqueueCoinsFetch(
  keys: string[],
  timestamp: number | "now",
  timestampString: string,
  dataType: "price" | "mcap",
  subRoute: string,
  priceCache: { [PK: string]: any },
): Promise<void> {
  const bucketKey = `${dataType}:${timestampString}`;
  let batch = pendingBatches.get(bucketKey);
  if (!batch) {
    let resolve!: () => void;
    let reject!: (e: any) => void;
    const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
    promise.catch(() => {}); // prevent unhandledRejection if no waiter is attached yet
    batch = {
      bucketKey, dataType, timestamp, timestampString, subRoute, priceCache,
      keysByNorm: new Map(),
      trackedInflightKeys: [],
      promise, resolve, reject,
    };
    pendingBatches.set(bucketKey, batch);
  }

  for (const PK of keys) {
    const pkNormalized = PK.toLowerCase();
    if (batch.keysByNorm.has(pkNormalized)) continue;
    batch.keysByNorm.set(pkNormalized, PK);
    const inflightKey = `${dataType}:${timestampString}:${pkNormalized}`;
    inflightCoins.set(inflightKey, batch.promise);
    batch.trackedInflightKeys.push(inflightKey);
  }

  if (coalesceWindowMs <= 0 || batch.keysByNorm.size >= bodySize) {
    flushCoinsBatch(batch);
  } else if (!batch.timer) {
    const b = batch;
    // never unref this timer: callers are waiting on the flush, and when it is the only thing pending (a script whose
    // last step is getPrices) an unref'd timer lets node exit with code 0 before a single request is sent
    b.timer = setTimeout(() => flushCoinsBatch(b), coalesceWindowMs);
  }

  return batch.promise;
}

export async function getPrices(readKeys: string[], timestamp: number | "now"): Promise<{ [address: string]: CoinsApiData }> {
  return getPricesData(readKeys, timestamp, "price") as any
}

async function getPricesData(
  readKeys: string[],
  timestamp: number | "now",
  dataType: "price" | "mcap"
): Promise<any> {
  if (!readKeys.length) return {};

  // expire the "now" caches so current prices are never served older than nowCacheTTL
  if (+Date.now() - lastNowCacheClear > nowCacheTTL) {
    lastNowCacheClear = +Date.now();
    priceCacheAll.now = seedNowPriceCache();
    delete mcapCacheAll.now;
  }

  const cacheAllObject = dataType === "price" ? priceCacheAll : mcapCacheAll
  const subRoute = dataType === "price" ? "prices" : "mcaps"

  const aggregatedRes: { [address: string]: any } = {};
  const timestampString = timestamp.toString()
  const priceCache = cacheAllObject[timestampString] || {};
  if (!cacheAllObject[timestampString]) cacheAllObject[timestampString] = priceCache

  // map each normalized key to all caller-provided casing variants so deduped fetches populate every caller key
  const originalsByNorm = new Map<string, string[]>();
  const toFetch: string[] = [];
  const toWait = new Set<Promise<void>>();
  const waitedNorms: string[] = [];

  for (const PK of readKeys) {
    const pkNormalized = PK.toLowerCase();
    const pkData = readCachedCoin(priceCache, pkNormalized);
    if (pkData === UNPRICED) continue;
    if (pkData !== undefined) {
      aggregatedRes[PK] = { ...pkData, PK };
      continue;
    }
    const existing = originalsByNorm.get(pkNormalized);
    if (existing) {
      existing.push(PK);
      continue;
    }
    originalsByNorm.set(pkNormalized, [PK]);
    const inflightKey = `${dataType}:${timestampString}:${pkNormalized}`;
    const pending = inflightCoins.get(inflightKey);
    if (pending) {
      toWait.add(pending);
      waitedNorms.push(pkNormalized);
    } else {
      toFetch.push(PK);
    }
  }

  if (toFetch.length) {
    const batchPromise = enqueueCoinsFetch(toFetch, timestamp, timestampString, dataType, subRoute, priceCache);
    toWait.add(batchPromise);
    for (const PK of toFetch) waitedNorms.push(PK.toLowerCase());
  }

  if (toWait.size) {
    await Promise.all(toWait);
    for (const pkNormalized of waitedNorms) {
      const coinData = readCachedCoin(priceCache, pkNormalized);
      if (coinData !== undefined && coinData !== UNPRICED) {
        for (const orig of originalsByNorm.get(pkNormalized) ?? []) {
          aggregatedRes[orig] = { ...coinData, PK: orig };
        }
      }
    }
  }

  return aggregatedRes;
}


export async function getMcaps(
  readKeys: string[],
  timestamp: number | "now"
): Promise<{ [address: string]: McapsApiData }> {
  return getPricesData(readKeys, timestamp, "mcap") as any
}
