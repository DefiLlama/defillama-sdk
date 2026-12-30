import axios from "axios";

jest.mock("axios", () => ({
  ...jest.requireActual("axios"),
  post: jest.fn(),
}));
jest.mock("./common", () => ({
  ...jest.requireActual("./common"),
  sleepRandom: jest.fn().mockResolvedValue(undefined),
}));

import { getPrices } from "./coins";

const post = axios.post as jest.Mock;

beforeEach(() => {
  jest.clearAllMocks();
});

test("concurrent getPrices waiters rethrow when the shared fetch fails instead of resolving empty", async () => {
  post.mockRejectedValue(new Error("502 Bad Gateway"));

  const first = getPrices(["ethereum:0x0000000000000000000000000000000000000001"], 1700000000);
  const second = getPrices(["ethereum:0x0000000000000000000000000000000000000001"], 1700000000);

  const [r1, r2] = await Promise.allSettled([first, second]);
  expect(r1.status).toBe("rejected");
  expect(r2.status).toBe("rejected");
  // only the first caller executed the fetch (3 attempts, or 2 pro + 3 fallback when INTERNAL_API_KEY is set)
  const expectedAttempts = process.env.LLAMA_SDK_INTERNAL_API_KEY || process.env.SDK_INTERNAL_API_KEY || process.env.INTERNAL_API_KEY ? 5 : 3;
  expect(post).toHaveBeenCalledTimes(expectedAttempts);

  // after recovery, a subsequent fetch succeeds (token was not poisoned as unpriced)
  post.mockResolvedValueOnce({
    data: { coins: { "ethereum:0x0000000000000000000000000000000000000001": { price: 42, decimals: 18, symbol: "TOK", timestamp: 1700000000 } } },
  });
  const recovered = await getPrices(["ethereum:0x0000000000000000000000000000000000000001"], 1700000000);
  expect(recovered["ethereum:0x0000000000000000000000000000000000000001"].price).toBe(42);
});

test("negative-caches confirmed unpriced tokens so repeated calls skip re-fetching them", async () => {
  const unpriced = "ethereum:0x00000000000000000000000000000000000000ff";
  post.mockResolvedValueOnce({ data: { coins: {} } });

  const r1 = await getPrices([unpriced], 1700000123);
  expect(r1).toEqual({});
  expect(post).toHaveBeenCalledTimes(1);

  const r2 = await getPrices([unpriced], 1700000123);
  expect(r2).toEqual({});
  expect(post).toHaveBeenCalledTimes(1);
});

test("a null entry counts as unpriced instead of becoming an entry without a price", async () => {
  const [missing, priced] = ["ethereum:0x00000000000000000000000000000000000000fe", "ethereum:0x00000000000000000000000000000000000000fd"];
  post.mockResolvedValueOnce({ data: { coins: { [missing]: null, [priced]: { price: 0, decimals: 18, symbol: "TOK", timestamp: 1700000124 } } } });

  for (let i = 0; i < 2; i++) {
    const prices = await getPrices([missing, priced], 1700000124);
    expect(Object.keys(prices)).toEqual([priced]);
    expect(prices[priced].price).toBe(0);
  }
  expect(post).toHaveBeenCalledTimes(1);
});
