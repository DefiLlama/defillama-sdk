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
