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

  const bodies = getBodies(toFetch, timestamp);
  const fetchPromise = bodies.length ? runInPromisePool({
    items: bodies,
    concurrency: 10,
    processor: async (body: any) => {
      if (!body.coins.length) return;
      const res = await fetchWithProFallback(body, subRoute);
      const data = dataType === "price" ? res.data.coins : res.data

      Object.entries(data).forEach(([PK, value]) => {
        if (value == null) return // a null entry is a coin without data, same as a key that is missing
        const pkNormalized = PK.toLowerCase()
        priceCache[pkNormalized] = value ?? UNPRICED
      })

      body.coins.forEach((PK: string) => {
        const pkNormalized = PK.toLowerCase()
        const coinData = readCachedCoin(priceCache, pkNormalized)
        if (coinData !== undefined && coinData !== UNPRICED) {
          for (const orig of originalsByNorm.get(pkNormalized) ?? [PK]) {
            aggregatedRes[orig] = { ...coinData, PK: orig }
          }
        } else if (coinData === undefined) {
          // only after a successful response, and only for unpricedTTL
          priceCache[pkNormalized] = new Unpriced(Date.now() + unpricedTTL);
        }
      })
    },
  }) : undefined;

  if (fetchPromise) {
    const trackedKeys = toFetch.map(PK => `${dataType}:${timestampString}:${PK.toLowerCase()}`);
    // Preserve rejection so concurrent waiters rethrow the same failure instead of caching empty/unpriced results
    const shared = fetchPromise.then(() => undefined);
    shared.catch(() => {}); // prevent unhandledRejection if no concurrent waiter awaits `shared`
    for (const k of trackedKeys) inflightCoins.set(k, shared);
    try {
      await fetchPromise;
    } finally {
      for (const k of trackedKeys) {
        if (inflightCoins.get(k) === shared) inflightCoins.delete(k);
      }
    }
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
