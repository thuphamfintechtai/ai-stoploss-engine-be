/**
 * AI Service – Tích hợp Google Gemini cho các tính năng AI trading.
 * Sử dụng @google/generative-ai (đã có trong dependencies).
 */
import { GoogleGenerativeAI } from '@google/generative-ai';
import { validateAiResponse } from './ai/aiResponseSchemas.js';
import { snapAndClampPrices, snapAndClampReview } from './ai/aiPostProcess.js';
import { generateFallbackSignal, generateFallbackSLTP } from './ai/fallbackSuggestor.js';
import { logAiCall } from './ai/auditLogger.js';
import { enrichSymbolContext, buildPortfolioHeader } from './ai/promptContextEnricher.js';
import { getPreset, isValidPortfolioType, getDataScope } from './portfolio/portfolioPresets.js';
import { buildStrategyPrompt } from './ai/strategyPromptBuilder.js';
import { portfolioTypeToIndicatorSet, getIndicatorConfig } from './ai/indicatorPresets.js';
import { getValuation } from './marketData/valuationService.js';
import { getSectorMetrics } from './marketData/sectorMetricsService.js';
import { getSector } from './ai/sectorClassification.js';

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const MODEL_NAME = process.env.GEMINI_MODEL || 'gemini-2.5-flash';

// Timeout cho Gemini calls — fallback rule-based khi vượt quá
const GEMINI_TIMEOUT_MS = parseInt(process.env.GEMINI_TIMEOUT_MS, 10) || 30000;

let genAI = null;
let aiModel = null;

function getModel() {
  if (!GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY chưa được cấu hình trong biến môi trường');
  }
  if (!genAI) {
    genAI = new GoogleGenerativeAI(GEMINI_API_KEY);
  }
  if (!aiModel) {
    aiModel = genAI.getGenerativeModel({ model: MODEL_NAME });
  }
  return aiModel;
}

export async function callGeminiJSON(prompt, auditContext = null) {
  const model = getModel();
  const started = Date.now();

  const timeoutPromise = new Promise((_, reject) =>
    setTimeout(() => reject(new Error(`Gemini timeout after ${GEMINI_TIMEOUT_MS}ms`)), GEMINI_TIMEOUT_MS)
  );

  let rawText = '';
  try {
    const result = await Promise.race([model.generateContent(prompt), timeoutPromise]);
    const text = result.response.text().trim();
    rawText = text;

    // Strip markdown code fences nếu có
    let clean = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();

    // Strip control characters (tab, vertical tab, form feed, etc.) mà JSON.parse không chấp nhận
    clean = clean.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');

    // Tìm phần JSON trong response (từ { hoặc [ đến } hoặc ])
    const jsonMatch = clean.match(/(\{[\s\S]*\}|\[[\s\S]*\])/);
    if (jsonMatch) clean = jsonMatch[1];

    let parsed;
    try {
      parsed = JSON.parse(clean);
    } catch (parseErr) {
      console.error('[AI] JSON parse failed. Raw text (first 500 chars):', text.slice(0, 500));
      console.error('[AI] Clean text (first 500 chars):', clean.slice(0, 500));
      const err = new Error('AI trả về response không phải JSON hợp lệ');
      err.rawText = text;
      throw err;
    }

    // AIT-09: audit success (fire-and-forget)
    if (auditContext && auditContext.userId) {
      logAiCall({
        userId: auditContext.userId,
        endpoint: auditContext.endpoint || 'callGeminiJSON',
        modelVersion: MODEL_NAME,
        prompt,
        response: rawText,
        latencyMs: Date.now() - started,
        status: 'success',
      }).catch(() => {});
    }

    return parsed;
  } catch (err) {
    // AIT-09: audit error / timeout / schema-related throws (fire-and-forget)
    if (auditContext && auditContext.userId) {
      logAiCall({
        userId: auditContext.userId,
        endpoint: auditContext.endpoint || 'callGeminiJSON',
        modelVersion: MODEL_NAME,
        prompt,
        response: rawText || err.message,
        latencyMs: Date.now() - started,
        status: 'error',
      }).catch(() => {});
    }
    throw err;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Validated Gemini wrapper — AIT-01 + AIT-02 (D-01 + D-02)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Pick allowed price fields từ payload object để đưa vào snapAndClampPrices.
 * @param {object} obj
 * @param {Array<string>} fields
 * @returns {object} subset chỉ chứa các field có trong obj
 */
function _pickFields(obj, fields) {
  if (!obj || typeof obj !== 'object' || !Array.isArray(fields)) return {};
  const out = {};
  for (const f of fields) {
    if (obj[f] !== undefined) out[f] = obj[f];
  }
  return out;
}

/**
 * Gọi Gemini → parse JSON → validate Joi schema → snap+clamp giá (nếu có priceFields).
 *
 * Khi schema reject: throw `AI_SCHEMA_REJECT: <message>` — caller catch để fallback rule-based.
 * Khi snap+clamp clamp field: merge `_clamped` / `_original` / `_clamp_meta` vào payload trả về
 * (FE dùng để render badge "⚡ giá đã điều chỉnh theo biên độ sàn" — AIT-02).
 *
 * @param {string} prompt
 * @param {string} schemaKey - Key trong AI_SCHEMAS ('signal'|'sltp'|'review'|'trend'|'evaluateRisk'|'regime')
 * @param {object} [options]
 * @param {string} [options.exchange='HOSE']
 * @param {number|null} [options.referencePrice=null]
 * @param {Array<string>} [options.priceFields=[]]  - Các field giá cần snap+clamp
 * @returns {Promise<object>} Parsed + validated + adjusted payload
 */
export async function callGeminiJSONValidated(prompt, schemaKey, options = {}) {
  const {
    exchange = 'HOSE',
    referencePrice = null,
    priceFields = [],
    auditContext = null, // AIT-09: { userId, endpoint } — truyen xuong callGeminiJSON
  } = options;

  const raw = await callGeminiJSON(prompt, auditContext);
  const { ok, value, errors } = validateAiResponse(schemaKey, raw);
  if (!ok) {
    const firstMsg = errors && errors[0] ? errors[0].message : 'unknown';
    console.warn(`[AI schema reject] ${schemaKey}: ${firstMsg}`);
    const err = new Error(`AI_SCHEMA_REJECT: ${firstMsg}`);
    err.schemaKey = schemaKey;
    err.validationErrors = errors;
    throw err;
  }

  if (!priceFields.length) return value;

  const pickedPrices = _pickFields(value, priceFields);
  const { adjusted, clamped, original, meta } = snapAndClampPrices(pickedPrices, {
    exchange,
    referencePrice,
  });

  return {
    ...value,
    ...adjusted,
    _clamped: clamped,
    _original: original,
    _clamp_meta: meta,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. GỢI Ý STOP LOSS & TAKE PROFIT (v2 — rule-based số, Gemini chỉ text)
// ─────────────────────────────────────────────────────────────────────────────

import { snapToTickSize } from './tickSizeEngine.js';

const DISCLAIMER_TEXT =
  'Đây là phân tích kỹ thuật tham khảo dựa trên ATR và vùng hỗ trợ/kháng cự. ' +
  'KHÔNG phải khuyến nghị đầu tư. Quyết định cuối cùng thuộc về nhà đầu tư.';

const MIN_CANDLES_FOR_AI = 14;

/**
 * Tính ATR (Average True Range) từ mảng OHLCV.
 */
function calcATR(candles, period = 14) {
  if (candles.length < period + 1) return null;
  const trueRanges = candles.slice(1).map((c, i) => {
    const prev = candles[i];
    return Math.max(
      c.high - c.low,
      Math.abs(c.high - prev.close),
      Math.abs(c.low  - prev.close)
    );
  });
  return trueRanges.slice(-period).reduce((a, b) => a + b, 0) / period;
}

/**
 * Tìm swing lows (hỗ trợ) trong N nến gần nhất.
 */
function findSwingLows(candles, lookback = 20) {
  const recent = candles.slice(-lookback);
  const lows   = recent.map(c => c.low).filter(Boolean);
  if (lows.length === 0) return [];
  lows.sort((a, b) => a - b);
  return [...new Set(lows.slice(0, 3).map(v => Math.round(v)))];
}

/**
 * Tìm swing highs (kháng cự).
 */
function findSwingHighs(candles, lookback = 20) {
  const recent = candles.slice(-lookback);
  const highs  = recent.map(c => c.high).filter(Boolean);
  if (highs.length === 0) return [];
  highs.sort((a, b) => b - a);
  return [...new Set(highs.slice(0, 3).map(v => Math.round(v)))];
}

/**
 * Tính technical score (rule-based, KHÔNG dùng LLM).
 * Score 0-100, phản ánh tính hợp lý kỹ thuật của gợi ý.
 */
function calcTechnicalScore({ atr14, entryPrice, proposedSL, avgVolume20, currentVolume, daysOfData }) {
  let score = 50;
  const reasons = [];

  // ATR ratio: SL trong khoảng 1-3 ATR là hợp lý
  if (atr14 > 0 && proposedSL > 0 && entryPrice > 0) {
    const slDistance = Math.abs(entryPrice - proposedSL);
    const atrRatio   = slDistance / atr14;
    if (atrRatio >= 1.0 && atrRatio <= 3.0) {
      score += 15;
      reasons.push(`ATR ratio ${atrRatio.toFixed(1)}x (tốt)`);
    } else if (atrRatio < 0.5) {
      score -= 20;
      reasons.push(`ATR ratio ${atrRatio.toFixed(1)}x (SL quá hẹp)`);
    } else if (atrRatio > 5) {
      score -= 15;
      reasons.push(`ATR ratio ${atrRatio.toFixed(1)}x (SL quá rộng)`);
    } else {
      reasons.push(`ATR ratio ${atrRatio.toFixed(1)}x`);
    }
  }

  // Volume: tránh gợi ý trên CP illiquid
  if (avgVolume20 > 0 && currentVolume > 0) {
    const volRatio = currentVolume / avgVolume20;
    if (volRatio >= 0.5) {
      score += 5;
      reasons.push('Volume bình thường');
    } else {
      score -= 15;
      reasons.push(`Volume thấp (${(volRatio * 100).toFixed(0)}% TB 20 ngày)`);
    }
  }

  // Data quality
  if (daysOfData >= 60)      { score += 10; reasons.push(`${daysOfData} phiên data (đủ)`); }
  else if (daysOfData >= 30) { score += 5;  reasons.push(`${daysOfData} phiên data`); }
  else if (daysOfData < 14)  { score -= 20; reasons.push(`${daysOfData} phiên data (thiếu)`); }

  return {
    score:       Math.max(10, Math.min(90, Math.round(score))),
    label:       score >= 65 ? 'HOP_LY' : score >= 45 ? 'TRUNG_BINH' : 'YEU',
    methodology: reasons.join(', ') || 'Dựa trên ATR, volume, chất lượng dữ liệu',
  };
}

/**
 * Tạo fallback analysis text khi Gemini không khả dụng.
 */
function fallbackAnalysisText(symbol, atr14, supports) {
  const supportStr = supports.length > 0
    ? `vùng hỗ trợ gần nhất tại ${supports[0].toLocaleString('vi-VN')}đ`
    : 'chưa xác định vùng hỗ trợ rõ ràng';
  const atrStr = atr14 > 0
    ? `ATR 14 phiên: ${Math.round(atr14).toLocaleString('vi-VN')}đ`
    : '';
  return `${symbol}: ${atrStr}${atrStr && supportStr ? ', ' : ''}${supportStr}. Gợi ý dựa trên phân tích kỹ thuật tự động.`;
}

/**
 * Hàm chính: Gợi ý SL/TP.
 * STEP 1: Rule engine tính số (ATR-based).
 * STEP 2: Gemini chỉ viết text giải thích (không tính số).
 */
export async function suggestStopLossTakeProfit({
  symbol, exchange, currentPrice, ohlcvData = [],
  rrRatio = 2, side = 'LONG',
  userId = null, // AIT-09: audit context
  portfolioType = 'SWING', // Phase 8 D-13: portfolio strategy adapter
}) {
  // ── Data quality gate ──────────────────────────────────────────────────────
  if (ohlcvData.length < MIN_CANDLES_FOR_AI) {
    return {
      data_insufficient: true,
      available_days:    ohlcvData.length,
      min_required:      MIN_CANDLES_FOR_AI,
      message:           `Không đủ dữ liệu lịch sử (${ohlcvData.length}/${MIN_CANDLES_FOR_AI} phiên). Không thể tính ATR.`,
      disclaimer:        DISCLAIMER_TEXT,
    };
  }

  // Phase 8 D-13: validate & resolve preset (default SWING for backward compat)
  const safePortfolioType = isValidPortfolioType(portfolioType) ? portfolioType : 'SWING';
  const preset = getPreset(safePortfolioType);

  const candles = ohlcvData.slice(-50);

  // ── STEP 1: Rule Engine — tính SL/TP bằng ATR (không AI) ──────────────────
  const atr14      = calcATR(candles, 14) ?? 0;
  const supports   = findSwingLows(candles, 20);
  const resistances = findSwingHighs(candles, 20);
  const avgVol20   = candles.length >= 20
    ? candles.slice(-20).reduce((s, c) => s + (c.volume || 0), 0) / 20
    : 0;
  const curVol     = candles[candles.length - 1]?.volume ?? 0;

  // Phase 8 D-13: 3 mức ATR multiplier centered on preset.sl_atr_multiplier.
  //   aggressive = base × 0.6, moderate = base, conservative = base × 1.4
  //   LONG_TERM (2.75): {1.65, 2.75, 3.85}
  //   SWING     (1.75): {1.05, 1.75, 2.45}  ← gần baseline cũ {1.0, 1.5, 2.0}
  //   DAY_TRADE (1.00): {0.6, 1.0, 1.4}
  const baseMul = preset.sl_atr_multiplier;
  const multipliers = {
    aggressive: baseMul * 0.6,
    moderate: baseMul,
    conservative: baseMul * 1.4,
  };
  const suggestions = Object.entries(multipliers).map(([type, mult]) => {
    let slRaw, tpRaw;
    if (side === 'LONG') {
      slRaw = currentPrice - atr14 * mult;
      tpRaw = currentPrice + atr14 * mult * rrRatio;
    } else {
      slRaw = currentPrice + atr14 * mult;
      tpRaw = currentPrice - atr14 * mult * rrRatio;
    }

    const stop_loss_vnd    = snapToTickSize(Math.max(100, Math.round(slRaw)), exchange);
    const take_profit_vnd  = snapToTickSize(Math.max(100, Math.round(tpRaw)), exchange);
    const slDist           = Math.abs(currentPrice - stop_loss_vnd);
    const tpDist           = Math.abs(take_profit_vnd - currentPrice);
    const actualRR         = slDist > 0 ? tpDist / slDist : 0;

    return {
      type,
      label: type === 'aggressive' ? 'Tích cực' : type === 'moderate' ? 'Cân bằng' : 'Thận trọng',
      stop_loss_vnd,
      take_profit_vnd,
      stop_loss_pct:    ((slDist / currentPrice) * 100).toFixed(2),
      take_profit_pct:  ((tpDist / currentPrice) * 100).toFixed(2),
      rr_ratio:         parseFloat(actualRR.toFixed(2)),
      // KHÔNG có confidence field — đã bỏ hoàn toàn
    };
  });

  // ── Technical score (rule-based) ──────────────────────────────────────────
  const techScore = calcTechnicalScore({
    atr14,
    entryPrice:   currentPrice,
    proposedSL:   suggestions[1].stop_loss_vnd, // moderate
    avgVolume20:  avgVol20,
    currentVolume: curVol,
    daysOfData:   candles.length,
  });

  // ── STEP 2: Gemini chỉ viết text giải thích ───────────────────────────────
  let analysisText = '';
  const inferenceStart = Date.now();
  let inferenceStatus  = 'SUCCESS';

  // AIT-06: prompt context enrichment (VN-Index + sector + cafef news; graceful degrade inside)
  const ctx = await enrichSymbolContext(symbol, exchange).catch(() => ({ header: '' }));
  // Phase 8 D-13: prepend portfolio strategy hint (<150 chars per RESEARCH §5).
  const portfolioHeader = buildPortfolioHeader(safePortfolioType);
  const prompt =
    (portfolioHeader ? portfolioHeader + '\n' : '') +
    (ctx.header ? ctx.header + '\n' : '') +
    `Bạn là chuyên gia phân tích kỹ thuật chứng khoán Việt Nam. ` +
    `Viết 2-3 câu mô tả NGẮN GỌN bối cảnh kỹ thuật ngắn hạn của ${symbol} (${exchange}) ` +
    `dựa trên dữ liệu sau:\n` +
    `- Giá hiện tại: ${currentPrice.toLocaleString('vi-VN')}đ\n` +
    `- ATR 14 phiên: ${Math.round(atr14).toLocaleString('vi-VN')}đ\n` +
    `- Vùng hỗ trợ gần: ${supports.slice(0,2).map(v => v.toLocaleString('vi-VN')).join(', ') || 'N/A'}đ\n` +
    `- Vùng kháng cự gần: ${resistances.slice(0,2).map(v => v.toLocaleString('vi-VN')).join(', ') || 'N/A'}đ\n` +
    `KHÔNG đề xuất giá mua/bán cụ thể. KHÔNG dự báo xu hướng chắc chắn. Chỉ mô tả bối cảnh.`;

  try {
    const model  = getModel();
    const result = await Promise.race([
      model.generateContent(prompt),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 10_000)),
    ]);
    analysisText = result.response.text().trim().replace(/[*#_`]/g, ''); // strip markdown

    // AIT-09: audit success (fire-and-forget)
    if (userId) {
      logAiCall({
        userId,
        endpoint: 'suggestStopLossTakeProfit',
        modelVersion: MODEL_NAME,
        prompt,
        response: analysisText,
        latencyMs: Date.now() - inferenceStart,
        status: 'success',
      }).catch(() => {});
    }
  } catch (err) {
    inferenceStatus = err.message === 'timeout' ? 'TIMEOUT' : 'ERROR';
    analysisText    = fallbackAnalysisText(symbol, atr14, supports);
    console.warn(`[AI] Gemini text generation failed (${inferenceStatus}): ${err.message}`);

    // AIT-09: audit error (fallback path)
    if (userId) {
      logAiCall({
        userId,
        endpoint: 'suggestStopLossTakeProfit',
        modelVersion: MODEL_NAME,
        prompt,
        response: err.message,
        latencyMs: Date.now() - inferenceStart,
        status: inferenceStatus === 'TIMEOUT' ? 'fallback' : 'error',
      }).catch(() => {});
    }
  }

  return {
    suggestions,
    technical_score: techScore,
    key_levels: {
      support:    supports,
      resistance: resistances,
      atr_14:     Math.round(atr14),
    },
    analysis_text:    analysisText,
    disclaimer:       DISCLAIMER_TEXT,
    data_quality: {
      days_available: candles.length,
      is_sufficient:  true,
    },
    _inference: { status: inferenceStatus, latency_ms: Date.now() - inferenceStart },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. PHÂN TÍCH XU HƯỚNG THỊ TRƯỜNG
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Phân tích xu hướng thị trường cho một mã chứng khoán.
 *
 * @param {object} params
 * @param {string} params.symbol - Mã CK
 * @param {string} params.exchange - Sàn
 * @param {Array}  params.ohlcvData - Dữ liệu OHLCV
 * @param {object} [params.indicators] - Các chỉ báo kỹ thuật (nếu có)
 * @param {string} [params.portfolioType] - Loại danh mục: 'DAY_TRADE' | 'SWING' | 'LONG_TERM' (default: 'SWING')
 * @returns {Promise<object>} Phân tích xu hướng
 */
export async function analyzeTrend({
  symbol, exchange, ohlcvData = [], indicators = {},
  userId = null, portfolioType = 'SWING'
}) {
  const safeType = isValidPortfolioType(portfolioType) ? portfolioType : 'SWING';
  const dataScope = getDataScope(safeType);
  const indicatorSetKey = portfolioTypeToIndicatorSet(safeType);
  // getIndicatorConfig used for indicator validation (consumed by callers who compute indicators)
  const _indicatorConfig = getIndicatorConfig(indicatorSetKey); // eslint-disable-line no-unused-vars

  if (ohlcvData.length < 5) {
    return {
      trend: 'UNKNOWN',
      strength: 0,
      analysis: 'Không đủ dữ liệu để phân tích xu hướng',
      signals: [],
      summary: 'Cần ít nhất 5 nến để phân tích'
    };
  }

  const recentCandles = ohlcvData.slice(-50);

  // Tính MA20 và MA50 đơn giản
  const closes = recentCandles.map(c => c.close);
  const ma20 = closes.length >= 20 ? closes.slice(-20).reduce((a, b) => a + b, 0) / 20 : null;
  const ma50 = closes.length >= 50 ? closes.slice(-50).reduce((a, b) => a + b, 0) / 50 : null;
  const currentClose = closes[closes.length - 1];
  const prevClose = closes[closes.length - 2];

  // Volume trung bình 20 nến
  const volumes = recentCandles.map(c => c.volume || 0);
  const avgVolume20 = volumes.slice(-20).reduce((a, b) => a + b, 0) / Math.min(20, volumes.length);
  const lastVolume = volumes[volumes.length - 1];
  const volumeRatio = avgVolume20 > 0 ? lastVolume / avgVolume20 : 1;

  // Biến động giá 5 nến gần nhất
  const recent5 = recentCandles.slice(-5);
  const priceChange5 = recent5.length > 1
    ? ((recent5[recent5.length - 1].close - recent5[0].open) / recent5[0].open) * 100
    : 0;

  // AIT-06: prompt context enrichment (VN-Index + sector + cafef news; graceful degrade inside)
  const enrichCtx = await enrichSymbolContext(symbol, exchange).catch(() => ({ header: '' }));

  // PHS-07 gap closure: Fetch fundamentals for LONG_TERM (SC #8)
  let fundamentalsValuation = null;
  let fundamentalsSectorMetrics = null;

  if (safeType === 'LONG_TERM') {
    // Fetch valuation data (P/E, EPS, dividend yield, market cap)
    try {
      fundamentalsValuation = await getValuation(symbol);
      if (fundamentalsValuation?.is_stale) {
        console.warn(`[AI] analyzeTrend: valuation for ${symbol} is stale (>30 days)`);
      }
    } catch (err) {
      console.warn(`[AI] analyzeTrend: getValuation(${symbol}) failed:`, err.message);
    }

    // Fetch sector metrics (sector trend, breadth)
    try {
      const sectorCode = enrichCtx?.sector || getSector(symbol);
      if (sectorCode && sectorCode !== 'OTHER') {
        fundamentalsSectorMetrics = await getSectorMetrics(sectorCode);
      }
    } catch (err) {
      console.warn(`[AI] analyzeTrend: getSectorMetrics failed:`, err.message);
    }
  }

  // PHS-07: use buildStrategyPrompt for type-specific prompt template
  const strategyCtx = {
    symbol,
    exchange,
    currentPrice: currentClose || null,
    indicators: {
      ...indicators,
      // Inject computed stats for prompt templates that use them
      rsi14: indicators.rsi14 ?? indicators.rsi ?? null,
      sma50: ma50,
      sma200: indicators.sma200 ?? null,
      macd: indicators.macd ?? null,
      atr: indicators.atr ?? null,
      bb: indicators.bb ?? null,
      adx: indicators.adx ?? null,
      vwap: indicators.vwap ?? null,
      volumeZScore: indicators.volumeZScore ?? null,
      rsi7: indicators.rsi7 ?? null,
      weeklyMacd: indicators.weeklyMacd ?? null,
    },
    sector: indicators?.sector || enrichCtx?.sector || null,
    header: enrichCtx?.header || '',
    valuation: fundamentalsValuation || indicators?.valuation || null,
    sectorMetrics: fundamentalsSectorMetrics || indicators?.sectorMetrics || null,
    macro: indicators?.macro ?? null,
  };

  // Build type-specific prompt via strategyPromptBuilder (PHS-06), then append trend analysis task
  const prompt = buildStrategyPrompt(safeType, strategyCtx) + '\n\n' +
    'Phân tích xu hướng kỹ thuật cho mã trên. Trả về JSON (không có markdown fence):\n' +
    '{\n' +
    '  "trend": "BULLISH" | "BEARISH" | "SIDEWAYS",\n' +
    '  "strength": <0-100, độ mạnh xu hướng>,\n' +
    '  "timeframe": "short" | "medium" | "long",\n' +
    '  "analysis": "<phân tích chi tiết bằng tiếng Việt, 3-5 câu>",\n' +
    '  "signals": [{"type": "BUY"|"SELL"|"NEUTRAL","indicator":"<tên>","message":"<mô tả>"}],\n' +
    '  "key_levels": {"support": [<s1>,<s2>], "resistance": [<r1>,<r2>]},\n' +
    '  "volume_analysis": "<nhận xét khối lượng>",\n' +
    '  "recommendation": "BUY" | "SELL" | "HOLD" | "WATCH",\n' +
    '  "summary": "<tóm tắt 1 câu>"\n' +
    '}';

  try {
    // analyzeTrend: validate schema only — support/resistance arrays không clamp (informational).
    const result = await callGeminiJSONValidated(prompt, 'trend', {
      exchange,
      auditContext: userId ? { userId, endpoint: 'analyzeTrend' } : null,
    });
    return { ...result, ai_source: 'gemini', meta: { portfolioType: safeType, dataScope } };
  } catch (_err) {
    console.warn('[AI] analyzeTrend Gemini fallback:', _err.message);
    return {
      trend: 'UNKNOWN',
      strength: 50,
      analysis: 'Phân tích tự động không khả dụng. Vui lòng kiểm tra lại sau.',
      signals: [],
      summary: 'Không thể kết nối AI. Dữ liệu kỹ thuật vẫn khả dụng.',
      ai_source: 'rule-based',
      meta: { portfolioType: safeType, dataScope },
    };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. ĐÁNH GIÁ MỨC ĐỘ RỦI RO GIAO DỊCH
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Đánh giá mức độ rủi ro của một giao dịch cụ thể.
 *
 * @param {object} params
 * @param {string} params.symbol
 * @param {string} params.exchange
 * @param {number} params.entryPrice - Giá vào (VND)
 * @param {number} params.stopLoss - Mức dừng lỗ (VND)
 * @param {number} [params.takeProfit] - Mục tiêu lợi nhuận (VND)
 * @param {number} params.quantity - Số lượng cổ phiếu
 * @param {object} params.portfolioData - Dữ liệu portfolio { totalBalance, maxRiskPercent, currentRiskVND, maxRiskVND }
 * @param {Array}  [params.ohlcvData] - Dữ liệu giá lịch sử
 * @returns {Promise<object>} Đánh giá rủi ro
 */
export async function evaluateTradeRisk({
  symbol, exchange, entryPrice, stopLoss, takeProfit, quantity,
  portfolioData = {}, ohlcvData = [], userId = null, portfolioType = 'SWING'
}) {
  const safeType = isValidPortfolioType(portfolioType) ? portfolioType : 'SWING';
  const dataScope = getDataScope(safeType);

  const riskPerShare = Math.abs(entryPrice - stopLoss);
  const riskVND = riskPerShare * quantity;
  const totalValue = entryPrice * quantity;
  const riskPercent = totalValue > 0 ? (riskVND / totalValue) * 100 : 0;

  const { totalBalance = 0, maxRiskPercent = 2, currentRiskVND = 0, maxRiskVND = 0 } = portfolioData;
  const newTotalRisk = currentRiskVND + riskVND;
  const portfolioRiskUsage = maxRiskVND > 0 ? (newTotalRisk / maxRiskVND) * 100 : 0;
  const riskToBalance = totalBalance > 0 ? (riskVND / totalBalance) * 100 : 0;

  const rrRatio = takeProfit ? Math.abs(takeProfit - entryPrice) / riskPerShare : null;

  // Phân tích biến động lịch sử
  const recentCandles = ohlcvData.slice(-20);
  const volatility = recentCandles.length > 1
    ? recentCandles.map((c, i) => i > 0 ? Math.abs((c.close - recentCandles[i - 1].close) / recentCandles[i - 1].close) * 100 : 0)
      .slice(1).reduce((a, b) => a + b, 0) / (recentCandles.length - 1)
    : null;

  // PHS-07: use buildStrategyPrompt for type-specific context header, then append risk eval task
  const riskCtx = {
    symbol,
    exchange,
    currentPrice: ohlcvData[0]?.close || entryPrice,
    indicators: {},
    header: [
      `Entry: ${entryPrice.toLocaleString('vi-VN')} VND | SL: ${stopLoss.toLocaleString('vi-VN')} VND | TP: ${takeProfit ? takeProfit.toLocaleString('vi-VN') + ' VND' : 'Chưa đặt'}`,
      `Qty: ${quantity.toLocaleString('vi-VN')} | Risk/share: ${Math.round(riskPerShare).toLocaleString('vi-VN')} VND | R:R: ${rrRatio ? '1:' + rrRatio.toFixed(2) : 'N/A'}`,
      `Portfolio: vốn ${totalBalance.toLocaleString('vi-VN')} VND | rủi ro max ${maxRiskPercent}% | đang dùng ${Math.round(currentRiskVND).toLocaleString('vi-VN')} VND`,
      `Sau lệnh: ${Math.round(newTotalRisk).toLocaleString('vi-VN')} VND rủi ro (${portfolioRiskUsage.toFixed(1)}% hạn mức)`,
      volatility !== null ? `Biến động giá TB: ${volatility.toFixed(2)}%/ngày` : null,
    ].filter(Boolean).join('\n'),
  };

  const prompt = buildStrategyPrompt(safeType, riskCtx) + '\n\n' +
    'Đánh giá rủi ro giao dịch trên theo chiến lược danh mục. Trả về JSON (không có markdown fence):\n' +
    '{\n' +
    '  "risk_level": "LOW" | "MEDIUM" | "HIGH" | "VERY_HIGH",\n' +
    '  "risk_score": <0-100>,\n' +
    '  "verdict": "APPROVED" | "CAUTION" | "WARNING" | "REJECTED",\n' +
    '  "factors": [{"name":"<tên>","level":"LOW"|"MEDIUM"|"HIGH","description":"<giải thích>"}],\n' +
    '  "strengths": ["<điểm mạnh>"],\n' +
    '  "weaknesses": ["<điểm yếu>"],\n' +
    '  "recommendations": ["<khuyến nghị>"],\n' +
    `  "position_sizing": {"current_quantity": ${quantity},"suggested_max_quantity": <max>,"reasoning": "<giải thích>"},\n` +
    '  "summary": "<tóm tắt 2-3 câu tiếng Việt>"\n' +
    '}';

  try {
    // evaluateTradeRisk: validate schema, không suggest giá mới → không cần snap/clamp.
    const result = await callGeminiJSONValidated(prompt, 'evaluateRisk', {
      auditContext: userId ? { userId, endpoint: 'evaluateTradeRisk' } : null,
    });
    return { ...result, ai_source: 'gemini', meta: { portfolioType: safeType, dataScope } };
  } catch (_err) {
    console.warn('[AI] evaluateTradeRisk Gemini fallback:', _err.message);
    return {
      recommendation: 'HOLD',
      confidence: 0.5,
      reasoning: 'Phân tích tự động không khả dụng. Vui lòng kiểm tra lại sau.',
      ai_source: 'rule-based',
      meta: { portfolioType: safeType, dataScope },
    };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. TẠO CẢNH BÁO THÔNG MINH
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Tạo cảnh báo thông minh cho danh sách vị thế đang mở.
 *
 * @param {Array} positions - Danh sách vị thế [{ id, symbol, exchange, entry_price, stop_loss, take_profit, quantity }]
 * @param {object} currentPrices - Map { symbol: priceVND }
 * @returns {Promise<Array>} Danh sách cảnh báo
 */
export async function generateSmartAlerts(positions, currentPrices = {}) {
  const alerts = [];

  for (const pos of positions) {
    const currentPrice = currentPrices[pos.symbol];
    if (!currentPrice) continue;

    const entry = parseFloat(pos.entry_price);
    const sl = parseFloat(pos.stop_loss);
    const tp = pos.take_profit ? parseFloat(pos.take_profit) : null;
    const isLong = (pos.side || 'LONG') === 'LONG';

    // Tính % khoảng cách đến SL và TP
    const distToSL = isLong
      ? ((currentPrice - sl) / (entry - sl)) * 100
      : ((sl - currentPrice) / (sl - entry)) * 100;

    const distToTP = tp
      ? (isLong
        ? ((tp - currentPrice) / (tp - entry)) * 100
        : ((currentPrice - tp) / (entry - tp)) * 100)
      : null;

    const pnlPercent = isLong
      ? ((currentPrice - entry) / entry) * 100
      : ((entry - currentPrice) / entry) * 100;

    // Cảnh báo giá tiếp cận SL (< 20% khoảng cách còn lại)
    if (distToSL < 20 && distToSL >= 0) {
      alerts.push({
        position_id: pos.id,
        symbol: pos.symbol,
        type: 'SL_APPROACHING',
        severity: distToSL < 10 ? 'ERROR' : 'WARNING',
        title: `⚠️ ${pos.symbol}: Giá đang tiếp cận Stop Loss`,
        message: `Giá hiện tại ${currentPrice.toLocaleString('vi-VN')} VND chỉ còn cách SL ${distToSL.toFixed(1)}%. SL tại ${sl.toLocaleString('vi-VN')} VND.`,
        metadata: { currentPrice, stopLoss: sl, distancePercent: distToSL, pnlPercent }
      });
    }

    // Cảnh báo giá tiếp cận TP (< 10% khoảng cách còn lại)
    if (distToTP !== null && distToTP < 10 && distToTP >= 0) {
      alerts.push({
        position_id: pos.id,
        symbol: pos.symbol,
        type: 'TP_APPROACHING',
        severity: 'INFO',
        title: `🎯 ${pos.symbol}: Sắp đạt mục tiêu Take Profit`,
        message: `Giá hiện tại ${currentPrice.toLocaleString('vi-VN')} VND gần đạt TP ${tp.toLocaleString('vi-VN')} VND (còn ${distToTP.toFixed(1)}%). Cân nhắc chốt lời.`,
        metadata: { currentPrice, takeProfit: tp, distancePercent: distToTP, pnlPercent }
      });
    }

    // Cảnh báo P&L âm lớn (>50% rủi ro đã thực hiện)
    if (pnlPercent < -3) {
      alerts.push({
        position_id: pos.id,
        symbol: pos.symbol,
        type: 'HIGH_LOSS',
        severity: 'WARNING',
        title: `📉 ${pos.symbol}: Lỗ ${Math.abs(pnlPercent).toFixed(1)}%`,
        message: `Vị thế đang lỗ ${Math.abs(pnlPercent).toFixed(2)}%. Giá vào: ${entry.toLocaleString('vi-VN')}, Giá hiện tại: ${currentPrice.toLocaleString('vi-VN')} VND.`,
        metadata: { currentPrice, entryPrice: entry, pnlPercent }
      });
    }
  }

  return alerts;
}

// ─────────────────────────────────────────────────────────────────────────────
// 5. TẠO TÍN HIỆU AI (AI SIGNAL)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * AI tạo tín hiệu giao dịch cho một mã cổ phiếu.
 *
 * @deprecated since 2026-06-23 (Phase 9 PHS-07). No active callsites found.
 * This function is scheduled for removal in v1.4.
 * Use analyzeTrend() or suggestStopLossTakeProfit() instead.
 *
 * @param {object} params
 * @param {string} params.symbol
 * @param {string} params.exchange
 * @param {number} params.currentPrice
 * @param {Array}  params.ohlcvData
 * @param {object} [params.companyInfo] - Thông tin công ty (tùy chọn)
 * @returns {Promise<object>} Tín hiệu giao dịch
 */
export async function generateSignal({ symbol, exchange = 'HOSE', currentPrice, ohlcvData = [], companyInfo = null, userId = null }) {
  const recentCandles = ohlcvData.slice(-30);
  const closes = recentCandles.map(c => c.close);
  const highs = recentCandles.map(c => c.high);
  const lows = recentCandles.map(c => c.low);
  const volumes = recentCandles.map(c => c.volume || 0);

  const ma10 = closes.length >= 10 ? closes.slice(-10).reduce((a, b) => a + b, 0) / 10 : null;
  const ma20 = closes.length >= 20 ? closes.slice(-20).reduce((a, b) => a + b, 0) / 20 : null;
  const recentHigh = highs.length > 0 ? Math.max(...highs.slice(-10)) : null;
  const recentLow = lows.length > 0 ? Math.min(...lows.slice(-10)) : null;
  const avgVolume = volumes.length > 0 ? volumes.slice(-10).reduce((a, b) => a + b, 0) / 10 : null;
  const lastVolume = volumes[volumes.length - 1];

  // AIT-06: prompt context enrichment (VN-Index + sector + cafef news; graceful degrade inside)
  const ctx = await enrichSymbolContext(symbol, exchange).catch(() => ({ header: '' }));
  const prompt = (ctx.header ? ctx.header + '\n' : '') + `Bạn là AI trading chuyên phân tích chứng khoán Việt Nam. Hãy tạo tín hiệu giao dịch cho mã ${symbol}.

Thông tin thị trường:
- Mã: ${symbol} (${exchange})
- Giá hiện tại: ${currentPrice.toLocaleString('vi-VN')} VND
- MA10: ${ma10 ? Math.round(ma10).toLocaleString('vi-VN') : 'N/A'} VND
- MA20: ${ma20 ? Math.round(ma20).toLocaleString('vi-VN') : 'N/A'} VND
- Đỉnh 10 phiên: ${recentHigh ? Math.round(recentHigh).toLocaleString('vi-VN') : 'N/A'} VND
- Đáy 10 phiên: ${recentLow ? Math.round(recentLow).toLocaleString('vi-VN') : 'N/A'} VND
- KL hiện tại vs TB: ${avgVolume && lastVolume ? (lastVolume / avgVolume * 100).toFixed(0) + '%' : 'N/A'}
${companyInfo ? `- Ngành: ${companyInfo.industry || 'N/A'}` : ''}

Dữ liệu nến gần nhất (20 nến, format [O,H,L,C,V]):
${JSON.stringify(recentCandles.slice(-20).map(c => [c.open, c.high, c.low, c.close, c.volume || 0]))}

Trả về JSON tín hiệu giao dịch (không có markdown fence):
{
  "action": "BUY" | "SELL" | "HOLD",
  "entry_price": <giá vào lệnh đề xuất, VND>,
  "stop_loss": <mức SL đề xuất, VND>,
  "take_profit": <mức TP đề xuất, VND>,
  "confidence_score": <độ tin cậy 0-100>,
  "timeframe": "short" | "medium" | "long",
  "reason": "<lý do tín hiệu, 2-3 câu tiếng Việt>",
  "technical_context": {
    "trend": "BULLISH" | "BEARISH" | "SIDEWAYS",
    "momentum": "STRONG" | "MODERATE" | "WEAK",
    "volume_confirmation": true | false,
    "key_pattern": "<mẫu hình kỹ thuật nếu có>"
  },
  "risk_level": "LOW" | "MEDIUM" | "HIGH",
  "expiry_hours": <số giờ tín hiệu còn hiệu lực, 4-72>
}`;

  const signalStart = Date.now();
  try {
    // generateSignal: validate + snap/clamp entry/SL/TP với currentPrice là reference.
    const result = await callGeminiJSONValidated(prompt, 'signal', {
      exchange,
      referencePrice: currentPrice,
      priceFields: ['entry_price', 'stop_loss', 'take_profit'],
      auditContext: userId ? { userId, endpoint: 'generateSignal' } : null,
    });
    return { ...result, ai_source: 'gemini' };
  } catch (_err) {
    // AIT-07 (D-07): Gemini fail → rule-based fallback match signalSchema.
    // Shape cũ { recommendation, confidence, reasoning } KHÔNG match schema → FE crash (T-04-08).
    const latencyMs = Date.now() - signalStart;
    console.warn(`[AI fallback] ${symbol} generateSignal — Gemini: ${_err.message}. latency=${latencyMs}ms. Returning rule-based signal.`);
    return generateFallbackSignal({ symbol, exchange, currentPrice, ohlcvData });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 6. TÓM TẮT DASHBOARD
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Tạo tóm tắt thị trường cho dashboard từ dữ liệu tổng hợp.
 *
 * @param {object} params
 * @param {object} params.portfolioStats - Thống kê portfolio
 * @param {Array}  params.openPositions - Vị thế đang mở
 * @param {object} params.marketOverview - Tổng quan thị trường
 * @returns {Promise<object>} Tóm tắt thị trường
 */
export async function generateMarketSummary({ portfolioStats, openPositions = [], marketOverview = {}, userId = null }) {
  const { vnindexChange, vn30Change, totalVolume } = marketOverview;
  const { totalBalance, currentRiskPercent, openCount, totalPnl } = portfolioStats;

  const positionsSummary = openPositions.slice(0, 5).map(p => ({
    symbol: p.symbol,
    pnl_percent: p.pnl_percent,
    status: p.status
  }));

  const prompt = `Bạn là AI phân tích thị trường chứng khoán Việt Nam. Tóm tắt tình hình thị trường và danh mục đầu tư.

Thị trường hôm nay:
- VNINDEX: ${vnindexChange !== undefined ? (vnindexChange > 0 ? '+' : '') + vnindexChange + '%' : 'N/A'}
- VN30: ${vn30Change !== undefined ? (vn30Change > 0 ? '+' : '') + vn30Change + '%' : 'N/A'}
- Tổng KLGD: ${totalVolume ? totalVolume.toLocaleString('vi-VN') : 'N/A'}

Danh mục đầu tư:
- Tổng vốn: ${totalBalance ? totalBalance.toLocaleString('vi-VN') + ' VND' : 'N/A'}
- Tỷ lệ rủi ro hiện tại: ${currentRiskPercent || 0}%
- Số vị thế đang mở: ${openCount || 0}
- P&L tổng: ${totalPnl ? totalPnl.toLocaleString('vi-VN') + ' VND' : 'N/A'}
- Vị thế tiêu biểu: ${JSON.stringify(positionsSummary)}

Trả về JSON (không có markdown fence):
{
  "market_sentiment": "BULLISH" | "BEARISH" | "NEUTRAL",
  "sentiment_score": <-100 đến 100>,
  "market_summary": "<tóm tắt thị trường 2-3 câu>",
  "portfolio_health": "EXCELLENT" | "GOOD" | "FAIR" | "POOR",
  "portfolio_advice": "<lời khuyên cho danh mục 1-2 câu>",
  "watch_list_suggestions": ["<mã CK đáng chú ý>"],
  "risk_warnings": ["<cảnh báo rủi ro nếu có>"],
  "opportunities": ["<cơ hội đầu tư ngắn hạn nếu có>"]
}`;

  try {
    const result = await callGeminiJSON(
      prompt,
      userId ? { userId, endpoint: 'generateMarketSummary' } : null,
    );
    return { ...result, ai_source: 'gemini' };
  } catch (_err) {
    console.warn('[AI] generateMarketSummary Gemini fallback:', _err.message);
    return {
      market_sentiment: 'NEUTRAL',
      sentiment_score: 0,
      market_summary: 'Tóm tắt thị trường không khả dụng. Vui lòng kiểm tra lại sau.',
      portfolio_health: 'FAIR',
      portfolio_advice: 'Duy trì quản lý rủi ro thủ công trong thời gian AI không khả dụng.',
      watch_list_suggestions: [],
      risk_warnings: [],
      opportunities: [],
      ai_source: 'rule-based',
    };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 7. REVIEW VỊ THẾ ĐANG MỞ – ĐỀ XUẤT ĐIỀU CHỈNH SL/TP
// ─────────────────────────────────────────────────────────────────────────────

/**
 * AI review tất cả vị thế đang mở và đề xuất hành động (giữ, kéo SL, chốt một phần, đóng).
 *
 * @param {object} params
 * @param {Array}  params.positions      - Danh sách vị thế từ DB
 * @param {object} params.currentPrices  - { symbol: priceVND }
 * @param {string} [params.userId]       - User ID (for AI audit log)
 * @param {string} [params.extraContextHeader] - Dismissal-history block (Phase 7 D-18)
 * @param {string} [params.portfolioType] - Portfolio type: SWING|DAY_TRADE|LONG_TERM (PHS-08)
 * @returns {Promise<{recommendations: Array, meta: object}>} Danh sách khuyến nghị + meta
 */
export async function reviewOpenPositions({
  positions, currentPrices, userId = null,
  extraContextHeader = '', portfolioType = 'SWING'
}) {
  if (!positions || positions.length === 0) return [];

  const positionDetails = positions.map(pos => {
    const currentPrice = currentPrices[pos.symbol];
    const entry = parseFloat(pos.entry_price);
    const sl = parseFloat(pos.stop_loss);
    const tp = pos.take_profit ? parseFloat(pos.take_profit) : null;
    const qty = parseFloat(pos.quantity);
    const isLong = (pos.side || 'LONG') === 'LONG';

    const pnlPercent = currentPrice
      ? (isLong ? ((currentPrice - entry) / entry) * 100 : ((entry - currentPrice) / entry) * 100)
      : 0;

    const distToSLPercent = currentPrice && (entry - sl) !== 0
      ? (isLong
        ? ((currentPrice - sl) / Math.abs(entry - sl)) * 100
        : ((sl - currentPrice) / Math.abs(sl - entry)) * 100)
      : null;

    const distToTPPercent = currentPrice && tp && (tp - entry) !== 0
      ? (isLong
        ? ((tp - currentPrice) / Math.abs(tp - entry)) * 100
        : ((currentPrice - tp) / Math.abs(entry - tp)) * 100)
      : null;

    return {
      position_id: pos.id,
      symbol: pos.symbol,
      exchange: pos.exchange || 'HOSE',
      side: pos.side || 'LONG',
      entry_price: entry,
      stop_loss: sl,
      take_profit: tp,
      quantity: qty,
      current_price: currentPrice || null,
      pnl_percent: parseFloat(pnlPercent.toFixed(2)),
      dist_to_sl_percent: distToSLPercent !== null ? parseFloat(distToSLPercent.toFixed(1)) : null,
      dist_to_tp_percent: distToTPPercent !== null ? parseFloat(distToTPPercent.toFixed(1)) : null,
      stop_type: pos.stop_type || 'FIXED',
      trailing_current_stop: pos.trailing_current_stop ? parseFloat(pos.trailing_current_stop) : null
    };
  }).filter(p => p.current_price != null);

  if (positionDetails.length === 0) return [];

  // PHS-08: portfolio type validation + strategy header
  const safeType = isValidPortfolioType(portfolioType) ? portfolioType : 'SWING';
  const dataScope = getDataScope(safeType);

  // Build strategy context for the prompt (portfolio-level review, use first position as reference)
  const referencePosition = positionDetails[0] || {};
  const strategyCtx = {
    symbol: referencePosition.symbol || 'portfolio',
    exchange: referencePosition.exchange || 'HOSE',
    currentPrice: currentPrices[referencePosition.symbol] || null,
    indicators: {}, // Position review doesn't compute per-position indicators
    header: '',     // No inner header — dismissal history comes via extraContextHeader
  };
  const strategyHeader = buildStrategyPrompt(safeType, strategyCtx);

  // AIT-06: enrich tối đa 3 symbol unique — avoid token budget blow up cho nhiều positions
  const uniqueSymbols = [...new Set(positionDetails.map(p => p.symbol))].slice(0, 3);
  const ctxResults = await Promise.all(
    uniqueSymbols.map(s => {
      const p = positionDetails.find(d => d.symbol === s);
      return enrichSymbolContext(s, p?.exchange || 'HOSE').catch(() => ({ header: '' }));
    })
  );
  const combinedHeader = ctxResults.map(c => c.header).filter(Boolean).join('\n---\n');
  const contextBlock = combinedHeader ? combinedHeader + '\n\n' : '';

  // Prompt structure (PHS-08):
  //   1. strategyHeader  — portfolio-type-specific strategy context (FIRST)
  //   2. extraContextHeader — dismissal-history block (Phase 7 D-18, AFTER strategy)
  //   3. contextBlock — enriched market context per symbol
  //   4. positions + instructions
  const prompt = [
    strategyHeader,
    extraContextHeader || null, // Phase 7 D-18 dismissal-history preserved after strategy header
    contextBlock || null,
    `Bạn là chuyên gia quản lý rủi ro và giao dịch chứng khoán Việt Nam với 20 năm kinh nghiệm. Review các vị thế đang mở và đưa ra khuyến nghị hành động cụ thể.

Danh sách vị thế cần review:
${JSON.stringify(positionDetails, null, 2)}

Quy tắc đánh giá:
- dist_to_sl_percent < 15%: vị thế nguy hiểm, ưu tiên EXIT hoặc điều chỉnh khẩn
- pnl_percent > 3% VÀ dist_to_sl_percent > 50%: nên TIGHTEN_SL để bảo vệ lợi nhuận
- pnl_percent > 5% VÀ dist_to_tp_percent < 25%: cân nhắc TAKE_PARTIAL chốt một phần
- pnl_percent < -5%: rủi ro cao, cân nhắc EXIT nếu không còn cơ sở kỹ thuật
- Tất cả mức giá tính bằng VND (ví dụ: 50000 = 50,000 VND = 50 nghìn đồng)

Trả về JSON array (không markdown fence):
[
  {
    "position_id": "<id>",
    "symbol": "<mã CK>",
    "action": "HOLD" | "TIGHTEN_SL" | "TAKE_PARTIAL" | "EXIT",
    "new_stop_loss": <giá VND mới hoặc null>,
    "new_take_profit": <giá VND mới hoặc null>,
    "reasoning": "<lý do cụ thể 1-2 câu tiếng Việt>",
    "urgency": "LOW" | "MEDIUM" | "HIGH",
    "key_concern": "<rủi ro hoặc cơ hội chính>"
  }
]`,
  ].filter(Boolean).join('\n');

  try {
    // reviewOpenPositions: parse → validate review schema → snap/clamp từng item theo entry_price của position.
    const rawResult = await callGeminiJSON(
      prompt,
      userId ? { userId, endpoint: 'reviewOpenPositions' } : null,
    );
    const rawArr = Array.isArray(rawResult) ? rawResult : (rawResult ? [rawResult] : []);

    const { ok, value, errors } = validateAiResponse('review', rawArr);
    if (!ok) {
      const firstMsg = errors && errors[0] ? errors[0].message : 'unknown';
      console.warn(`[AI schema reject] review: ${firstMsg}`);
      const err = new Error(`AI_SCHEMA_REJECT: ${firstMsg}`);
      err.schemaKey = 'review';
      err.validationErrors = errors;
      throw err;
    }

    const pricesByPosition = Object.fromEntries(
      positionDetails.map(p => [
        p.position_id,
        { entry_price: p.entry_price, exchange: p.exchange || 'HOSE' },
      ])
    );
    const adjusted = snapAndClampReview(value, pricesByPosition);
    // PHS-08: include portfolioType + dataScope in result for callers
    return {
      recommendations: adjusted.map(item => ({ ...item, ai_source: 'gemini' })),
      meta: { portfolioType: safeType, dataScope },
    };
  } catch (_err) {
    console.warn('[AI] reviewOpenPositions Gemini fallback:', _err.message);
    return {
      recommendations: positionDetails.map(pos => ({
        position_id: pos.position_id,
        symbol: pos.symbol,
        action: 'HOLD',
        new_stop_loss: null,
        new_take_profit: null,
        reasoning: 'Phân tích tự động không khả dụng. Vui lòng kiểm tra lại sau.',
        urgency: 'LOW',
        key_concern: 'AI không khả dụng',
        ai_source: 'rule-based',
      })),
      meta: { portfolioType: safeType, dataScope },
    };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 8. PHÁT HIỆN CHẾ ĐỘ THỊ TRƯỜNG (MARKET REGIME DETECTION)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Tính SMA đơn giản từ mảng OHLCV (dùng close).
 * @param {Array} data - Mảng OHLCV (index 0 = mới nhất)
 * @param {number} period
 * @returns {number} SMA hoặc 0 nếu không đủ dữ liệu
 */
function calcSmaFromOhlcv(data, period) {
  if (!data || data.length < period) return 0;
  const closes = data.slice(0, period).map(d => d.close ?? d.c ?? 0).filter(v => v > 0);
  if (closes.length < Math.ceil(period * 0.8)) return 0;
  return closes.reduce((a, b) => a + b, 0) / closes.length;
}

/**
 * Tính opening gap % so với close ngày hôm qua.
 * @param {Array} data - Mảng OHLCV (index 0 = mới nhất)
 * @returns {string} Gap % formatted
 */
function calcOpeningGap(data) {
  if (!data || data.length < 2) return '0.00';
  const today = data[0];
  const yesterday = data[1];
  const todayOpen = today?.open ?? today?.o ?? 0;
  const yClose = yesterday?.close ?? yesterday?.c ?? 0;
  if (!todayOpen || !yClose) return '0.00';
  return (((todayOpen / yClose) - 1) * 100).toFixed(2);
}

/**
 * Tính intraday ATR% đơn giản từ high-low của phiên hiện tại.
 * @param {Array} data - Mảng OHLCV (index 0 = mới nhất)
 * @returns {string} ATR% formatted
 */
function calcIntradayAtrPct(data) {
  const today = data?.[0];
  const h = today?.high ?? today?.h ?? 0;
  const l = today?.low  ?? today?.l ?? 0;
  const c = today?.close ?? today?.c ?? 0;
  if (!h || !l || !c) return '0.00';
  return (((h - l) / c) * 100).toFixed(2);
}

/**
 * Format market breadth cho prompt.
 */
function formatBreadth(breadth) {
  if (!breadth) return 'N/A';
  const parts = [];
  if (breadth.advancing != null) parts.push(`Tăng: ${breadth.advancing}`);
  if (breadth.declining != null) parts.push(`Giảm: ${breadth.declining}`);
  if (breadth.unchanged != null) parts.push(`Không đổi: ${breadth.unchanged}`);
  return parts.join(', ') || 'N/A';
}

/**
 * Tạo regime prompt tập trung theo loại portfolio.
 * PHS-09: DAY_TRADE → intraday volatility, LONG_TERM → macro VN-Index vs 60d MA, SWING → giữ nguyên.
 *
 * @param {string} portfolioType - 'DAY_TRADE' | 'SWING' | 'LONG_TERM'
 * @param {Array}  vnindexData
 * @param {object} marketBreadth
 * @returns {string} Prompt text
 */
function buildRegimePromptForType(portfolioType, vnindexData, marketBreadth) {
  const latestClose = vnindexData[0]?.close ?? vnindexData[0]?.c ?? 0;
  const currentPrice = latestClose || 1200;

  switch (portfolioType) {
    case 'DAY_TRADE': {
      // Intraday volatility focus
      const openingGap = calcOpeningGap(vnindexData);
      const intradayAtrPct = calcIntradayAtrPct(vnindexData);
      const volVsAvg = marketBreadth.volumeVsAvg ?? 'N/A';
      return `Bạn là chuyên gia phân tích thị trường chứng khoán Việt Nam. Xác định regime thị trường cho chiến lược Day Trade / Lướt sóng ngắn hạn trong phiên.

=== Market Regime (Intraday Focus) ===
Phân tích dành cho Day Trade — focus biến động nội phiên, không quan tâm xu hướng dài hạn.

VN-Index hiện tại: ${currentPrice.toFixed ? currentPrice.toFixed(2) : currentPrice}
Opening gap (% so với đóng cửa hôm qua): ${openingGap}%
ATR % nội phiên (range/close): ${intradayAtrPct}%
Volume vs trung bình: ${volVsAvg}x
Breadth: ${formatBreadth(marketBreadth)}

Hãy xác định regime cho Day Trade hôm nay:
- VOLATILE_INTRADAY: Biên độ lớn (ATR% cao), nhiều cơ hội scalp
- TRENDING_INTRADAY: Xu hướng rõ trong phiên (gap mạnh + theo chiều)
- RANGE_BOUND_INTRADAY: Sideway hẹp, ít cơ hội, rủi ro whipsaw
- LOW_VOLUME: Volume thấp, nên đứng ngoài

Trả về JSON (không markdown fence):
{
  "regime": "VOLATILE_INTRADAY" | "TRENDING_INTRADAY" | "RANGE_BOUND_INTRADAY" | "LOW_VOLUME",
  "confidence": <0-100>,
  "description": "<mô tả 1 câu trạng thái intraday>",
  "vnindex_outlook": "TÍCH CỰC" | "TIÊU CỰC" | "TRUNG LẬP",
  "recommendations": [
    "<chiến lược day trade phù hợp 1>",
    "<quản lý rủi ro intraday 2>",
    "<lưu ý đặc biệt cho phiên hôm nay 3>"
  ],
  "risk_level": "LOW" | "MEDIUM" | "HIGH" | "VERY_HIGH",
  "sector_focus": "<ngành có volume/biến động tốt nhất hôm nay>",
  "key_levels": {
    "support": <mức hỗ trợ intraday VNINDEX>,
    "resistance": <mức kháng cự intraday VNINDEX>
  },
  "market_bias": "<bias phiên hôm nay (sáng/chiều tùy context)>"
}`;
    }

    case 'LONG_TERM': {
      // Simplified macro focus — RESEARCH §3.4: VN-Index vs 60d MA + RSI weekly
      const sma60 = calcSmaFromOhlcv(vnindexData, 60);
      const vnindexVs60dMA = sma60 > 0
        ? (((currentPrice / sma60) - 1) * 100).toFixed(1)
        : 'N/A';
      const aboveBelow = sma60 > 0
        ? (currentPrice >= sma60 ? 'trên' : 'dưới')
        : '';
      // Simplified weekly: use every 5th day as proxy for weekly close
      const weeklyCloses = vnindexData.filter((_, i) => i % 5 === 0).slice(0, 20).map(d => d.close ?? d.c ?? 0).filter(Boolean);
      const rsiWeeklyNote = weeklyCloses.length >= 14
        ? `RSI weekly (proxy): đủ data (${weeklyCloses.length} tuần)`
        : `RSI weekly: không đủ dữ liệu (chỉ có ${weeklyCloses.length} tuần)`;

      return `Bạn là chuyên gia phân tích vĩ mô thị trường chứng khoán Việt Nam. Xác định regime thị trường cho chiến lược Đầu tư dài hạn (6-12 tháng).

=== Market Regime (Macro Focus) ===
Phân tích dành cho nhà đầu tư dài hạn — focus xu hướng vĩ mô, không quan tâm nhiễu ngắn hạn.

VN-Index hiện tại: ${currentPrice.toFixed ? currentPrice.toFixed(2) : currentPrice}
VN-Index vs MA60: ${vnindexVs60dMA}% (${aboveBelow} MA60${sma60 > 0 ? ` = ${sma60.toFixed(2)}` : ''})
${rsiWeeklyNote}
Breadth (xu hướng thị trường): ${formatBreadth(marketBreadth)}

Hãy xác định regime macro cho đầu tư dài hạn:
- BULL_MARKET: VN-Index vượt MA60, RSI weekly không quá mua, uptrend dài hạn
- BEAR_MARKET: VN-Index dưới MA60, xu hướng giảm kéo dài
- ACCUMULATION: Sideway sau đáy giảm, nên mua dần dài hạn
- DISTRIBUTION: Sideway sau đỉnh tăng, cẩn trọng khi tích lũy mới
- UNCERTAIN: Tín hiệu vĩ mô chưa rõ, nên chờ xác nhận

Trả về JSON (không markdown fence):
{
  "regime": "BULL_MARKET" | "BEAR_MARKET" | "ACCUMULATION" | "DISTRIBUTION" | "UNCERTAIN",
  "confidence": <0-100>,
  "description": "<mô tả 1 câu xu hướng vĩ mô dài hạn>",
  "vnindex_outlook": "TÍCH CỰC" | "TIÊU CỰC" | "TRUNG LẬP",
  "recommendations": [
    "<chiến lược đầu tư dài hạn phù hợp 1>",
    "<quản lý danh mục dài hạn 2>",
    "<rủi ro vĩ mô cần lưu ý 3>"
  ],
  "risk_level": "LOW" | "MEDIUM" | "HIGH" | "VERY_HIGH",
  "sector_focus": "<ngành/cổ phiếu phù hợp đầu tư dài hạn>",
  "key_levels": {
    "support": <MA60 hoặc mức hỗ trợ dài hạn>,
    "resistance": <mức kháng cự dài hạn>
  },
  "market_bias": "<xu hướng vĩ mô 6-12 tháng>"
}`;
    }

    case 'SWING':
    default: {
      // Baseline SWING regime detection — adapted from original prompt
      const closes = vnindexData.map(c => c.close ?? c.c ?? 0).filter(Boolean);
      const recent20 = vnindexData.slice(-20);
      const ma20 = closes.length >= 20 ? closes.slice(-20).reduce((a, b) => a + b, 0) / 20 : null;
      const ma5  = closes.length >= 5  ? closes.slice(-5).reduce((a, b) => a + b, 0) / 5  : null;
      const currentClose = closes[closes.length - 1];

      let atr = null;
      if (recent20.length >= 14) {
        const trs = recent20.slice(1).map((c, i) => {
          const prev = recent20[i];
          const h = c.high ?? c.h ?? c.close ?? c.c ?? 0;
          const l = c.low  ?? c.l ?? c.close ?? c.c ?? 0;
          const pc = prev.close ?? prev.c ?? 0;
          return Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
        });
        atr = trs.slice(-14).reduce((a, b) => a + b, 0) / 14;
      }

      const priceChange5  = closes.length >= 5  ? ((currentClose - closes[closes.length - 5])  / closes[closes.length - 5])  * 100 : 0;
      const priceChange20 = closes.length >= 20 ? ((currentClose - closes[closes.length - 20]) / closes[closes.length - 20]) * 100 : 0;

      const { advancing = 0, declining = 0, unchanged = 0 } = marketBreadth;
      const total = advancing + declining + unchanged;
      const advDeclineRatio = declining > 0 ? (advancing / declining).toFixed(2) : (advancing > 0 ? '>5' : '1');

      return `Bạn là chuyên gia phân tích vĩ mô thị trường chứng khoán Việt Nam. Xác định chế độ thị trường hiện tại và đưa ra chiến lược giao dịch phù hợp.

=== Market Regime (Swing Analysis) ===
Phân tích cho chiến lược Swing Trade (1-4 tuần).

Dữ liệu VNINDEX:
- Điểm hiện tại: ${currentClose ? currentClose.toFixed(2) : 'N/A'}
- MA5: ${ma5 ? ma5.toFixed(2) : 'N/A'} | MA20: ${ma20 ? ma20.toFixed(2) : 'N/A'}
- Biến động 5 phiên: ${priceChange5.toFixed(2)}%
- Biến động 20 phiên: ${priceChange20.toFixed(2)}%
- ATR (biến động bình quân/phiên): ${atr ? atr.toFixed(2) : 'N/A'} điểm
${total > 0 ? `
Độ rộng thị trường:
- Số mã tăng: ${advancing} | Số mã giảm: ${declining} | Không đổi: ${unchanged}
- Tỷ lệ A/D: ${advDeclineRatio}` : ''}

Dữ liệu 10 phiên gần nhất (O,H,L,C):
${JSON.stringify(vnindexData.slice(-10).map(c => ({
  o: (c.open??c.o??0).toFixed(2),
  h: (c.high??c.h??0).toFixed(2),
  l: (c.low??c.l??0).toFixed(2),
  c: (c.close??c.c??0).toFixed(2)
})))}

Hãy xác định regime cho swing trading (1-4 tuần):
- TRENDING_BULL: Uptrend rõ, có thể mua theo momentum
- TRENDING_BEAR: Downtrend rõ, cẩn trọng hoặc đứng ngoài
- RANGE_BOUND: Sideway, trade trong range
- VOLATILE: Biến động cao, giảm size
- SIDEWAYS: Accumulation/distribution, chờ breakout

Trả về JSON (không markdown fence):
{
  "regime": "BULL" | "BEAR" | "SIDEWAYS" | "VOLATILE",
  "confidence": <0-100>,
  "description": "<mô tả 1 câu về trạng thái thị trường hiện tại>",
  "vnindex_outlook": "TÍCH CỰC" | "TIÊU CỰC" | "TRUNG LẬP",
  "recommendations": [
    "<chiến lược giao dịch phù hợp với chế độ thị trường 1>",
    "<khuyến nghị về quản lý rủi ro 2>",
    "<lưu ý đặc biệt 3>"
  ],
  "risk_level": "LOW" | "MEDIUM" | "HIGH" | "VERY_HIGH",
  "sector_focus": "<ngành/nhóm cổ phiếu nên tập trung>",
  "key_levels": {
    "support": <mức hỗ trợ VNINDEX gần nhất>,
    "resistance": <mức kháng cự VNINDEX gần nhất>
  },
  "market_bias": "<xu hướng ngắn hạn 5-10 phiên>"
}`;
    }
  }
}

/**
 * AI phát hiện chế độ thị trường từ dữ liệu VNINDEX và market breadth.
 * PHS-09: threads portfolioType để adapt regime context theo loại portfolio.
 *
 * @param {object} params
 * @param {Array}  params.vnindexData    - Dữ liệu OHLCV VNINDEX
 * @param {object} params.marketBreadth  - { advancing, declining, unchanged }
 * @param {string|null} params.userId
 * @param {string} params.portfolioType  - 'DAY_TRADE' | 'SWING' | 'LONG_TERM' (default: 'SWING')
 * @returns {Promise<object>} Chế độ thị trường và chiến lược
 */
export async function detectMarketRegime({
  vnindexData = [], marketBreadth = {}, userId = null, portfolioType = 'SWING'
}) {
  // PHS-09: validate portfolioType, fallback to 'SWING' for unknown types (T-09-18)
  const safeType = isValidPortfolioType(portfolioType) ? portfolioType : 'SWING';
  const dataScope = getDataScope(safeType);

  const prompt = buildRegimePromptForType(safeType, vnindexData, marketBreadth);

  try {
    // detectMarketRegime: validate schema, không suggest giá stock cụ thể → không cần snap/clamp.
    const result = await callGeminiJSONValidated(prompt, 'regime', {
      auditContext: userId ? { userId, endpoint: 'detectMarketRegime' } : null,
    });
    return { ...result, ai_source: 'gemini', meta: { portfolioType: safeType, dataScope } };
  } catch (_err) {
    console.warn('[AI] detectMarketRegime Gemini fallback:', _err.message);
    return {
      regime: 'SIDEWAYS',
      confidence: 50,
      description: 'Không thể xác định chế độ thị trường. AI không khả dụng.',
      vnindex_outlook: 'TRUNG LẬP',
      recommendations: ['Duy trì quản lý rủi ro thủ công.'],
      risk_level: 'MEDIUM',
      sector_focus: 'N/A',
      key_levels: { support: null, resistance: null },
      market_bias: 'Không xác định',
      ai_source: 'rule-based',
      meta: { portfolioType: safeType, dataScope },
    };
  }
}

export default {
  suggestStopLossTakeProfit,
  analyzeTrend,
  evaluateTradeRisk,
  generateSmartAlerts,
  generateMarketSummary,
  reviewOpenPositions,
  detectMarketRegime
};
