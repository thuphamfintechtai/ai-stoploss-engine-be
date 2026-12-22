/**
 * View Refresh Worker — Làm mới materialized views OHLCV định kỳ.
 *
 * Phase 9 PHS-01 (Gap Closure Plan 12):
 *   Materialized views financial.ohlcv_5m, ohlcv_15m, ohlcv_1h được tạo bởi migration 017
 *   nhưng không tự động refresh — getIntradayOHLCV trả về mảng rỗng nếu không có worker này.
 *
 * Schedule: every 5 minutes during VN trading hours (9:00–15:59, Mon–Fri).
 * Uses REFRESH MATERIALIZED VIEW CONCURRENTLY (non-blocking) với fallback nếu unique index thiếu.
 */

import cron from 'node-cron';
import { query } from '../config/database.js';

// Cron: every 5 minutes, 9:00-15:59, Mon-Fri (VN trading hours)
const VIEW_REFRESH_CRON = process.env.VIEW_REFRESH_CRON || '*/5 9-15 * * 1-5';

// The 3 materialized views created by migration 017
const VIEWS = [
  'financial.ohlcv_5m',
  'financial.ohlcv_15m',
  'financial.ohlcv_1h',
];

/**
 * Refresh all 3 OHLCV materialized views.
 * Uses CONCURRENTLY for non-blocking reads during refresh.
 * Falls back to non-concurrent if unique index missing (error code 55000).
 */
async function refreshViews() {
  const start = Date.now();
  console.log(`[ViewRefresh] Starting refresh at ${new Date().toISOString()}`);

  for (const view of VIEWS) {
    try {
      const viewStart = Date.now();
      await query(`REFRESH MATERIALIZED VIEW CONCURRENTLY ${view}`);
      console.log(`[ViewRefresh] ${view} refreshed in ${Date.now() - viewStart}ms`);
    } catch (err) {
      // CONCURRENTLY requires UNIQUE INDEX — if index missing, fall back to non-concurrent
      if (err.code === '55000') {
        console.warn(`[ViewRefresh] ${view} missing unique index, using non-concurrent refresh`);
        try {
          await query(`REFRESH MATERIALIZED VIEW ${view}`);
          console.log(`[ViewRefresh] ${view} refreshed (non-concurrent)`);
        } catch (fallbackErr) {
          console.error(`[ViewRefresh] ${view} refresh failed:`, fallbackErr.message);
        }
      } else {
        console.error(`[ViewRefresh] ${view} refresh failed:`, err.message);
      }
    }
  }

  console.log(`[ViewRefresh] Completed in ${Date.now() - start}ms`);
}

/**
 * Start the View Refresh Worker.
 * Registers cron schedule and runs immediate warmup refresh on startup.
 *
 * Immediate warmup ensures views are fresh before first DAY_TRADE AI request
 * (avoids cold-start empty OHLCV arrays on first suggestSLTP call after server restart).
 */
export function startViewRefreshWorker() {
  console.log(`[ViewRefresh] Starting with schedule: ${VIEW_REFRESH_CRON}`);
  console.log(`[ViewRefresh] Views to refresh: ${VIEWS.join(', ')}`);

  cron.schedule(VIEW_REFRESH_CRON, () => {
    refreshViews().catch(err =>
      console.error('[ViewRefresh] Unhandled error:', err.message)
    );
  }, { timezone: 'Asia/Ho_Chi_Minh' });

  // Immediate warmup refresh on startup — ensures views are populated before traffic
  console.log('[ViewRefresh] Running immediate warmup refresh...');
  refreshViews().catch(err =>
    console.error('[ViewRefresh] Warmup refresh failed:', err.message)
  );
}

export default { startViewRefreshWorker };
