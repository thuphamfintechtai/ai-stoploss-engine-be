/**
 * intradayService.js — Phase 9 PHS-01
 *
 * Read adapter cho 3 materialized views (ohlcv_5m, ohlcv_15m, ohlcv_1h) + raw ohlcv_1m + ohlcv_1d.
 * In-memory cache 30s per (symbol, exchange, timeframe, bars).
 * Graceful empty fallback — KHÔNG throw, để AI service fallback rule-based.
 *
 * Threats mitigated:
 *   T-09-02 (DoS via materialized view contention): cache 30s giảm DB hit, view stale return [] không crash.
 *   T-09-03 (Information disclosure via malformed query): bars clamped 1..500, timeframe whitelist.
 */
import { query } from '../../config/database.js';

const CACHE_TTL_MS = 30_000;
const CLEANUP_EVERY_MS = 5 * 60_000;
const MAX_BARS = 500;

const VALID_TIMEFRAMES = new Set(['1m', '5m', '15m', '1h', '1d']);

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
 * @param {string} symbol  e.g. 'VNM'
 * @param {string} timeframe  '1m' | '5m' | '15m' | '1h' | '1d'
 * @param {number} [bars=100]  1..500
 * @param {string} [exchange='HOSE']
 * @returns {Promise<Array<{ timestamp: string, open: number, high: number, low: number, close: number, volume: number }>>}
 */
export async function getIntradayOHLCV(symbol, timeframe, bars = 100, exchange = 'HOSE') {
  if (!symbol || typeof symbol !== 'string') {
    console.warn('[intradayService] invalid symbol:', symbol);
    return [];
  }
  if (!VALID_TIMEFRAMES.has(timeframe)) {
    console.warn(`[intradayService] invalid timeframe: ${timeframe}. Must be one of ${[...VALID_TIMEFRAMES].join(', ')}`);
    return [];
  }
  const safeBars = Math.min(MAX_BARS, Math.max(1, Math.floor(Number(bars) || 100)));
  const safeSymbol = String(symbol).trim().toUpperCase();
  const safeExchange = String(exchange || 'HOSE').trim().toUpperCase();

  const cacheKey = `${safeSymbol}:${safeExchange}:${timeframe}:${safeBars}`;
  const cached = cache.get(cacheKey);
  const now = Date.now();
  if (cached && now - cached.fetchedAt < CACHE_TTL_MS) {
    return cached.data;
  }

  // Map timeframe → table/view name. Whitelist guard prevents SQL injection.
  const tableName = `financial.ohlcv_${timeframe}`;
  // For raw tables (1m, 1d) use 'timestamp' column; for materialized views use 'bucket' alias
  const isRawTable = timeframe === '1m' || timeframe === '1d';
  const timeCol = isRawTable ? 'timestamp' : 'bucket';

  try {
    const result = await query(
      `SELECT
         ${isRawTable ? 'timestamp' : 'bucket AS timestamp'},
         open, high, low, close, volume
       FROM ${tableName}
       WHERE symbol = $1 AND exchange = $2
       ORDER BY ${timeCol} DESC
       LIMIT $3`,
      [safeSymbol, safeExchange, safeBars]
    );

    const rows = (result.rows || []).map(r => ({
      timestamp: r.timestamp instanceof Date ? r.timestamp.toISOString() : String(r.timestamp),
      open: Number(r.open),
      high: Number(r.high),
      low: Number(r.low),
      close: Number(r.close),
      volume: Number(r.volume || 0),
    }));

    if (rows.length === 0) {
      console.warn(`[intradayService] empty data for ${safeSymbol} ${timeframe} (table=${tableName})`);
    }

    cache.set(cacheKey, { data: rows, fetchedAt: now });
    return rows;
  } catch (err) {
    console.error(`[intradayService] query failed ${safeSymbol} ${timeframe}:`, err.message);
    // Graceful empty fallback per CONTEXT.md LOCKED — NEVER throw.
    cache.set(cacheKey, { data: [], fetchedAt: now }); // cache empty 30s to avoid query storm on DB outage
    return [];
  }
}

/** Test helper — clears cache. */
export function clearIntradayCache() {
  cache.clear();
}

export default { getIntradayOHLCV, clearIntradayCache };
