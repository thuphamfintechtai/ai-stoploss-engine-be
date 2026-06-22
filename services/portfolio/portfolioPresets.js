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
    description: 'Giữ 6-12 tháng+. Ưu tiên blue-chip (VNM, FPT, MWG). SL rộng để chịu biến động, ít giao dịch.',
    max_risk_percent: 2.0,
    expected_return_percent: 12.0,
    sl_atr_multiplier: 2.75,
    holding_horizon_days: 90,
    ai_strategy_hint: 'long-term value investing, wide SL, focus on fundamentals',
  },
  SWING: {
    label: 'Swing trade',
    description: 'Giữ 1-4 tuần, ăn xu hướng (vd: HPG vượt MA20 → bán khi +10%). SL trung bình.',
    max_risk_percent: 2.5,
    expected_return_percent: 25.0,
    sl_atr_multiplier: 1.75,
    holding_horizon_days: 14,
    ai_strategy_hint: 'swing trading, balanced SL, weekly horizon',
  },
  DAY_TRADE: {
    label: 'Lướt sóng / Day trade',
    description: 'Giữ trong vài phiên T+. SL hẹp, TP nhanh. Lưu ý: T+2.5 — không bán được trong ngày.',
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

// ─────────────────────────────────────────────────────────────────────────────
// Phase 9 PHS-04 — Data Scope Selector
//
// Single source of truth cho timeframe + history depth + indicator set + extra data sources
// theo từng portfolio type. Wave 2-3-4 plans đều đọc qua getDataScope, KHÔNG hardcode.
// ─────────────────────────────────────────────────────────────────────────────

const _DATA_SCOPE = {
  LONG_TERM: {
    timeframe: '1D',
    history_bars: 250,
    indicator_set: 'LONG',
    extra_sources: ['valuation', 'sector_metrics', 'macro_quarterly'],
    prompt_token_budget: 2000,
  },
  SWING: {
    timeframe: '1D',
    history_bars: 60,
    indicator_set: 'SWING',
    extra_sources: ['sector_label', 'news_7d'],
    prompt_token_budget: 1200,
  },
  DAY_TRADE: {
    timeframe: '5m',
    history_bars: 200,
    indicator_set: 'DAY',
    extra_sources: ['news_24h'],
    prompt_token_budget: 600,
  },
};

// Deep-freeze: outer + per-type entries + extra_sources arrays
Object.values(_DATA_SCOPE).forEach((entry) => {
  Object.freeze(entry.extra_sources);
  Object.freeze(entry);
});
export const DATA_SCOPE = Object.freeze(_DATA_SCOPE);

/**
 * Lookup data scope by portfolio type.
 * Invalid / undefined / null → fallback to SWING (backward compat).
 *
 * @param {string} portfolioType
 * @returns {Readonly<{ timeframe: string, history_bars: number, indicator_set: string, extra_sources: ReadonlyArray<string>, prompt_token_budget: number }>}
 */
export function getDataScope(portfolioType) {
  if (!isValidPortfolioType(portfolioType)) return DATA_SCOPE.SWING;
  return DATA_SCOPE[portfolioType];
}

export default { PORTFOLIO_PRESETS, PRESET_KEYS, isValidPortfolioType, getPreset, DATA_SCOPE, getDataScope };
