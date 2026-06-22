/**
 * Indicator Cache — Streaming indicator cache per symbol, per indicator set.
 *
 * Moi (symbol, indicatorSet) co mot set indicators rieng.
 * Cache TTL: 30 phut. Stale entries bi xoa khi getter duoc goi.
 *
 * Phase 9 PHS-05: Refactored to accept indicatorSet arg.
 * Default: 'SWING' (backward compat — existing callers unaffected).
 */

import { ATR, BollingerBands, SMA, EMA, RSI, MACD, ADX, VWAP } from 'trading-signals';
import { getIndicatorConfig } from './indicatorPresets.js';

const CACHE_TTL_MS = 30 * 60 * 1000; // 30 phut cho indicators
const REGIME_CACHE_TTL_MS = 60 * 60 * 1000; // 60 phut cho regime (khong goi Gemini lien tuc)

/** @type {Map<string, object>} Cache key: "{symbol}:{indicatorSet}" */
const cache = new Map();

/**
 * Tao mot bo indicators moi tu config cua indicatorSet.
 * @param {object} config - Indicator config from INDICATOR_SETS
 * @param {number} period - Fallback period (kept for backward compat, used if config.atr is set)
 * @returns {object} New indicator set entry
 */
function createIndicatorsForSet(config, period) {
  const indicators = {
    lastUpdate: Date.now(),
    regime: null,
    regimeTimestamp: null,
    computeVwap: config.vwap || false,
    computeVolumeZScore: config.volumeZScore || false,
    computeWeeklyMacd: config.weeklyMacd || false,
  };

  // SMA indicators
  if (config.sma && config.sma.length > 0) {
    config.sma.forEach(p => {
      indicators[`sma${p}`] = new SMA(p);
    });
  }

  // EMA indicators (for DAY set)
  if (config.ema && config.ema.length > 0) {
    config.ema.forEach(p => {
      indicators[`ema${p}`] = new EMA(p);
    });
  }

  // RSI
  if (config.rsi) {
    indicators.rsi = new RSI(config.rsi);
  }

  // MACD — trading-signals v7 API: new MACD(shortEMA, longEMA, signalEMA)
  if (config.macd) {
    const [fast, slow, signal] = config.macd;
    indicators.macd = new MACD(new EMA(fast), new EMA(slow), new EMA(signal));
  }

  // ATR (uses config value or fallback period for backward compat)
  if (config.atr) {
    indicators.atr = new ATR(config.atr);
  }

  // Bollinger Bands
  if (config.bb) {
    indicators.bb = new BollingerBands(config.bb, 2);
  }

  // ADX (for LONG set)
  if (config.adx) {
    indicators.adx = new ADX(config.adx);
  }

  // VWAP (for DAY set — intraday only)
  if (config.vwap) {
    indicators.vwap = new VWAP();
  }

  return indicators;
}

/**
 * Lay hoac tao indicators cho mot symbol + indicatorSet.
 * @param {string} symbol - Ma co phieu, e.g. 'VCB'
 * @param {string} [indicatorSet='SWING'] - 'DAY' | 'SWING' | 'LONG' (default SWING for backward compat)
 * @param {number} [period=14] - Fallback period (deprecated — use indicatorSet config)
 * @returns {object} Indicator entry for this symbol+set
 */
export function getOrCreateIndicators(symbol, indicatorSet = 'SWING', period = 14) {
  const cacheKey = `${symbol}:${indicatorSet}`;
  const now = Date.now();
  const config = getIndicatorConfig(indicatorSet);

  // Check stale/existing
  const existing = cache.get(cacheKey);
  if (existing) {
    if (now - existing.lastUpdate > CACHE_TTL_MS) {
      // Indicators het han — xoa entry nhung giu lai regime neu con trong TTL 60 phut
      const regimeStillValid =
        existing.regime != null &&
        existing.regimeTimestamp != null &&
        now - existing.regimeTimestamp < REGIME_CACHE_TTL_MS;

      if (regimeStillValid) {
        // Reset indicators nhung giu regime cu
        const newEntry = createIndicatorsForSet(config, period);
        newEntry.regime = existing.regime;
        newEntry.regimeTimestamp = existing.regimeTimestamp;
        cache.set(cacheKey, newEntry);
        return newEntry;
      }

      cache.delete(cacheKey);
    } else {
      return existing;
    }
  }

  const entry = createIndicatorsForSet(config, period);
  cache.set(cacheKey, entry);
  return entry;
}

/**
 * Feed mot candle moi vao tat ca indicators cua symbol+set.
 * @param {string} symbol
 * @param {{ high: number, low: number, close: number, volume?: number }} candle
 * @param {string} [indicatorSet='SWING'] - 'DAY' | 'SWING' | 'LONG'
 */
export function feedCandle(symbol, candle, indicatorSet = 'SWING') {
  const indicators = getOrCreateIndicators(symbol, indicatorSet);
  const { high, low, close, volume } = candle;

  // Feed existing indicators based on what was created for this set
  if (indicators.atr) indicators.atr.update({ high, low, close });
  if (indicators.bb) indicators.bb.update(close);
  if (indicators.sma50) indicators.sma50.update(close);
  if (indicators.sma200) indicators.sma200.update(close);
  if (indicators.ema9) indicators.ema9.update(close);
  if (indicators.ema21) indicators.ema21.update(close);
  if (indicators.rsi) indicators.rsi.update(close);
  if (indicators.macd) indicators.macd.update(close);
  if (indicators.adx) indicators.adx.update({ high, low, close });
  if (indicators.vwap && volume != null) {
    indicators.vwap.update({ open: close, high, low, close, volume });
  }

  indicators.lastUpdate = Date.now();
}

/**
 * Xoa toan bo cache (dung cho testing).
 */
export function clearCache() {
  cache.clear();
}
