/**
 * sectorMetricsService.js — Phase 9 PHS-03
 *
 * Single CTE aggregate query cho LONG_TERM prompt sector context.
 * Output: { sector, avg_pct_change_1w, avg_pct_change_1m, breadth_pct_above_ma50, top_symbols }
 * Cache 1 giờ per sector.
 *
 * Threats mitigated:
 *   T-09-09 (N+1 query — slow LONG_TERM AI): single CTE round-trip cho tất cả symbols trong sector.
 *   T-09-10 (Unknown sector / OTHER bucket bypass): early null return trước query.
 *   T-09-11 (SQL injection): sector whitelist via SECTOR_SYMBOL_MAP, symbols pass via $1::text[].
 */
import { query } from '../../config/database.js';
import * as sectorMod from '../ai/sectorClassification.js';

const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour
const CLEANUP_EVERY_MS = 4 * 60 * 60 * 1000;

/** @type {Map<string, { data: object|null, fetchedAt: number }>} */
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
 * Build reverse map sector -> [symbols] from sectorClassification exports.
 * Supports multiple possible export shapes (defensive — checks SYMBOLS_BY_SECTOR first,
 * then falls back to building reverse map from VN_SECTOR_MAP).
 * @returns {Record<string, string[]>}
 */
function buildSectorSymbolMap() {
  // Shape 1: explicit reverse map exported (test mocks may provide this)
  // Use optional chaining to avoid strict-mock property access errors in vitest
  const knownKeys = ['SYMBOLS_BY_SECTOR', 'SECTOR_SYMBOLS', 'SECTORS_MAP', 'SECTOR_MAP'];
  for (const key of knownKeys) {
    const val = sectorMod[key];
    if (val && typeof val === 'object' && !Array.isArray(val) && Object.keys(val).length > 0) {
      return val;
    }
  }

  // Shape 2: Build reverse map from VN_SECTOR_MAP (symbol -> sector)
  if (sectorMod.VN_SECTOR_MAP && typeof sectorMod.VN_SECTOR_MAP === 'object') {
    const map = {};
    for (const [sym, sector] of Object.entries(sectorMod.VN_SECTOR_MAP)) {
      if (!sector || sector === 'OTHER') continue;
      (map[sector] = map[sector] || []).push(sym);
    }
    return map;
  }

  // Shape 3: Fallback via getSector + ALL_SYMBOLS
  if (sectorMod.ALL_SYMBOLS && typeof sectorMod.getSector === 'function') {
    const map = {};
    for (const sym of sectorMod.ALL_SYMBOLS) {
      const s = sectorMod.getSector(sym);
      if (!s || s === 'OTHER') continue;
      (map[s] = map[s] || []).push(sym);
    }
    return map;
  }

  console.warn('[sectorMetricsService] Could not derive sector-symbol map. getSectorMetrics will return null for all sectors.');
  return {};
}

let SECTOR_SYMBOL_MAP = null;

function getSectorSymbols(sector) {
  if (!SECTOR_SYMBOL_MAP) SECTOR_SYMBOL_MAP = buildSectorSymbolMap();
  return SECTOR_SYMBOL_MAP[sector] || [];
}

/**
 * Aggregate sector metrics from financial.ohlcv_1d via single CTE.
 *
 * @param {string} sector  e.g. 'BANKING', 'REAL_ESTATE'
 * @returns {Promise<null | {
 *   sector: string,
 *   avg_pct_change_1w: number|null,
 *   avg_pct_change_1m: number|null,
 *   breadth_pct_above_ma50: number|null,
 *   top_symbols: Array<{ symbol: string, pct_change_1w: number|null, pct_change_1m: number|null }>
 * }>}
 */
export async function getSectorMetrics(sector) {
  // Early return for OTHER bucket or invalid sector — no DB query, per T-09-10
  if (!sector || typeof sector !== 'string' || sector.trim().toUpperCase() === 'OTHER') return null;

  const key = sector.trim().toUpperCase();
  const now = Date.now();

  const cached = cache.get(key);
  if (cached && now - cached.fetchedAt < CACHE_TTL_MS) {
    return cached.data;
  }

  const symbols = getSectorSymbols(key);
  if (!symbols || symbols.length === 0) {
    // Unknown sector — no symbols mapped → return null, cache result
    cache.set(key, { data: null, fetchedAt: now });
    return null;
  }

  try {
    // Single CTE: ranked by recency, pivoted to extract latest/1w/1m/ma50 in one round-trip
    const result = await query(
      `WITH ranked AS (
         SELECT symbol, close, timestamp,
                ROW_NUMBER() OVER (PARTITION BY symbol ORDER BY timestamp DESC) AS rn
         FROM financial.ohlcv_1d
         WHERE symbol = ANY($1::text[])
           AND timestamp >= NOW() - INTERVAL '90 days'
       ),
       pivoted AS (
         SELECT symbol,
                MAX(CASE WHEN rn = 1  THEN close END) AS latest_close,
                MAX(CASE WHEN rn = 6  THEN close END) AS close_1w_ago,
                MAX(CASE WHEN rn = 21 THEN close END) AS close_1m_ago,
                AVG(CASE WHEN rn <= 50 THEN close END) AS ma50
         FROM ranked
         GROUP BY symbol
       )
       SELECT symbol, latest_close, close_1w_ago, close_1m_ago, ma50,
              CASE WHEN close_1w_ago > 0
                   THEN ((latest_close - close_1w_ago) / close_1w_ago * 100)
                   ELSE NULL END AS pct_change_1w,
              CASE WHEN close_1m_ago > 0
                   THEN ((latest_close - close_1m_ago) / close_1m_ago * 100)
                   ELSE NULL END AS pct_change_1m,
              CASE WHEN ma50 > 0 AND latest_close > ma50 THEN 1 ELSE 0 END AS above_ma50
       FROM pivoted
       WHERE latest_close IS NOT NULL`,
      [symbols]
    );

    const rows = result.rows || [];
    if (rows.length === 0) {
      cache.set(key, { data: null, fetchedAt: now });
      return null;
    }

    const safeNum = (v) => {
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    };

    const enriched = rows.map(r => ({
      symbol: r.symbol,
      pct_change_1w: safeNum(r.pct_change_1w),
      pct_change_1m: safeNum(r.pct_change_1m),
      above_ma50: Number(r.above_ma50) === 1,
    }));

    const has1w = enriched.filter(e => e.pct_change_1w !== null);
    const has1m = enriched.filter(e => e.pct_change_1m !== null);

    const avg = (arr, k) =>
      arr.length > 0
        ? Number((arr.reduce((s, x) => s + x[k], 0) / arr.length).toFixed(2))
        : null;

    const breadth_pct_above_ma50 =
      enriched.length > 0
        ? Number(((enriched.filter(e => e.above_ma50).length / enriched.length) * 100).toFixed(1))
        : null;

    const top_symbols = enriched
      .filter(e => e.pct_change_1w !== null)
      .sort((a, b) => b.pct_change_1w - a.pct_change_1w)
      .slice(0, 5)
      .map(e => ({ symbol: e.symbol, pct_change_1w: e.pct_change_1w, pct_change_1m: e.pct_change_1m }));

    const data = {
      sector: key,
      avg_pct_change_1w: avg(has1w, 'pct_change_1w'),
      avg_pct_change_1m: avg(has1m, 'pct_change_1m'),
      breadth_pct_above_ma50,
      top_symbols,
    };

    cache.set(key, { data, fetchedAt: now });
    return data;
  } catch (err) {
    console.error(`[sectorMetricsService] query failed sector=${key}:`, err.message);
    // Cache null for 1h to prevent retry storm on DB outage — per T-09-10
    cache.set(key, { data: null, fetchedAt: now });
    return null;
  }
}

/** Test helper — clears sector metrics cache. */
export function clearSectorMetricsCache() {
  cache.clear();
  SECTOR_SYMBOL_MAP = null; // reset derived map too so mocks take effect
}

export default { getSectorMetrics, clearSectorMetricsCache };
