-- ============================================================
-- Migration 017: Intraday OHLCV Materialized Views (Phase 9 — PHS-01)
-- Aggregate financial.ohlcv_1m thành 3 materialized views:
--   ohlcv_5m   = 5-phút bars,  giữ 7 ngày
--   ohlcv_15m  = 15-phút bars, giữ 30 ngày
--   ohlcv_1h   = 1-giờ bars,   giữ 90 ngày
-- Unique index bắt buộc cho REFRESH CONCURRENTLY (không block reader).
-- Refresh job (workers/viewRefreshWorker.js) cron mỗi 5 phút trong giờ giao dịch.
-- ============================================================

-- 1. ohlcv_5m
CREATE MATERIALIZED VIEW IF NOT EXISTS financial.ohlcv_5m AS
SELECT
  symbol,
  exchange,
  date_trunc('hour', timestamp) + INTERVAL '5 min' * floor(EXTRACT(MINUTE FROM timestamp) / 5) AS bucket,
  (array_agg(open ORDER BY timestamp ASC))[1] AS open,
  MAX(high) AS high,
  MIN(low) AS low,
  (array_agg(close ORDER BY timestamp DESC))[1] AS close,
  SUM(volume) AS volume
FROM financial.ohlcv_1m
WHERE timestamp >= NOW() - INTERVAL '7 days'
GROUP BY symbol, exchange, bucket;

CREATE UNIQUE INDEX IF NOT EXISTS idx_ohlcv_5m_pk
  ON financial.ohlcv_5m (symbol, exchange, bucket DESC);

COMMENT ON MATERIALIZED VIEW financial.ohlcv_5m IS
  'Phase 9 PHS-01. 5-min aggregate of ohlcv_1m last 7 days. Refresh CONCURRENTLY every 5min via viewRefreshWorker. Used by DAY_TRADE intraday strategy.';

-- 2. ohlcv_15m
CREATE MATERIALIZED VIEW IF NOT EXISTS financial.ohlcv_15m AS
SELECT
  symbol,
  exchange,
  date_trunc('hour', timestamp) + INTERVAL '15 min' * floor(EXTRACT(MINUTE FROM timestamp) / 15) AS bucket,
  (array_agg(open ORDER BY timestamp ASC))[1] AS open,
  MAX(high) AS high,
  MIN(low) AS low,
  (array_agg(close ORDER BY timestamp DESC))[1] AS close,
  SUM(volume) AS volume
FROM financial.ohlcv_1m
WHERE timestamp >= NOW() - INTERVAL '30 days'
GROUP BY symbol, exchange, bucket;

CREATE UNIQUE INDEX IF NOT EXISTS idx_ohlcv_15m_pk
  ON financial.ohlcv_15m (symbol, exchange, bucket DESC);

COMMENT ON MATERIALIZED VIEW financial.ohlcv_15m IS
  'Phase 9 PHS-01. 15-min aggregate of ohlcv_1m last 30 days. Refresh CONCURRENTLY every 5min via viewRefreshWorker.';

-- 3. ohlcv_1h
CREATE MATERIALIZED VIEW IF NOT EXISTS financial.ohlcv_1h AS
SELECT
  symbol,
  exchange,
  date_trunc('hour', timestamp) AS bucket,
  (array_agg(open ORDER BY timestamp ASC))[1] AS open,
  MAX(high) AS high,
  MIN(low) AS low,
  (array_agg(close ORDER BY timestamp DESC))[1] AS close,
  SUM(volume) AS volume
FROM financial.ohlcv_1m
WHERE timestamp >= NOW() - INTERVAL '90 days'
GROUP BY symbol, exchange, bucket;

CREATE UNIQUE INDEX IF NOT EXISTS idx_ohlcv_1h_pk
  ON financial.ohlcv_1h (symbol, exchange, bucket DESC);

COMMENT ON MATERIALIZED VIEW financial.ohlcv_1h IS
  'Phase 9 PHS-01. 1-hour aggregate of ohlcv_1m last 90 days. Refresh CONCURRENTLY every 5min via viewRefreshWorker.';
