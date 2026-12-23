import NodeCache from 'node-cache';
import { ethers, Contract, Interface } from 'ethers';
import logger from '../logger';

/**
 * Balance Cache Service for IPE Token on Base Network
 *
 * IMPORTANT: For production, set BASE_MAINNET_RPC_URL environment variable to use a dedicated RPC provider.
 * Public RPC endpoints are rate-limited and not suitable for production use.
 *
 * Recommended providers:
 * - Coinbase Developer Platform (CDP): https://portal.cdp.coinbase.com/ (FREE)
 * - Alchemy: https://www.alchemy.com/ (FREE tier available)
 *
 * Example environment variable:
 * BASE_MAINNET_RPC_URL=https://base-mainnet.g.alchemy.com/v2/YOUR-API-KEY
 * or
 * BASE_MAINNET_RPC_URL=https://api.developer.coinbase.com/rpc/v1/base/YOUR-API-KEY
 */

// Constants
const IPE_TOKEN_ADDRESS = '0x5d48b042d4c479a5A9c25410fe0D66b742DC47dE';
const BASE_CHAIN_ID = 8453;

// Multicall3 is deployed at the same address on every major chain, Base included
const MULTICALL3_ADDRESS = '0xcA11bde05977b3631167028862bE2a173976CA11';
const MULTICALL_BATCH_SIZE = 250;

const UPDATER_CACHE_TTL = 600; // 10 minutes in seconds, matches the balance updater interval
const ON_DEMAND_CACHE_TTL = 120; // 2 minutes in seconds, for balances fetched during a request

const RPC_TIMEOUT_MS = 3000;
const MAX_RPC_ATTEMPTS = 3;
// After every endpoint tried has failed, serve known values for a while instead of stalling each request
const FAILURE_COOLDOWN_MS = 30 * 1000;

// ERC20 ABI - minimal interface for balanceOf and decimals
const erc20 = new Interface([
  'function balanceOf(address account) view returns (uint256)',
  'function decimals() view returns (uint8)',
]);

const MULTICALL3_ABI = [
  'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) view returns ((bool success, bytes returnData)[] returnData)',
];

// One entry per lowercased address, local to this process or function instance
const cache = new NodeCache({
  stdTTL: ON_DEMAND_CACHE_TTL,
  checkperiod: 120, // Check for expired keys every 2 minutes
  useClones: false, // Better performance, we don't mutate cached objects
});

// Last balance seen per address, used once the cache entry has expired and the RPC is down
const lastKnown = new Map<string, BalanceData>();
let retryRpcAt = 0;

// Multiple RPC endpoints for fallback
// If BASE_MAINNET_RPC_URL env var is set (e.g., Alchemy, CDP), use it as primary
// Otherwise fall back to public endpoints
const RPC_ENDPOINTS = process.env.BASE_MAINNET_RPC_URL
  ? [
      process.env.BASE_MAINNET_RPC_URL, // Primary: Your configured RPC (Alchemy, CDP, etc.)
      'https://mainnet.base.org',
      'https://base.llamarpc.com',
      'https://base-rpc.publicnode.com',
      'https://base.gateway.tenderly.co',
    ]
  : [
      'https://mainnet.base.org',
      'https://base.llamarpc.com',
      'https://base-rpc.publicnode.com',
      'https://base.gateway.tenderly.co',
    ];

let currentRpcIndex = 0;

// Initialize the Multicall3 contract on the current RPC endpoint
function createMulticall(): Contract {
  const rpcUrl = RPC_ENDPOINTS[currentRpcIndex];
  const isCustomRpc = currentRpcIndex === 0 && process.env.BASE_MAINNET_RPC_URL;

  logger.info('Creating provider', {
    service: 'balanceCache',
    rpcUrl: isCustomRpc ? 'Custom RPC (from BASE_MAINNET_RPC_URL env)' : rpcUrl,
    index: currentRpcIndex,
    type: isCustomRpc ? 'production' : 'public',
  });

  // ethers defaults to a 5 minute timeout and 12 retries, far longer than a request can wait
  const request = new ethers.FetchRequest(rpcUrl);
  request.timeout = RPC_TIMEOUT_MS;
  request.setThrottleParams({ maxAttempts: 1 });

  const provider = new ethers.JsonRpcProvider(request, BASE_CHAIN_ID, {
    staticNetwork: true, // Optimization for faster calls
  });
  return new Contract(MULTICALL3_ADDRESS, MULTICALL3_ABI, provider);
}

let multicall = createMulticall();

// Log RPC configuration on module load
if (process.env.BASE_MAINNET_RPC_URL) {
  logger.info('Balance cache using custom RPC endpoint from BASE_MAINNET_RPC_URL', {
    service: 'balanceCache',
    fallbackCount: RPC_ENDPOINTS.length - 1,
  });
} else {
  logger.warn('Balance cache using public RPC endpoints (not recommended for production)', {
    service: 'balanceCache',
    recommendation: 'Set BASE_MAINNET_RPC_URL environment variable for production use',
    endpoints: RPC_ENDPOINTS,
  });
}

// Switch to next RPC endpoint on failure
function switchRpcEndpoint() {
  currentRpcIndex = (currentRpcIndex + 1) % RPC_ENDPOINTS.length;
  logger.warn('Switching RPC endpoint', {
    service: 'balanceCache',
    index: currentRpcIndex,
  });
  multicall = createMulticall();
}

// Balance data structure
export interface BalanceData {
  address: string;
  balance: string; // Formatted balance (e.g., "1234.56")
  balanceRaw: string; // Raw balance as string (for sorting)
  decimals: number;
  lastUpdated: number; // Timestamp
}

export interface BalanceMap {
  [address: string]: BalanceData;
}

/** ethers puts the request URL, and with it any RPC API key, in error.message but not in shortMessage. */
function describeError(error: unknown): string {
  if (ethers.isError(error, 'SERVER_ERROR') || ethers.isError(error, 'TIMEOUT')) return error.shortMessage;
  return error instanceof Error ? error.message : String(error);
}

function normalizeAddresses(addresses: string[]): string[] {
  const unique = new Set(addresses.map((address) => address.toLowerCase()));
  return Array.from(unique).filter((address) => ethers.isAddress(address));
}

/** Read the balances of one batch of addresses with a single eth_call. */
async function readBalances(addresses: string[]): Promise<BalanceMap> {
  const calls = [
    erc20.encodeFunctionData('decimals'),
    ...addresses.map((address) => erc20.encodeFunctionData('balanceOf', [address])),
  ].map((callData) => ({ target: IPE_TOKEN_ADDRESS, allowFailure: true, callData }));

  const [decimalsResult, ...balanceResults]: Array<{ success: boolean; returnData: string }> =
    await multicall.aggregate3(calls);
  if (!decimalsResult.success) {
    throw new Error('Failed to read token decimals');
  }
  const decimals = Number(erc20.decodeFunctionResult('decimals', decimalsResult.returnData)[0]);

  const balances: BalanceMap = {};
  const timestamp = Date.now();

  balanceResults.forEach(({ success, returnData }, i) => {
    if (!success) return; // Left out rather than reported as a zero balance
    const balance: bigint = erc20.decodeFunctionResult('balanceOf', returnData)[0];
    balances[addresses[i]] = {
      address: addresses[i],
      balance: parseFloat(ethers.formatUnits(balance, decimals)).toLocaleString('en-US', {
        minimumFractionDigits: 0,
        maximumFractionDigits: 2,
      }),
      balanceRaw: balance.toString(),
      decimals,
      lastUpdated: timestamp,
    };
  });

  return balances;
}

/**
 * Fetch IPE token balances for multiple addresses through Multicall3.
 * Moves on to the next RPC endpoint when one fails; throws once the attempts run out.
 */
export async function fetchBulkBalances(addresses: string[]): Promise<BalanceMap> {
  const targets = normalizeAddresses(addresses);
  const balances: BalanceMap = {};
  const startTime = Date.now();
  let failures = 0;

  for (let i = 0; i < targets.length; ) {
    try {
      Object.assign(balances, await readBalances(targets.slice(i, i + MULTICALL_BATCH_SIZE)));
      i += MULTICALL_BATCH_SIZE;
    } catch (error) {
      failures++;
      logger.warn('Failed to fetch IPE balances', {
        service: 'balanceCache',
        attempt: failures,
        error: describeError(error),
      });
      switchRpcEndpoint();
      if (failures >= MAX_RPC_ATTEMPTS) throw error;
    }
  }

  logger.info('Bulk balance fetch completed', {
    service: 'balanceCache',
    addressCount: targets.length,
    successCount: Object.keys(balances).length,
    duration: `${Date.now() - startTime}ms`,
  });

  return balances;
}

function storeBalances(balances: BalanceMap, ttl: number) {
  for (const [address, data] of Object.entries(balances)) {
    cache.set(address, data, ttl);
    lastKnown.set(address, data);
  }
}

/**
 * Update the balance cache with fresh data
 */
export async function updateBalanceCache(addresses: string[]): Promise<void> {
  try {
    storeBalances(await fetchBulkBalances(addresses), UPDATER_CACHE_TTL);
  } catch (error) {
    logger.error('Failed to update balance cache', {
      service: 'balanceCache',
      error: describeError(error),
    });
    // Don't throw - we want the background job to continue even if one update fails
  }
}

/**
 * Get balances from the cache and fetch only the missing ones, so it works with
 * or without the background updater. Never throws: if the RPC is unavailable, an
 * address gets its last known balance, or is left out if there is none.
 */
export async function getCachedBalances(addresses: string[]): Promise<BalanceMap> {
  const requested = normalizeAddresses(addresses);
  const balances: BalanceMap = cache.mget<BalanceData>(requested);
  const missing = requested.filter((address) => !balances[address]);
  if (missing.length === 0) return balances;

  if (Date.now() >= retryRpcAt) {
    try {
      const fresh = await fetchBulkBalances(missing);
      storeBalances(fresh, ON_DEMAND_CACHE_TTL);
      Object.assign(balances, fresh);
    } catch (error) {
      retryRpcAt = Date.now() + FAILURE_COOLDOWN_MS;
      logger.error('IPE balances unavailable, using last known values', {
        service: 'balanceCache',
        addressCount: missing.length,
        error: describeError(error),
      });
    }
  }

  for (const address of missing) {
    const known = lastKnown.get(address);
    if (!balances[address] && known) balances[address] = known;
  }
  return balances;
}

/**
 * Get balance for a single address
 */
export async function getCachedBalance(address: string): Promise<BalanceData | null> {
  const balances = await getCachedBalances([address]);
  return balances[address.toLowerCase()] || null;
}

/**
 * Clear the cache (useful for testing or manual refresh)
 */
export function clearCache(): void {
  cache.flushAll();
  lastKnown.clear();
  retryRpcAt = 0;
  logger.info('Balance cache cleared', { service: 'balanceCache' });
}

/**
 * Get cache statistics
 */
export function getCacheStats() {
  return {
    hasCache: cache.keys().length > 0,
    stats: cache.getStats(),
    ttl: ON_DEMAND_CACHE_TTL,
  };
}
