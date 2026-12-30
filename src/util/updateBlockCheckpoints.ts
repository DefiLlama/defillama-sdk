import * as fs from 'fs';
import * as path from 'path';
import axios from 'axios';
import { getChainKeyFromLabel } from './chainUtils';
import runInPromisePool from './promisePool';

export type CheckpointEntry = {
  /** Verified launch/floor block [blockNumber, unixSeconds] when block <= 100. */
  genesis?: [number, number];
  /** Ascending [blockNumber, unixSeconds] monthly checkpoints (1st of each UTC month). */
  points: [number, number][];
};

export type BlockCheckpointsFile = Record<string, CheckpointEntry>;

const TVL_THRESHOLD_USD = Number(process.env.BLOCK_CHECKPOINT_MIN_TVL ?? 50_000_000);
const OUTPUT_PATH = path.join(__dirname, 'blockCheckpoints.json');
const PROVIDERS_PATH = path.join(__dirname, '../../build/providers.json');
const BLOCK_SERVICE_BASE = (process.env.BLOCK_SERVICE_URL ?? 'http://blocks.llamao.fi').replace(/\/$/, '');

const EXTRA_ALIASES: Record<string, string> = {
  hyperevm: 'hyperliquid',
  'hyperliquid l1': 'hyperliquid',
  'zksync era': 'era',
  zksync: 'era',
  'op mainnet': 'optimism',
  plume: 'plume_mainnet',
  'plume mainnet': 'plume_mainnet',
  'bnb chain': 'bsc',
  binance: 'bsc',
  gnosis: 'xdai',
  avalanche: 'avax',
};

function getMonthlyTimestamps(startYear = 2015, startMonth = 8): number[] {
  const now = new Date();
  const endYear = now.getUTCFullYear();
  const endMonth = now.getUTCMonth() + 1; // 1-12
  const out: number[] = [];
  for (let y = startYear; y <= endYear; y++) {
    const mStart = y === startYear ? startMonth : 1;
    const mEnd = y === endYear ? endMonth : 12;
    for (let m = mStart; m <= mEnd; m++) {
      out.push(Math.floor(Date.UTC(y, m - 1, 1, 0, 0, 0) / 1000));
    }
  }
  return out;
}

async function fetchBlockAt(chain: string, ts: number): Promise<{ block: number; timestamp: number } | { beforeEarliest?: [number, number]; error: string }> {
  const urls = [
    `${BLOCK_SERVICE_BASE}/block/${chain}/${ts}`,
    `https://coins.llama.fi/block/${chain}/${ts}`,
  ];
  let lastErr = 'unknown error';
  for (const url of urls) {
    try {
      const { data } = await axios.get(url, { timeout: 15_000 });
      const block = Number(data?.block ?? data?.height);
      const timestamp = Number(data?.timestamp);
      if (Number.isInteger(block) && block > 0 && Number.isInteger(timestamp) && timestamp > 1_400_000_000) {
        // Ignore wildly off responses (> 7 days away from requested month start)
        if (Math.abs(timestamp - ts) <= 7 * 86400) {
          return { block, timestamp };
        }
        lastErr = `timestamp too far: got ${timestamp} for ${ts}`;
        continue;
      }
      lastErr = `invalid payload from ${url}`;
    } catch (e: any) {
      const errMsg = String(e?.response?.data?.error ?? e?.message ?? e);
      lastErr = errMsg;
      const m = errMsg.match(/is before the earliest available block (\d+) \(([^)]+)\)/);
      if (m) {
        const earliestBlock = Number(m[1]);
        const earliestTs = Math.floor(Date.parse(m[2]) / 1000);
        if (Number.isInteger(earliestBlock) && earliestBlock > 0 && Number.isFinite(earliestTs) && earliestTs > 1_400_000_000) {
          return { beforeEarliest: [earliestBlock, earliestTs], error: errMsg };
        }
        return { error: errMsg };
      }
      if (e?.response?.status === 404) return { error: errMsg };
    }
  }
  return { error: lastErr };
}

function mergeAndValidatePoints(existing: [number, number][], added: [number, number][]): [number, number][] {
  const byBlock = new Map<number, number>();
  for (const [b, t] of [...existing, ...added]) {
    if (Number.isInteger(b) && b > 0 && Number.isInteger(t) && t > 1_400_000_000) {
      byBlock.set(b, t);
    }
  }
  const sorted = [...byBlock.entries()].sort((a, b) => a[0] - b[0]);
  // Ensure strictly increasing timestamps as block numbers increase
  const clean: [number, number][] = [];
  for (const [b, t] of sorted) {
    if (clean.length && t < clean[clean.length - 1][1]) continue;
    clean.push([b, t]);
  }
  return clean;
}

async function probeGenesis(chain: string, beforeTs: number): Promise<[number, number] | undefined> {
  // Query /precise 40 days before the earliest monthly checkpoint: block-service returns the exact
  // earliest available block + timestamp when the chain launched after that date.
  const probeTs = Math.max(1_430_000_000, beforeTs - 40 * 86400);
  try {
    await axios.get(`${BLOCK_SERVICE_BASE}/block/${chain}/${probeTs}/precise`, { timeout: 15_000 });
  } catch (e: any) {
    const errMsg = String(e?.response?.data?.error ?? e?.message ?? e);
    const m = errMsg.match(/is before the earliest available block (\d+) \(([^)]+)\)/);
    if (m) {
      const b = Number(m[1]);
      const t = Math.floor(Date.parse(m[2]) / 1000);
      if (Number.isInteger(b) && b > 0 && b <= 100 && Number.isFinite(t) && t > 1_400_000_000) {
        return [b, t];
      }
    }
  }
  return undefined;
}

async function fetchChainCheckpoints(chain: string, existing?: CheckpointEntry): Promise<CheckpointEntry | null> {
  const existingPoints = existing?.points ?? [];
  const existingMonths = new Set(
    existingPoints.map(([, ts]) => {
      const d = new Date((ts + 3600) * 1000); // tolerate blocks seconds before UTC midnight
      return `${d.getUTCFullYear()}-${d.getUTCMonth() + 1}`;
    })
  );

  // Walk backwards from most recent month so we stop immediately upon hitting pre-genesis.
  const allMonthsDesc = getMonthlyTimestamps().reverse();
  const added: [number, number][] = [];
  let genesis: [number, number] | undefined = existing?.genesis;
  let consecutiveFailures = 0;

  for (const ts of allMonthsDesc) {
    const d = new Date(ts * 1000);
    const monthKey = `${d.getUTCFullYear()}-${d.getUTCMonth() + 1}`;
    if (genesis && ts < genesis[1]) break;
    if (existingMonths.has(monthKey)) {
      consecutiveFailures = 0;
      continue;
    }

    const res = await fetchBlockAt(chain, ts);
    if ('block' in res) {
      added.push([res.block, res.timestamp]);
      consecutiveFailures = 0;
      continue;
    }
    if (res.beforeEarliest) {
      const [b, t] = res.beforeEarliest;
      if (b <= 100 && (!genesis || b < genesis[0])) {
        genesis = [b, t];
      }
      // Once we hit beforeEarliest while walking backwards, all earlier months are also before launch/history
      break;
    }
    consecutiveFailures++;
    if (consecutiveFailures >= 3) break;
  }

  let points = mergeAndValidatePoints(existingPoints, genesis ? [genesis, ...added] : added);
  if (!genesis && points.length) {
    genesis = await probeGenesis(chain, points[0][1]);
    if (genesis) points = mergeAndValidatePoints(points, [genesis]);
  }
  if (points.length < 2 && !genesis) return existing ?? null;
  const entry: CheckpointEntry = { points };
  if (genesis) entry.genesis = genesis;
  return entry;
}

async function main() {
  const providers = JSON.parse(fs.readFileSync(PROVIDERS_PATH, 'utf8')) as Record<string, { rpc?: string[]; chainId?: number }>;
  const existing: BlockCheckpointsFile = fs.existsSync(OUTPUT_PATH)
    ? JSON.parse(fs.readFileSync(OUTPUT_PATH, 'utf8'))
    : {};

  const { data: chains } = await axios.get('https://api.llama.fi/v2/chains', { timeout: 30_000 });
  const targetChains = new Set<string>(Object.keys(existing));

  for (const c of chains as Array<{ name: string; tvl: number }>) {
    if (!c?.name || !(c.tvl >= TVL_THRESHOLD_USD)) continue;
    const lower = c.name.toLowerCase();
    const mapped = EXTRA_ALIASES[lower] ?? getChainKeyFromLabel(c.name);
    if (providers[mapped]?.rpc?.length) {
      targetChains.add(mapped);
    } else if (providers[lower]?.rpc?.length) {
      targetChains.add(lower);
    }
  }

  const chainList = [...targetChains].sort();
  console.log(`Updating monthly block checkpoints for ${chainList.length} EVM chains (TVL >= $${(TVL_THRESHOLD_USD / 1e6).toFixed(0)}M)...`);

  const updated: BlockCheckpointsFile = {};
  await runInPromisePool({
    items: chainList,
    concurrency: 6,
    processor: async (chain: string) => {
      try {
        const entry = await fetchChainCheckpoints(chain, existing[chain]);
        if (entry && (entry.points.length >= 2 || entry.genesis)) {
          updated[chain] = entry;
          console.log(`  ${chain}: ${entry.points.length} checkpoints${entry.genesis ? `, genesis block ${entry.genesis[0]} (${new Date(entry.genesis[1] * 1000).toISOString().slice(0, 10)})` : ''}`);
        } else {
          console.log(`  ${chain}: skipped (insufficient data)`);
        }
      } catch (e: any) {
        console.error(`  ${chain}: error (${e?.message ?? e})`);
        if (existing[chain]) updated[chain] = existing[chain];
      }
    },
  });

  const sortedOut: BlockCheckpointsFile = {};
  for (const key of Object.keys(updated).sort()) {
    sortedOut[key] = updated[key];
  }

  // Compact 1-line-per-chain formatting keeps diffs readable while cutting file size ~3x.
  const lines = Object.keys(sortedOut).map((key) => `  ${JSON.stringify(key)}: ${JSON.stringify(sortedOut[key])}`);
  fs.writeFileSync(OUTPUT_PATH, `{\n${lines.join(',\n')}\n}\n`);
  const totalPoints = Object.values(sortedOut).reduce((s, e) => s + e.points.length, 0);
  const bytes = fs.statSync(OUTPUT_PATH).size;
  console.log(`Wrote ${Object.keys(sortedOut).length} chains (${totalPoints} checkpoints, ${(bytes / 1024).toFixed(1)} KB) to ${OUTPUT_PATH}`);
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
