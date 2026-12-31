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

// the coins api answers with a partial response when its redis layer misses a key, so a missing key is not final
test("an unpriced token is asked again after two minutes and gets its price", async () => {
  const token = "ethereum:0x00000000000000000000000000000000000000fe";
  post.mockResolvedValueOnce({ data: { coins: {} } });
  expect(await getPrices([token], 1700000456)).toEqual({});

  const now = Date.now();
  const dateNow = jest.spyOn(Date, "now").mockImplementation(() => now + 2 * 60 * 1000 + 1);
  post.mockResolvedValueOnce({ data: { coins: { [token]: { price: 7, decimals: 18, symbol: "TOK", timestamp: 1700000456 } } } });
  const priced = await getPrices([token], 1700000456);
  dateNow.mockRestore();

  expect(priced[token].price).toBe(7);
  expect(post).toHaveBeenCalledTimes(2);
});

test("a null entry in the response is a coin without a price, not a priced coin", async () => {
  const token = "ethereum:0x00000000000000000000000000000000000000fd";
  post.mockResolvedValueOnce({ data: { coins: { [token]: null } } });

  expect(await getPrices([token], 1700000789)).toEqual({});
});

test("coalesces concurrent getPrices calls for different tokens into a single POST request", async () => {
  const t1 = "ethereum:0x00000000000000000000000000000000000000a1";
  const t2 = "ethereum:0x00000000000000000000000000000000000000a2";
  post.mockResolvedValueOnce({
    data: {
      coins: {
        [t1]: { price: 10, decimals: 18, symbol: "A1", timestamp: 1700000999 },
        [t2]: { price: 20, decimals: 6, symbol: "A2", timestamp: 1700000999 },
      },
    },
  });

  const [r1, r2] = await Promise.all([
    getPrices([t1], 1700000999),
    getPrices([t2], 1700000999),
  ]);

  expect(post).toHaveBeenCalledTimes(1);
  expect(post.mock.calls[0][1].coins).toEqual([t1, t2]);
  expect(r1[t1].price).toBe(10);
  expect(r2[t2].price).toBe(20);
});

test("the batching timer keeps the process alive: a script whose last step is getPrices still gets its answer", async () => {
  const token = "ethereum:0x00000000000000000000000000000000000000b1";
  post.mockResolvedValueOnce({
    data: { coins: { [token]: { price: 3, decimals: 18, symbol: "B1", timestamp: 1700001234 } } },
  });

  const setTimeoutSpy = jest.spyOn(global, "setTimeout");
  const pending = getPrices([token], 1700001234);
  const timers = setTimeoutSpy.mock.results.map(r => r.value as NodeJS.Timeout);
  setTimeoutSpy.mockRestore();

  // an unref'd timer lets node exit with code 0 before the request is sent when nothing else is pending
  expect(timers.length).toBe(1);
  expect(timers[0].hasRef()).toBe(true);
  expect((await pending)[token].price).toBe(3);
});
