/**
 * AI Monitor Worker — Rà soát danh mục định kỳ, tạo cảnh báo.
 *
 * Chạy mỗi phút, check portfolios có ai_monitor_enabled = true và next_run_at <= NOW.
 * Với mỗi portfolio đến hạn:
 *   1. Lấy open positions
 *   2. Lấy giá hiện tại từ market
 *   3. Check các điều kiện: gần SL, gần TP, sector concentration
 *   4. Tạo alerts nếu cần
 *   5. Update last_run_at, next_run_at
 */

import cron from 'node-cron';
import { query } from '../config/database.js';
import { getMarketData } from '../services/shared/marketPriceService.js';
import { getSector, SECTOR_LABELS } from '../services/ai/sectorClassification.js';
import { getPreset, isValidPortfolioType } from '../services/portfolio/portfolioPresets.js';

const PRICE_SCALE = 1000; // VND scale factor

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
  const qty = Number(position.quantity);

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
 */
async function reviewPortfolio(portfolio) {
  const portfolioId = portfolio.id;
  // Phase 8 D-16: derive type-aware thresholds (default SWING)
  const portfolioType = isValidPortfolioType(portfolio.portfolio_type)
    ? portfolio.portfolio_type
    : 'SWING';
  const thresholds = getMonitorThresholds(portfolioType);
  const preset = getPreset(portfolioType);
  // Prepend [label] cho non-SWING để user thấy ngay context — SWING giữ behavior cũ
  const typeLabel = portfolioType !== 'SWING' ? `[${preset.label}] ` : '';

  console.log(`[AI Monitor] Reviewing portfolio ${portfolioId} (type=${portfolioType})`);

  // Get open positions
  const posRes = await query(
    `SELECT * FROM financial.positions
     WHERE portfolio_id = $1 AND status = 'OPEN' AND context = 'REAL'`,
    [portfolioId]
  );
  const positions = posRes.rows;

  if (positions.length === 0) {
    console.log(`[AI Monitor] No open positions for ${portfolioId}`);
    return { alerts: 0 };
  }

  // Fetch current prices
  const symbols = [...new Set(positions.map(p => p.symbol))];
  const prices = {};

  await Promise.all(symbols.map(async (sym) => {
    try {
      const data = await getMarketData(sym);
      const price = data?.lastPrice || data?.close || data?.price;
      if (price) prices[sym] = Number(price) * PRICE_SCALE;
    } catch (e) {
      console.warn(`[AI Monitor] Failed to get price for ${sym}:`, e.message);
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
  let insertedCount = 0;
  for (const alert of allAlerts) {
    // Check for recent duplicate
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

  console.log(`[AI Monitor] Portfolio ${portfolioId}: ${allAlerts.length} alerts generated, ${insertedCount} new`);
  return { alerts: insertedCount };
}

/**
 * Main worker function - chạy bởi cron.
 */
async function runMonitorCheck() {
  try {
    // Find portfolios due for review
    const duePortfolios = await query(
      `SELECT * FROM financial.portfolios
       WHERE ai_monitor_enabled = true
         AND (ai_monitor_next_run IS NULL OR ai_monitor_next_run <= NOW())`
    );

    if (duePortfolios.rows.length === 0) {
      return;
    }

    console.log(`[AI Monitor] Found ${duePortfolios.rows.length} portfolios due for review`);

    for (const portfolio of duePortfolios.rows) {
      try {
        await reviewPortfolio(portfolio);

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
        console.error(`[AI Monitor] Error reviewing portfolio ${portfolio.id}:`, err.message);
      }
    }
  } catch (err) {
    console.error('[AI Monitor] Worker error:', err.message);
  }
}

/**
 * Start the AI Monitor worker.
 */
export function startAiMonitorWorker() {
  // Run every minute
  cron.schedule('* * * * *', runMonitorCheck);
  console.log('🤖 AI Monitor Worker started (every minute)');

  // Run immediately on start
  runMonitorCheck();
}

export default { startAiMonitorWorker };
