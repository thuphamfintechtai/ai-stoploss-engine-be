/**
 * AI Monitor Worker — Rà soát danh mục định kỳ, tạo cảnh báo.
 *
 * Phase 9 PHS-11: 3 cron schedules riêng cho từng portfolio type.
 *   - SWING:      every-10min 9-15 Mon-Fri  (mỗi 10 phút giờ giao dịch — giữ Phase 6 behavior)
 *   - DAY_TRADE:  every-30min 9-14 Mon-Fri  (mỗi 30 phút — review intraday nhiều hơn)
 *   - LONG_TERM:  0 16        Mon-Fri       (1 lần/ngày sau phiên — không cần intraday)
 *
 * Với mỗi cron type:
 *   1. Filter portfolios theo portfolio_type = filterType
 *   2. Lấy open positions thuộc portfolio đó
 *   3. Fetch giá hiện tại từ market
 *   4. Check điều kiện: gần SL, gần TP, sector concentration
 *   5. Tạo alerts nếu cần (dedupe key includes portfolio_type)
 *   6. Update last_run_at, next_run_at
 *   7. Per-type circuit breaker — DAY_TRADE spike không block LONG_TERM
 */

import cron from 'node-cron';
import { query } from '../config/database.js';
import { getMarketData } from '../services/shared/marketPriceService.js';
import { getSector, SECTOR_LABELS } from '../services/ai/sectorClassification.js';
import { getPreset, isValidPortfolioType } from '../services/portfolio/portfolioPresets.js';

const PRICE_SCALE = 1000; // chỉ để hiển thị: 47.500đ → "47.50"
const VN_TZ = { timezone: 'Asia/Ho_Chi_Minh' }; // container chạy giờ UTC

// ─── Cron schedules per portfolio type (PHS-11) ──────────────────────────────
const SWING_CRON      = process.env.AI_REVIEW_CRON           || '*/10 9-15 * * 1-5'; // backward compat
const DAY_TRADE_CRON  = process.env.DAY_TRADE_AI_REVIEW_CRON || '*/30 9-14 * * 1-5';
const LONG_TERM_CRON  = process.env.LONG_TERM_AI_REVIEW_CRON || '0 16 * * 1-5';

// ─── Per-type circuit breakers (PHS-11 — independent counters) ──────────────
const FAILURE_THRESHOLD = 3;
const PAUSE_DURATION_MS = 10 * 60 * 1000; // 10 minutes

export const circuitBreakers = {
  SWING:     { failures: 0, pausedUntil: null },
  DAY_TRADE: { failures: 0, pausedUntil: null },
  LONG_TERM: { failures: 0, pausedUntil: null },
};

export function isCircuitOpen(portfolioType) {
  const breaker = circuitBreakers[portfolioType];
  if (!breaker) return false;
  if (breaker.pausedUntil && Date.now() < breaker.pausedUntil) {
    return true;
  }
  if (breaker.pausedUntil && Date.now() >= breaker.pausedUntil) {
    // Reset after pause duration expires
    breaker.failures = 0;
    breaker.pausedUntil = null;
  }
  return false;
}

export function recordFailure(portfolioType) {
  const breaker = circuitBreakers[portfolioType];
  if (!breaker) return;
  breaker.failures += 1;
  if (breaker.failures >= FAILURE_THRESHOLD) {
    breaker.pausedUntil = Date.now() + PAUSE_DURATION_MS;
    console.warn(
      `[aiMonitorWorker][${portfolioType}] Circuit breaker OPEN — pausing for ${PAUSE_DURATION_MS / 60000} minutes`
    );
  }
}

export function recordSuccess(portfolioType) {
  const breaker = circuitBreakers[portfolioType];
  if (breaker) {
    breaker.failures = 0;
  }
}

/**
 * Reset all circuit breakers to initial state (test helper).
 */
export function resetCircuitBreakers() {
  Object.keys(circuitBreakers).forEach(key => {
    circuitBreakers[key].failures = 0;
    circuitBreakers[key].pausedUntil = null;
  });
}

// ─── Alert cache dedupe key (PHS-11: includes portfolio_type) ────────────────
/**
 * Build deduplication key for alerts.
 * Includes portfolio_type so stale alerts don't suppress after user changes type.
 *
 * @param {string} portfolioId
 * @param {string} title
 * @param {string} portfolioType
 * @returns {string}
 */
export function getAlertCacheKey(portfolioId, title, portfolioType) {
  return `${portfolioId}:${title}:${portfolioType}`;
}

/**
 * Phase 8 D-16: Portfolio-type-aware monitoring thresholds.
 *
 * - DAY_TRADE: stricter (sl 1.5%, deep-loss -5%) — vị thế intraday cần phản ứng nhanh
 * - LONG_TERM: relaxed (sl 5%, deep-loss -15%) — biên độ rộng, chấp nhận biến động lớn
 * - SWING/default: hiện trạng pre-Phase 8 (sl 3%, deep-loss -10%)
 *
 * @param {string} [portfolioType]
 * @returns {{ slDistancePct: number, tpDistancePct: number, deepLossPct: number }}
 */
function getMonitorThresholds(portfolioType) {
  switch (portfolioType) {
    case 'DAY_TRADE':
      return { slDistancePct: 1.5, tpDistancePct: 3, deepLossPct: -5 };
    case 'LONG_TERM':
      return { slDistancePct: 5, tpDistancePct: 8, deepLossPct: -15 };
    case 'SWING':
    default:
      return { slDistancePct: 3, tpDistancePct: 5, deepLossPct: -10 };
  }
}

const DEFAULT_THRESHOLDS = getMonitorThresholds('SWING');

/**
 * Check một position có gần SL/TP không.
 *
 * Phase 8 D-16: accept `thresholds` arg để adapt theo portfolio_type của portfolio chứa position.
 * Backward compat: missing thresholds → SWING default (3%/5%/-10%).
 *
 * @returns {Array<{severity, title, narrative, action_type}>}
 */
function checkPositionAlerts(position, currentPrice, thresholds = DEFAULT_THRESHOLDS) {
  const alerts = [];
  const entry = Number(position.entry_price);
  const sl = Number(position.stop_loss || position.trailing_current_stop || 0);
  const tp = Number(position.take_profit || 0);

  if (!currentPrice || currentPrice <= 0 || entry <= 0) return alerts;

  const pnlPct = ((currentPrice - entry) / entry) * 100;
  const { slDistancePct, tpDistancePct, deepLossPct } = thresholds;

  // Check gần SL (trong slDistancePct)
  if (sl > 0) {
    const slDistance = ((currentPrice - sl) / currentPrice) * 100;
    if (slDistance <= slDistancePct && slDistance > 0) {
      alerts.push({
        position_id: position.id,
        symbol: position.symbol,
        // HIGH severity khi đã rất gần SL (< 1/3 ngưỡng) — vẫn cảnh báo sớm cho user
        severity: slDistance <= slDistancePct / 3 ? 'HIGH' : 'MEDIUM',
        title: `${position.symbol} gần chạm Stop Loss`,
        narrative: `Giá hiện tại ${(currentPrice/PRICE_SCALE).toFixed(2)} chỉ còn cách SL ${(sl/PRICE_SCALE).toFixed(2)} khoảng ${slDistance.toFixed(1)}%. P&L hiện tại: ${pnlPct.toFixed(2)}%`,
        action_type: 'TIGHTEN_SL',
      });
    } else if (slDistance <= 0) {
      // Giá đã chạm hoặc thủng SL: app không tự bán, nên người dùng phải được báo.
      alerts.push({
        position_id: position.id,
        symbol: position.symbol,
        severity: 'HIGH',
        title: `${position.symbol} đã chạm Stop Loss`,
        narrative: `Giá hiện tại ${(currentPrice/PRICE_SCALE).toFixed(2)} đã xuống tới hoặc dưới SL ${(sl/PRICE_SCALE).toFixed(2)}. P&L hiện tại: ${pnlPct.toFixed(2)}%. App không tự đặt lệnh bán, bạn cần xử lý trên công ty chứng khoán.`,
        action_type: 'EXIT',
      });
    }
  }

  // Check gần TP (trong tpDistancePct)
  if (tp > 0 && currentPrice < tp) {
    const tpDistance = ((tp - currentPrice) / currentPrice) * 100;
    if (tpDistance <= tpDistancePct) {
      alerts.push({
        position_id: position.id,
        symbol: position.symbol,
        severity: 'LOW',
        title: `${position.symbol} gần chạm Take Profit`,
        narrative: `Giá hiện tại ${(currentPrice/PRICE_SCALE).toFixed(2)} chỉ còn cách TP ${(tp/PRICE_SCALE).toFixed(2)} khoảng ${tpDistance.toFixed(1)}%. Cân nhắc chốt một phần lợi nhuận.`,
        action_type: 'TAKE_PARTIAL',
      });
    }
  }

  // Check lỗ nặng (vượt deepLossPct — giá trị âm)
  if (pnlPct < deepLossPct) {
    alerts.push({
      position_id: position.id,
      symbol: position.symbol,
      severity: 'HIGH',
      title: `${position.symbol} đang lỗ ${Math.abs(pnlPct).toFixed(1)}%`,
      narrative: `Vị thế đang lỗ nặng. Entry: ${(entry/PRICE_SCALE).toFixed(2)}, Hiện tại: ${(currentPrice/PRICE_SCALE).toFixed(2)}. Cân nhắc cắt lỗ hoặc điều chỉnh SL.`,
      action_type: 'EXIT',
    });
  }

  return alerts;
}

/**
 * Check sector concentration cho portfolio.
 */
function checkSectorConcentration(positions, prices) {
  const alerts = [];
  const sectorValues = {};
  let totalValue = 0;

  for (const p of positions) {
    const price = prices[p.symbol] || Number(p.entry_price);
    const value = price * Number(p.quantity);
    const sector = getSector(p.symbol);
    sectorValues[sector] = (sectorValues[sector] || 0) + value;
    totalValue += value;
  }

  if (totalValue <= 0) return alerts;

  for (const [sector, value] of Object.entries(sectorValues)) {
    const pct = (value / totalValue) * 100;
    if (pct > 40) {
      alerts.push({
        symbol: null,
        severity: 'HIGH',
        title: `Ngành ${SECTOR_LABELS[sector] || sector} quá tập trung`,
        narrative: `Ngành ${SECTOR_LABELS[sector] || sector} chiếm ${pct.toFixed(1)}% danh mục (> 40%). Nên cân nhắc giảm tỷ trọng để phân tán rủi ro.`,
        action_type: 'REBALANCE',
      });
    } else if (pct > 30) {
      alerts.push({
        symbol: null,
        severity: 'MEDIUM',
        title: `Ngành ${SECTOR_LABELS[sector] || sector} tập trung cao`,
        narrative: `Ngành ${SECTOR_LABELS[sector] || sector} chiếm ${pct.toFixed(1)}% danh mục (> 30%). Theo dõi và cân nhắc đa dạng hóa.`,
        action_type: 'INFO',
      });
    }
  }

  return alerts;
}

/**
 * Rà soát một portfolio.
 *
 * Phase 8 D-16: read `portfolio.portfolio_type` (available via existing SELECT *)
 * → derive thresholds + prepend label cho non-SWING alerts.
 *
 * Phase 9 PHS-11: portfolioType param passed explicitly (avoids re-deriving from DB row).
 */
async function reviewPortfolio(portfolio, filterType) {
  const portfolioId = portfolio.id;
  // Phase 8 D-16: derive type-aware thresholds (default SWING)
  const portfolioType = filterType || (isValidPortfolioType(portfolio.portfolio_type)
    ? portfolio.portfolio_type
    : 'SWING');
  const thresholds = getMonitorThresholds(portfolioType);
  const preset = getPreset(portfolioType);
  // Prepend [label] cho non-SWING để user thấy ngay context — SWING giữ behavior cũ
  const typeLabel = portfolioType !== 'SWING' ? `[${preset.label}] ` : '';

  console.log(`[aiMonitorWorker][${portfolioType}] Reviewing portfolio ${portfolioId}`);

  // Get open positions
  const posRes = await query(
    `SELECT * FROM financial.positions
     WHERE portfolio_id = $1 AND status = 'OPEN' AND context = 'REAL'`,
    [portfolioId]
  );
  const positions = posRes.rows;

  if (positions.length === 0) {
    console.log(`[aiMonitorWorker][${portfolioType}] No open positions for ${portfolioId}`);
    return { alerts: 0 };
  }

  // Fetch current prices
  const symbols = [...new Set(positions.map(p => p.symbol))];
  const prices = {};

  await Promise.all(symbols.map(async (sym) => {
    try {
      const data = await getMarketData(sym);
      const price = data?.lastPrice || data?.close || data?.price;
      // getMarketData trả VND đầy đủ (VCB = 45400), cùng đơn vị với entry_price/stop_loss.
      if (price) prices[sym] = Number(price);
    } catch (e) {
      console.warn(`[aiMonitorWorker][${portfolioType}] Failed to get price for ${sym}:`, e.message);
    }
  }));

  // Generate alerts
  const allAlerts = [];

  // Position-level alerts (Phase 8 D-16: pass type-aware thresholds + label)
  for (const pos of positions) {
    const currentPrice = prices[pos.symbol];
    const posAlerts = checkPositionAlerts(pos, currentPrice, thresholds);
    // Prefix [label] vào title cho non-SWING — user thấy context của portfolio
    if (typeLabel) {
      posAlerts.forEach((a) => { a.title = typeLabel + a.title; });
    }
    allAlerts.push(...posAlerts.map(a => ({ ...a, portfolio_id: portfolioId })));
  }

  // Portfolio-level alerts (sector concentration) — không adapt theo type
  const sectorAlerts = checkSectorConcentration(positions, prices);
  allAlerts.push(...sectorAlerts.map(a => ({ ...a, portfolio_id: portfolioId, position_id: null })));

  // Insert alerts (avoid duplicates - don't create same alert within 1 hour)
  // PHS-11: dedupe key includes portfolio_type to prevent stale suppression after type change
  let insertedCount = 0;
  for (const alert of allAlerts) {
    // Check for recent duplicate using portfolio_type-aware title
    const dupCheck = await query(
      `SELECT id FROM financial.ai_alerts
       WHERE portfolio_id = $1
         AND title = $2
         AND created_at > NOW() - INTERVAL '1 hour'
         AND dismissed_at IS NULL
       LIMIT 1`,
      [alert.portfolio_id, alert.title]
    );

    if (dupCheck.rows.length === 0) {
      await query(
        `INSERT INTO financial.ai_alerts
         (portfolio_id, position_id, severity, symbol, title, narrative, action_type)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [alert.portfolio_id, alert.position_id || null, alert.severity, alert.symbol || null,
         alert.title, alert.narrative, alert.action_type || null]
      );
      insertedCount++;
    }
  }

  console.log(`[aiMonitorWorker][${portfolioType}] Portfolio ${portfolioId}: ${allAlerts.length} alerts generated, ${insertedCount} new`);
  return { alerts: insertedCount };
}

/**
 * Main worker function — filters portfolios by portfolio_type and reviews them.
 *
 * Phase 9 PHS-11: accepts filterType to run per-type cron schedules independently.
 *
 * @param {string} filterType - 'SWING' | 'DAY_TRADE' | 'LONG_TERM'
 */
export async function runMonitorCheck(filterType = 'SWING') {
  const start = Date.now();
  console.log(`[aiMonitorWorker][${filterType}] Starting monitor check at ${new Date().toISOString()}`);

  // Check per-type circuit breaker (PHS-11)
  if (isCircuitOpen(filterType)) {
    console.log(`[aiMonitorWorker][${filterType}] Circuit open, skipping`);
    return;
  }

  try {
    // PHS-11: Filter portfolios by portfolio_type — DAY_TRADE cron only reviews DAY_TRADE, etc.
    const duePortfolios = await query(
      `SELECT * FROM financial.portfolios
       WHERE ai_monitor_enabled = true
         AND portfolio_type = $1
         AND (ai_monitor_next_run IS NULL OR ai_monitor_next_run <= NOW())`,
      [filterType]
    );

    if (duePortfolios.rows.length === 0) {
      console.log(`[aiMonitorWorker][${filterType}] No portfolios due for review`);
      // Still a clean run — reset circuit breaker failures
      recordSuccess(filterType);
      return;
    }

    console.log(`[aiMonitorWorker][${filterType}] Found ${duePortfolios.rows.length} portfolios due for review`);

    for (const portfolio of duePortfolios.rows) {
      try {
        await reviewPortfolio(portfolio, filterType);

        // Update next run time
        const freq = portfolio.ai_monitor_frequency_min || 30;
        await query(
          `UPDATE financial.portfolios
           SET ai_monitor_last_run = NOW(),
               ai_monitor_next_run = NOW() + INTERVAL '${freq} minutes'
           WHERE id = $1`,
          [portfolio.id]
        );
      } catch (err) {
        console.error(`[aiMonitorWorker][${filterType}] Error reviewing portfolio ${portfolio.id}:`, err.message);
      }
    }

    // Record success — reset per-type circuit breaker
    recordSuccess(filterType);

    const durationMs = Date.now() - start;
    console.log(`[aiMonitorWorker][${filterType}] Completed in ${durationMs}ms`);
  } catch (err) {
    console.error(`[aiMonitorWorker][${filterType}] Worker error:`, err.message);
    recordFailure(filterType);
  }
}

/**
 * Start the AI Monitor worker.
 *
 * Phase 9 PHS-11: registers 3 independent cron schedules per portfolio type.
 * SWING keeps backward-compat cadence (AI_REVIEW_CRON env var).
 */
export function startAiMonitorWorker() {
  console.log('[aiMonitorWorker] Starting with schedules:');
  console.log(`  SWING:     ${SWING_CRON}`);
  console.log(`  DAY_TRADE: ${DAY_TRADE_CRON}`);
  console.log(`  LONG_TERM: ${LONG_TERM_CRON}`);

  cron.schedule(SWING_CRON, () => {
    runMonitorCheck('SWING').catch(err =>
      console.error('[aiMonitorWorker][SWING] Unhandled error:', err.message)
    );
  }, VN_TZ);

  cron.schedule(DAY_TRADE_CRON, () => {
    runMonitorCheck('DAY_TRADE').catch(err =>
      console.error('[aiMonitorWorker][DAY_TRADE] Unhandled error:', err.message)
    );
  }, VN_TZ);

  cron.schedule(LONG_TERM_CRON, () => {
    runMonitorCheck('LONG_TERM').catch(err =>
      console.error('[aiMonitorWorker][LONG_TERM] Unhandled error:', err.message)
    );
  }, VN_TZ);

  console.log('[aiMonitorWorker] All 3 schedules registered (SWING / DAY_TRADE / LONG_TERM)');

  // Run SWING immediately on start (backward compat with Phase 6)
  runMonitorCheck('SWING');
}

export default { startAiMonitorWorker };
