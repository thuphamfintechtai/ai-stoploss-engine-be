/**
 * Indicator Presets per Portfolio Type (Phase 9 PHS-05)
 *
 * Defines which indicators to compute for each portfolio strategy.
 * Used by indicatorCache to avoid computing unused indicators.
 *
 * Key mapping:
 * - sma: Array of SMA periods (e.g., [50, 200])
 * - ema: Array of EMA periods (e.g., [9, 21])
 * - rsi: RSI period (number) or null to skip
 * - macd: [fast, slow, signal] tuple or null to skip
 * - atr: ATR period or null to skip
 * - bb: Bollinger Bands period or null to skip
 * - adx: ADX period or null to skip
 * - vwap: boolean — compute VWAP (intraday only)
 * - volumeZScore: boolean — compute volume Z-score
 * - weeklyMacd: boolean — compute weekly MACD (long-term only)
 */

const _INDICATOR_SETS = {
  DAY: {
    sma: [],
    ema: [9, 21],
    rsi: 7,
    macd: [5, 13, 5],
    atr: null,
    bb: null,
    adx: null,
    vwap: true,
    volumeZScore: true,
    weeklyMacd: false,
  },
  SWING: {
    sma: [50, 200],
    ema: [],
    rsi: 14,
    macd: [12, 26, 9],
    atr: 14,
    bb: 20,
    adx: null,
    vwap: false,
    volumeZScore: false,
    weeklyMacd: false,
  },
  LONG: {
    sma: [200],
    ema: [],
    rsi: 14,
    macd: [12, 26, 9],
    atr: null,
    bb: null,
    adx: 14,
    vwap: false,
    volumeZScore: false,
    weeklyMacd: true,
  },
};

// Deep freeze to prevent mutation
Object.values(_INDICATOR_SETS).forEach(Object.freeze);
export const INDICATOR_SETS = Object.freeze(_INDICATOR_SETS);
export const INDICATOR_SET_KEYS = Object.freeze(Object.keys(INDICATOR_SETS));

/**
 * Validate indicator set key.
 * @param {string} setKey
 * @returns {boolean}
 */
export function isValidIndicatorSet(setKey) {
  return typeof setKey === 'string' && Object.prototype.hasOwnProperty.call(INDICATOR_SETS, setKey);
}

/**
 * Get indicator configuration for a set.
 * @param {string} setKey - 'DAY' | 'SWING' | 'LONG'
 * @returns {Object} Indicator config object
 */
export function getIndicatorConfig(setKey) {
  if (!isValidIndicatorSet(setKey)) {
    console.warn(`[indicatorPresets] Invalid indicator set: ${setKey}. Defaulting to SWING.`);
    return INDICATOR_SETS.SWING;
  }
  return INDICATOR_SETS[setKey];
}

/**
 * Map portfolio type to indicator set key.
 * @param {string} portfolioType - 'DAY_TRADE' | 'SWING' | 'LONG_TERM'
 * @returns {string} Indicator set key: 'DAY' | 'SWING' | 'LONG'
 */
export function portfolioTypeToIndicatorSet(portfolioType) {
  switch (portfolioType) {
    case 'DAY_TRADE':
      return 'DAY';
    case 'LONG_TERM':
      return 'LONG';
    case 'SWING':
    default:
      return 'SWING';
  }
}

export default { INDICATOR_SETS, INDICATOR_SET_KEYS, isValidIndicatorSet, getIndicatorConfig, portfolioTypeToIndicatorSet };
