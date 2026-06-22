/**
 * valuationService.js — Phase 9 PHS-02
 *
 * BE read adapter cho financial.valuation JSONB table (data engine ghi qua run_valuation.py batch job).
 * Parse field-by-field với try/catch để VPBank schema change KHÔNG làm crash AI pipeline.
 * Cache 24 giờ per symbol — aligned với data engine batch cadence (RESEARCH §3.2).
 *
 * Returns flat shape:
 *   { pe_ratio, eps_ttm, revenue_growth_yoy, dividend_yield, market_cap, last_updated, is_stale }
 *   hoặc null nếu symbol không có valuation row.
 *
 * Threats mitigated:
 *   T-09-05 (Information Disclosure via malformed JSONB → crash): per-field try/catch + null fallback.
 *   T-09-06 (Stale fundamentals injected into prompt): is_stale flag, prompt builder hiển thị warning.
 *   T-09-07 (DoS — query storm on cache miss): 24h cache, DB error also caches null 24h.
 *   T-09-08 (SQL Injection): parameterized query $1, symbol uppercased + trim, no string interpolation.
 */
import { query } from '../../config/database.js';

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;           // 24 hours — 86_400_000 ms
const STALE_THRESHOLD_MS = 30 * 24 * 60 * 60 * 1000; // STALE_THRESHOLD: 30 days
const CLEANUP_EVERY_MS = 6 * 60 * 60 * 1000;         // 6 hours

/** @type {Map<string, { data: object|null, fetchedAt: number }>} */
const cache = new Map();

function cleanupCache() {
  const now = Date.now();
  for (const [k, v] of cache.entries()) {
    if (now - v.fetchedAt > CACHE_TTL_MS) cache.delete(k);
  }
}

const CLEANUP_HANDLE = setInterval(cleanupCache, CLEANUP_EVERY_MS);
CLEANUP_HANDLE.unref?.();

/**
 * Safely convert value to finite number, returning null for NaN / undefined / non-finite.
 * @param {*} v
 * @returns {number|null}
 */
function safeNumber(v) {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * Pick first non-null/undefined value from obj by trying multiple key variants.
 * @param {object|null} obj
 * @param {...string} keys
 * @returns {*}
 */
function pickField(obj, ...keys) {
  if (!obj || typeof obj !== 'object') return null;
  for (const k of keys) {
    const v = obj[k];
    if (v !== null && v !== undefined) return v;
  }
  return null;
}

/**
 * Parse JSONB row into flat ValuationFlat shape.
 * Each field is wrapped in try/catch — VPBank schema change on 1 field does NOT crash others.
 *
 * @typedef {Object} ValuationFlat
 * @property {number|null} pe_ratio              - Price/Earnings TTM from advanced_info
 * @property {number|null} eps_ttm               - Earnings per share TTM from profit_data
 * @property {number|null} revenue_growth_yoy    - Revenue YoY % from profit_data
 * @property {number|null} dividend_yield        - Dividend yield % from dividend_data
 * @property {number|null} market_cap            - Market cap VND from advanced_info
 * @property {string|null} last_updated          - ISO timestamp from row.updated_at
 * @property {boolean} is_stale                  - true if last_updated > 30 days ago
 *
 * @param {object} row - DB row with advanced_info, profit_data, dividend_data, updated_at
 * @returns {ValuationFlat}
 */
function parseValuation(row) {
  const adv  = row.advanced_info  || {};
  const prof = row.profit_data    || {};
  const div  = row.dividend_data  || {};

  let pe_ratio = null;
  try {
    pe_ratio = safeNumber(pickField(adv, 'pe', 'pe_ratio', 'peRatio'));
  } catch { /* swallow — field-level isolation */ }

  let eps_ttm = null;
  try {
    eps_ttm = safeNumber(pickField(prof, 'eps', 'eps_ttm', 'epsTtm'));
  } catch { /* swallow */ }

  let revenue_growth_yoy = null;
  try {
    revenue_growth_yoy = safeNumber(pickField(prof, 'revenue_growth_yoy', 'revenueGrowthYoy', 'revenueGrowth'));
  } catch { /* swallow */ }

  let dividend_yield = null;
  try {
    dividend_yield = safeNumber(pickField(div, 'last_yield_pct', 'lastYieldPct', 'dividend_yield', 'dividendYield'));
  } catch { /* swallow */ }

  let market_cap = null;
  try {
    market_cap = safeNumber(pickField(adv, 'market_cap', 'marketCap'));
  } catch { /* swallow */ }

  const updatedAt = row.updated_at ? new Date(row.updated_at) : null;
  const last_updated = updatedAt && !isNaN(updatedAt.getTime())
    ? updatedAt.toISOString()
    : null;
  const is_stale = updatedAt && !isNaN(updatedAt.getTime())
    ? (Date.now() - updatedAt.getTime()) > STALE_THRESHOLD_MS
    : true; // missing updated_at → treat as stale

  return { pe_ratio, eps_ttm, revenue_growth_yoy, dividend_yield, market_cap, last_updated, is_stale };
}

/**
 * Get flat valuation shape for a given symbol from financial.valuation JSONB table.
 *
 * - Validate + normalize symbol (uppercase, non-empty)
 * - Cache lookup 24h TTL — HIT returns cached
 * - MISS → query DB (parameterized, no SQL injection)
 * - Row missing → cache null 24h + return null
 * - Row present → parseValuation() field-by-field
 * - DB error → log + cache null 24h (no query storm) + return null (ZERO throws)
 *
 * @param {string} symbol
 * @returns {Promise<ValuationFlat | null>}
 */
export async function getValuation(symbol) {
  if (!symbol || typeof symbol !== 'string') return null;
  const key = symbol.trim().toUpperCase();
  if (!key) return null;

  const now = Date.now();
  const cached = cache.get(key);
  if (cached && now - cached.fetchedAt < CACHE_TTL_MS) {
    return cached.data;
  }

  try {
    const result = await query(
      `SELECT advanced_info, profit_data, dividend_data, updated_at
       FROM financial.valuation
       WHERE symbol = $1
       LIMIT 1`,
      [key]
    );
    const row = result.rows?.[0];
    if (!row) {
      cache.set(key, { data: null, fetchedAt: now });
      return null;
    }
    const parsed = parseValuation(row);
    cache.set(key, { data: parsed, fetchedAt: now });
    return parsed;
  } catch (err) {
    console.error(`[valuationService] query failed for ${key}:`, err.message);
    cache.set(key, { data: null, fetchedAt: now });
    return null;
  }
}

/**
 * Clear the in-memory valuation cache.
 * Exported for test isolation — do not call in production code.
 */
export function clearValuationCache() {
  cache.clear();
}

export default { getValuation, clearValuationCache };
