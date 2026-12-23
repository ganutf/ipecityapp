import { ethers } from "ethers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getBalanceUpdaterStatus } from "../../jobs/balanceUpdater";
import { clearCache, getCachedBalance, getCachedBalances } from "../balanceCache";
import { fetchBalance, fetchBalances } from "../ProfileEnrichmentService";

const ALICE = "0x7582Cde92962A71143185A6f8F397F52cC86ECFf";
const BOB = "0xb8Fa2D652dC7413A764816437D49e152f73af260";

const multicall = new ethers.Interface([
  "function aggregate3((address target, bool allowFailure, bytes callData)[] calls) view returns ((bool success, bytes returnData)[] returnData)",
]);
const erc20 = new ethers.Interface([
  "function balanceOf(address account) view returns (uint256)",
  "function decimals() view returns (uint8)",
]);

/** Addresses requested in each eth_call, answered by a fake Multicall3. */
let rpcCalls: string[][];
let rpcUp: boolean;
let balances: Record<string, bigint>;

ethers.FetchRequest.registerGetUrl(async (req) => {
  const { id, params } = JSON.parse(Buffer.from(req.body!).toString());
  const [calls] = multicall.decodeFunctionData("aggregate3", params[0].data);
  const addresses: string[] = [];
  const results = calls.map(({ callData }: { callData: string }) => {
    const call = erc20.parseTransaction({ data: callData })!;
    if (call.name === "decimals") return [true, erc20.encodeFunctionResult("decimals", [18])];
    addresses.push(call.args[0]);
    const balance = balances[call.args[0]];
    return balance === undefined ? [false, "0x"] : [true, erc20.encodeFunctionResult("balanceOf", [balance])];
  });
  rpcCalls.push(addresses);
  if (!rpcUp) return { statusCode: 503, statusMessage: "Service Unavailable", headers: {}, body: null };
  return {
    statusCode: 200,
    statusMessage: "OK",
    headers: { "content-type": "application/json" },
    body: Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, result: multicall.encodeFunctionResult("aggregate3", [results]) })),
  };
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  clearCache();
  rpcCalls = [];
  rpcUp = true;
  balances = { [ALICE]: ethers.parseEther("1234.567"), [BOB]: 0n };
});

afterEach(() => {
  vi.useRealTimers();
});

const advance = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);

describe("balanceCache without the background updater", () => {
  it("fetches all balances on demand in one RPC call, then serves them from the cache", async () => {
    expect(getBalanceUpdaterStatus().isActive).toBe(false);

    const result = await getCachedBalances([ALICE, BOB, ALICE.toLowerCase()]);
    expect(result[ALICE.toLowerCase()]).toMatchObject({ balance: "1,234.57", balanceRaw: "1234567000000000000000", decimals: 18 });
    expect(result[BOB.toLowerCase()]).toMatchObject({ balance: "0", balanceRaw: "0" });

    await getCachedBalances([ALICE, BOB]);
    expect(rpcCalls).toEqual([[ALICE, BOB]]);
  });

  it("fetches only missing addresses and keeps the ones already cached", async () => {
    await getCachedBalance(ALICE);
    await getCachedBalance(BOB);
    await getCachedBalances([ALICE, BOB]);
    expect(rpcCalls).toEqual([[ALICE], [BOB]]);
  });

  it("refreshes after the on-demand TTL", async () => {
    await getCachedBalance(ALICE);
    balances[ALICE] = ethers.parseEther("5");
    advance(121);
    expect((await getCachedBalance(ALICE))?.balance).toBe("5");
  });

  it("falls back to the last known balance and pauses RPC calls while the RPC is down", async () => {
    await getCachedBalance(ALICE);
    advance(121);
    rpcUp = false;
    rpcCalls = [];

    const result = await getCachedBalances([ALICE, BOB]);
    expect(result[ALICE.toLowerCase()].balance).toBe("1,234.57");
    expect(result).not.toHaveProperty(BOB.toLowerCase());
    expect(rpcCalls).toHaveLength(3); // one attempt on each of three endpoints

    await getCachedBalances([ALICE, BOB]);
    expect(rpcCalls).toHaveLength(3);

    rpcUp = true;
    advance(31);
    expect((await getCachedBalance(BOB))?.balance).toBe("0");
  });

  it("does not cache or report zero when a single balance cannot be read", async () => {
    delete balances[BOB];
    expect(await getCachedBalance(BOB)).toBeNull();
    balances[BOB] = ethers.parseEther("7");
    expect((await getCachedBalance(BOB))?.balance).toBe("7");
  });

  it("ignores malformed addresses instead of failing the whole list", async () => {
    const result = await getCachedBalances(["not-an-address", ALICE]);
    expect(Object.keys(result)).toEqual([ALICE.toLowerCase()]);
  });

  it("lets profile enrichment degrade quietly when nothing is known", async () => {
    rpcUp = false;
    expect(await fetchBalance(ALICE)).toBeNull();
    expect(await fetchBalances([ALICE, BOB])).toEqual({});
  });
});
