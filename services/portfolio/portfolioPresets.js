/**
 * Portfolio Type Presets (Phase 8 — MP-02 LOCKED per CONTEXT.md <decisions> + <specifics>).
 *
 * Source of truth duy nhat cho:
 *   - DB constraint enum (financial.portfolios.portfolio_type)
 *   - AI behavior adaptation (services/ai/dynamicStopLoss, probabilityTP, aiService.suggestSLTP)
 *   - Fallback rule-based suggestor (services/ai/fallbackSuggestor)
 *   - FE preset card display (utils/portfolioPresets.ts mirror)
 *
 * KHONG hardcode rai rac — luon import tu day.
 */

const _PRESETS = {
  LONG_TERM: {
    label: 'Đầu tư dài hạn',
    description: 'Mua giữ blue-chip, SL rộng, ít giao dịch',
    max_risk_percent: 2.0,
    expected_return_percent: 12.0,
    sl_atr_multiplier: 2.75,
    holding_horizon_days: 90,
    ai_strategy_hint: 'long-term value investing, wide SL, focus on fundamentals',
  },
  SWING: {
    label: 'Swing trade',
    description: 'Giữ vài tuần, SL trung bình, balanced risk',
    max_risk_percent: 2.5,
    expected_return_percent: 25.0,
    sl_atr_multiplier: 1.75,
    holding_horizon_days: 14,
    ai_strategy_hint: 'swing trading, balanced SL, weekly horizon',
  },
  DAY_TRADE: {
    label: 'Lướt sóng / Day trade',
    description: 'Giữ trong ngày-vài ngày, SL hẹp, target nhanh',
    max_risk_percent: 4.0,
    expected_return_percent: 40.0,
    sl_atr_multiplier: 1.0,
    holding_horizon_days: 3,
    ai_strategy_hint: 'short-term momentum, tight SL, quick TP',
  },
};

// Deep-freeze để tránh mutation runtime
Object.values(_PRESETS).forEach(Object.freeze);
export const PORTFOLIO_PRESETS = Object.freeze(_PRESETS);
export const PRESET_KEYS = Object.freeze(Object.keys(PORTFOLIO_PRESETS));

export function isValidPortfolioType(type) {
  return typeof type === 'string' && Object.prototype.hasOwnProperty.call(PORTFOLIO_PRESETS, type);
}

export function getPreset(type) {
  if (!isValidPortfolioType(type)) {
    const err = new Error(`Invalid portfolio_type: ${type}. Must be one of ${PRESET_KEYS.join(', ')}`);
    err.statusCode = 400;
    throw err;
  }
  return PORTFOLIO_PRESETS[type];
}

export default { PORTFOLIO_PRESETS, PRESET_KEYS, isValidPortfolioType, getPreset };
