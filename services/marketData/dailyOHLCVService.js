/**
 * dailyOHLCVService.js — Phase 9 PHS-03
 *
 * Read adapter cho financial.ohlcv_1d (data engine table).
 * Cache 5 phút per (symbol, days, exchange) — daily bars chỉ đổi end-of-day.
 * Graceful empty fallback giống intradayService — KHÔNG throw.
 *
 * Threats mitigated:
 *   T-09-11 (SQL injection): symbol/exchange/days validated + parameterized query only.
 *   T-09-12 (schema uncertainty): exchange-column fallback khi ohlcv_1d không có cột exchange.
 */
import { query } from '../../config/database.js';

const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const CLEANUP_EVERY_MS = 30 * 60 * 1000;
const MAX_DAYS = 500;

/** @type {Map<string, { data: Array, fetchedAt: number }>} */
const cache = new Map();

function cleanupCache() {
  const now = Date.now();
  for (const [k, v] of cache.entries()) {
    if (now - v.fetchedAt > CLEANUP_EVERY_MS) cache.delete(k);
  }
}
const CLEANUP_HANDLE = setInterval(cleanupCache, CLEANUP_EVERY_MS);
CLEANUP_HANDLE.unref?.();

/**
 * @param {string} symbol
 * @param {number} [days=60]
 * @param {string} [exchange='HOSE']
 * @returns {Promise<Array<{timestamp:string, open:number, high:number, low:number, close:number, volume:number}>>}
 */
export async function getDaily(symbol, days = 60, exchange = 'HOSE') {
  if (!symbol || typeof symbol !== 'string') return [];
  const safeSymbol = symbol.trim().toUpperCase();
  const safeDays = Math.min(MAX_DAYS, Math.max(1, Math.floor(Number(days) || 60)));
  const safeExchange = String(exchange || 'HOSE').trim().toUpperCase();

  const cacheKey = `${safeSymbol}:${safeExchange}:${safeDays}`;
  const now = Date.now();
  const cached = cache.get(cacheKey);
  if (cached && now - cached.fetchedAt < CACHE_TTL_MS) {
    return cached.data;
  }

  try {
    let result;
    try {
      // Try with exchange column first — may not exist depending on schema version
      result = await query(
        `SELECT timestamp, open, high, low, close, volume
         FROM financial.ohlcv_1d
         WHERE symbol = $1 AND exchange = $2
         ORDER BY timestamp DESC
         LIMIT $3`,
        [safeSymbol, safeExchange, safeDays]
      );
    } catch (innerErr) {
      // Fallback: schema may not have exchange column — retry with symbol-only filter
      if (innerErr.message && innerErr.message.includes('column')) {
        result = await query(
          `SELECT timestamp, open, high, low, close, volume
           FROM financial.ohlcv_1d
           WHERE symbol = $1
           ORDER BY timestamp DESC
           LIMIT $2`,
          [safeSymbol, safeDays]
        );
      } else {
        throw innerErr;
      }
    }

    const rows = (result.rows || []).map(r => ({
      timestamp: r.timestamp instanceof Date ? r.timestamp.toISOString() : String(r.timestamp),
      open: Number(r.open),
      high: Number(r.high),
      low: Number(r.low),
      close: Number(r.close),
      volume: Number(r.volume || 0),
    }));

    if (rows.length === 0) {
      console.warn(`[dailyOHLCVService] empty data for ${safeSymbol} (days=${safeDays})`);
    }
    cache.set(cacheKey, { data: rows, fetchedAt: now });
    return rows;
  } catch (err) {
    console.error(`[dailyOHLCVService] query failed ${safeSymbol}:`, err.message);
    cache.set(cacheKey, { data: [], fetchedAt: now });
    return [];
  }
}

/** Test helper — clears cache. */
export function clearDailyCache() {
  cache.clear();
}

export default { getDaily, clearDailyCache };
