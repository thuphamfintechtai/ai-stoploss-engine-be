/**
 * Strategy Prompt Builder (Phase 9 PHS-06)
 *
 * Builds portfolio-type-specific prompts for AI services.
 * Token budgets: DAY ~600, SWING ~1200, LONG ~2000 chars.
 * Graceful handling: missing valuation/sector/macro -> skip section.
 *
 * Threats mitigated:
 *   - T-09-07 (prompt injection): ctx fields come from internal services, not user input.
 *   - T-09-08 (DoS via token budget exceeded): truncateToLimit enforces char budget.
 */

import { getPreset, isValidPortfolioType } from '../portfolio/portfolioPresets.js';

// Token budget per type (chars, ~2.5 chars per token for Vietnamese)
export const TOKEN_BUDGETS = {
  DAY_TRADE: 600,
  SWING: 1200,
  LONG_TERM: 2000,
};

// ============================================
// DAY_TRADE PROMPT TEMPLATE (~600 chars)
// Focus: Momentum, intraday levels, T+2.5 constraint
// ============================================
function buildDayPrompt(ctx) {
  const { symbol, exchange, currentPrice, indicators = {}, header = '' } = ctx;
  const preset = getPreset('DAY_TRADE');

  const parts = [
    `Danh mục: ${preset.label}. ${preset.ai_strategy_hint}.`,
    header || null,
    '',
    `=== ${symbol} (${exchange}) ===`,
    `Giá: ${formatPrice(currentPrice)} VND`,
    '',
    '=== Indicators (5m) ===',
    indicators.rsi7 != null ? `RSI(7): ${indicators.rsi7.toFixed(1)}` : null,
    indicators.macd ? `MACD(5,13,5): ${formatMacd(indicators.macd)}` : null,
    indicators.vwap != null ? `VWAP: ${formatPrice(indicators.vwap)} VND` : null,
    indicators.volumeZScore != null ? `Volume Z-score: ${indicators.volumeZScore.toFixed(2)}` : null,
    '',
    '=== Yêu cầu ===',
    'Phân tích momentum ngắn hạn. SL hẹp (1-2% ATR). TP nhanh.',
    'Lưu ý: Quy tắc T+2.5 — không bán được trong ngày mua.',
    'Trả JSON theo signalSchema.',
  ];

  // Few-shot example (compact)
  const fewShot = [
    '',
    'Ví dụ: FPT giá 120k, RSI(7)=72 (overbought), Vol Z=2.1 →',
    '{"action":"SELL","confidence_score":65,"stop_loss_vnd":117000,"take_profit_vnd":125000,"reasoning":"RSI cao + vol spike gợi ý short-term top"}',
  ].join('\n');

  return truncateToLimit(
    [...parts.filter((p) => p !== null), fewShot].join('\n'),
    TOKEN_BUDGETS.DAY_TRADE
  );
}

// ============================================
// SWING PROMPT TEMPLATE (~1200 chars)
// Focus: Pattern, regime, R:R balance (baseline behavior)
// ============================================
function buildSwingPrompt(ctx) {
  const { symbol, exchange, currentPrice, indicators = {}, sector, header = '' } = ctx;
  const preset = getPreset('SWING');

  const parts = [
    `Danh mục: ${preset.label}. ${preset.ai_strategy_hint}.`,
    header || null,
    '',
    `=== ${symbol} (${exchange}) ===`,
    `Giá: ${formatPrice(currentPrice)} VND`,
    sector ? `Ngành: ${sector}` : null,
    '',
    '=== Technical (1D × 60 bars) ===',
    indicators.sma50 != null ? `SMA50: ${formatPrice(indicators.sma50)}` : null,
    indicators.sma200 != null ? `SMA200: ${formatPrice(indicators.sma200)}` : null,
    indicators.rsi14 != null ? `RSI(14): ${indicators.rsi14.toFixed(1)}` : null,
    indicators.macd ? `MACD(12,26,9): ${formatMacd(indicators.macd)}` : null,
    indicators.atr != null ? `ATR(14): ${formatPrice(indicators.atr)}` : null,
    indicators.bb
      ? `BB(20): Upper=${formatPrice(indicators.bb.upper)}, Lower=${formatPrice(indicators.bb.lower)}`
      : null,
    '',
    '=== Yêu cầu ===',
    'Phân tích xu hướng trung hạn (1-4 tuần). SL trung bình (~1.75x ATR). TP cân bằng R:R.',
    'Trả JSON theo signalSchema.',
  ];

  // Few-shot example
  const fewShot = [
    '',
    'Ví dụ: HPG giá 25k, vượt SMA50 với volume tăng, RSI=55 →',
    '{"action":"BUY","confidence_score":70,"stop_loss_vnd":23500,"take_profit_vnd":27500,"reasoning":"Breakout MA50 với volume confirm, R:R=1.5:1"}',
  ].join('\n');

  return truncateToLimit(
    [...parts.filter((p) => p !== null), fewShot].join('\n'),
    TOKEN_BUDGETS.SWING
  );
}

// ============================================
// LONG_TERM PROMPT TEMPLATE (~2000 chars)
// Focus: Value, fundamentals, sector, macro
// Macro: simplified VN-Index vs 60d MA (RESEARCH §3.4)
// ============================================
function buildLongPrompt(ctx) {
  const {
    symbol,
    exchange,
    currentPrice,
    indicators = {},
    valuation,
    sectorMetrics,
    macro,
    sector,
    header = '',
  } = ctx;
  const preset = getPreset('LONG_TERM');

  const parts = [
    `Danh mục: ${preset.label}. ${preset.ai_strategy_hint}.`,
    'Ưu tiên blue-chip với fundamentals tốt + xu hướng dài hạn. Tolerate drawdown 15%.',
    header || null,
    '',
    `=== ${symbol} (${exchange}) ===`,
    `Giá: ${formatPrice(currentPrice)} VND`,
    sector ? `Ngành: ${sector}` : null,
  ];

  // Fundamentals section (skip entirely if null — CONTEXT.md decision)
  if (valuation) {
    parts.push('');
    parts.push(`=== Fundamentals (cập nhật ${valuation.last_updated || 'N/A'}) ===`);
    if (valuation.is_stale) {
      parts.push('⚠ Dữ liệu cơ bản có thể đã cũ (>30 ngày)');
    }
    if (valuation.pe_ratio != null) {
      parts.push(`P/E TTM: ${valuation.pe_ratio.toFixed(1)}`);
    }
    if (valuation.eps_ttm != null) {
      parts.push(`EPS TTM: ${formatPrice(valuation.eps_ttm)} VND`);
    }
    if (valuation.revenue_growth_yoy != null) {
      parts.push(`Revenue growth YoY: ${valuation.revenue_growth_yoy.toFixed(1)}%`);
    }
    if (valuation.dividend_yield != null) {
      parts.push(`Dividend yield: ${valuation.dividend_yield.toFixed(2)}%`);
    }
    if (valuation.market_cap != null) {
      parts.push(`Market cap: ${formatMarketCap(valuation.market_cap)}`);
    }
  }

  // Technical section
  parts.push('');
  parts.push('=== Technical (1D × 250 bars) ===');
  if (indicators.sma200 != null) parts.push(`SMA200: ${formatPrice(indicators.sma200)}`);
  if (indicators.adx != null) parts.push(`ADX(14): ${indicators.adx.toFixed(1)}`);
  if (indicators.weeklyMacd) parts.push(`Weekly MACD: ${formatMacd(indicators.weeklyMacd)}`);
  if (indicators.rsi14 != null) parts.push(`RSI(14): ${indicators.rsi14.toFixed(1)}`);

  // Sector trend section (skip if null — LONG_TERM only)
  if (sectorMetrics) {
    parts.push('');
    parts.push('=== Sector trend ===');
    if (sectorMetrics.sector) parts.push(`Ngành: ${sectorMetrics.sector}`);
    if (sectorMetrics.avg_pct_change_1w != null) {
      parts.push(`Avg 1w: ${sectorMetrics.avg_pct_change_1w.toFixed(2)}%`);
    }
    if (sectorMetrics.breadth_pct_above_ma50 != null) {
      parts.push(`Breadth (>MA50): ${sectorMetrics.breadth_pct_above_ma50.toFixed(0)}%`);
    }
    if (sectorMetrics.top_symbols?.length > 0) {
      parts.push(
        `Top symbols: ${sectorMetrics.top_symbols
          .slice(0, 3)
          .map((s) => s.symbol)
          .join(', ')}`
      );
    }
  }

  // Macro section (simplified: VN-Index vs 60d MA per RESEARCH §3.4)
  if (macro) {
    parts.push('');
    parts.push('=== Macro ===');
    if (macro.vnindexVs60dMA != null) {
      const trend = macro.vnindexVs60dMA >= 0 ? 'trên' : 'dưới';
      parts.push(`VN-Index ${trend} MA60 ${Math.abs(macro.vnindexVs60dMA).toFixed(1)}%`);
    }
    if (macro.vnindexRsiWeekly != null) {
      parts.push(`VN-Index RSI weekly: ${macro.vnindexRsiWeekly.toFixed(0)}`);
    }
  }

  parts.push('');
  parts.push('=== Yêu cầu ===');
  parts.push('Đánh giá entry/SL/TP cho horizon 6-12 tháng. SL rộng (~2.75x ATR).');
  parts.push('Tránh false signal từ biến động ngắn hạn. Ưu tiên fundamentals + trend dài hạn.');
  parts.push('Trả JSON theo signalSchema.');

  // Few-shot example
  const fewShot = [
    '',
    'Ví dụ: VNM giá 85k, P/E=15 (ngành avg 18), trên SMA200, ngành Food&Bev +2% tuần →',
    '{"action":"BUY","confidence_score":75,"stop_loss_vnd":78000,"take_profit_vnd":95000,"reasoning":"Định giá hấp dẫn vs ngành, uptrend dài hạn, dividend 4%"}',
  ].join('\n');

  return truncateToLimit(
    [...parts.filter((p) => p !== null), fewShot].join('\n'),
    TOKEN_BUDGETS.LONG_TERM
  );
}

// ============================================
// HELPER FUNCTIONS
// ============================================

function formatPrice(value) {
  if (value == null || isNaN(value)) return 'N/A';
  return Math.round(value).toLocaleString('vi-VN');
}

function formatMacd(macd) {
  if (!macd) return 'N/A';
  const { histogram, signal, MACD } = macd;
  if (histogram != null) return `hist=${histogram.toFixed(0)}`;
  if (MACD != null && signal != null) return `MACD=${MACD.toFixed(0)}, sig=${signal.toFixed(0)}`;
  return 'N/A';
}

function formatMarketCap(value) {
  if (value == null || isNaN(value)) return 'N/A';
  const trillion = 1_000_000_000_000;
  const billion = 1_000_000_000;
  if (value >= trillion) return `${(value / trillion).toFixed(1)} nghìn tỷ`;
  if (value >= billion) return `${(value / billion).toFixed(0)} tỷ`;
  return formatPrice(value);
}

/**
 * Truncate text to char limit, cutting at last newline boundary where possible.
 * Appends '... (truncated)' marker when text is cut.
 */
function truncateToLimit(text, charLimit) {
  if (text.length <= charLimit) return text;
  const truncated = text.slice(0, charLimit);
  const lastNewline = truncated.lastIndexOf('\n');
  if (lastNewline > charLimit * 0.8) {
    return truncated.slice(0, lastNewline) + '\n... (truncated)';
  }
  return truncated + '... (truncated)';
}

// ============================================
// MAIN EXPORTS
// ============================================

/**
 * Build strategy-specific prompt for AI services.
 *
 * @param {string} portfolioType - 'DAY_TRADE' | 'SWING' | 'LONG_TERM'
 * @param {Object} ctx - Context object with symbol data + optional enrichments
 * @param {string} ctx.symbol - Stock symbol
 * @param {string} ctx.exchange - Exchange code
 * @param {number} ctx.currentPrice - Current price VND
 * @param {Object} [ctx.indicators] - Computed indicator values
 * @param {Object} [ctx.valuation] - From valuationService (LONG_TERM only)
 * @param {Object} [ctx.sectorMetrics] - From sectorMetricsService (LONG_TERM only)
 * @param {Object} [ctx.macro] - Simplified macro { vnindexVs60dMA, vnindexRsiWeekly }
 * @param {string} [ctx.sector] - Sector label string
 * @param {string} [ctx.header] - Optional additional header text
 * @returns {string} Formatted prompt string
 */
export function buildStrategyPrompt(portfolioType, ctx) {
  const safeType = isValidPortfolioType(portfolioType) ? portfolioType : 'SWING';

  switch (safeType) {
    case 'DAY_TRADE':
      return buildDayPrompt(ctx);
    case 'LONG_TERM':
      return buildLongPrompt(ctx);
    case 'SWING':
    default:
      return buildSwingPrompt(ctx);
  }
}

/**
 * Build portfolio header string.
 * Re-exported for backward compatibility with Phase 8 callers (promptContextEnricher, aiService).
 *
 * Output: "Danh mục [label]. Chiến lược: ai_strategy_hint."
 * Returns empty string for invalid/missing portfolioType (graceful).
 *
 * @param {string} [portfolioType]
 * @returns {string}
 */
export function buildPortfolioHeader(portfolioType) {
  if (!portfolioType || !isValidPortfolioType(portfolioType)) return '';
  const preset = getPreset(portfolioType);
  return `Danh mục [${preset.label}]. Chiến lược: ${preset.ai_strategy_hint}.`;
}

export default { buildStrategyPrompt, buildPortfolioHeader, TOKEN_BUDGETS };
