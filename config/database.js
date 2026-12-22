import { AsyncLocalStorage } from 'node:async_hooks';
import pkg from 'pg';
const { Pool } = pkg;
import dotenv from 'dotenv';

dotenv.config();

// PostgreSQL connection pool – tăng timeout và bật keepAlive để tránh "Connection terminated due to connection timeout"
const pool = new Pool({
  host: process.env.DB_HOST,
  port: process.env.DB_PORT || 5432,
  database: process.env.DB_NAME,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  min: parseInt(process.env.DB_POOL_MIN) || 2,
  max: parseInt(process.env.DB_POOL_MAX) || 10,
  idleTimeoutMillis: parseInt(process.env.DB_IDLE_TIMEOUT_MS) || 60000,
  connectionTimeoutMillis: parseInt(process.env.DB_CONNECT_TIMEOUT_MS) || 30000,
  statement_timeout: parseInt(process.env.DB_STATEMENT_TIMEOUT_MS) || 30000,
  keepAlive: true,
  keepAliveInitialDelayMillis: 10000
});

// Validate and set default schema
const SAFE_SCHEMA = /^[a-z_][a-z0-9_]{0,62}$/;
const dbSchema = process.env.DB_SCHEMA || 'financial';
if (!SAFE_SCHEMA.test(dbSchema)) {
  console.error(`FATAL: Invalid DB_SCHEMA: "${dbSchema}". Must be a valid PostgreSQL identifier.`);
  process.exit(1);
}

pool.on('connect', (client) => {
  client.query(`SET search_path TO ${dbSchema}, public`).catch(err => {
    console.error('Failed to set search_path:', err.message);
  });
});

// Error handler – chỉ log, không thoát process (pool sẽ loại client lỗi và tạo kết nối mới khi cần)
pool.on('error', (err) => {
  console.error('PostgreSQL pool error (idle client):', err.message);
});

// Test connection
export async function testConnection() {
  try {
    const client = await pool.connect();
    const result = await client.query('SELECT NOW() as now, current_schema() as schema');
    console.log('Database connected successfully');
    console.log(`   Time: ${result.rows[0].now}`);
    console.log(`   Schema: ${result.rows[0].schema}`);
    client.release();
    return true;
  } catch (err) {
    console.error('Database connection failed:', err.message);
    return false;
  }
}

// Query helper – retry 1 lần khi lỗi connection timeout / terminated (pool sẽ lấy connection mới)
const isConnectionError = (err) =>
  err?.message?.includes('connection timeout') ||
  err?.message?.includes('Connection terminated') ||
  err?.message?.includes('connection refused') ||
  err?.code === 'ECONNRESET' ||
  err?.code === 'ETIMEDOUT';

// Giao dịch đang mở của luồng hiện tại. Nhờ vậy query() và transaction() gọi bên trong
// một transaction() sẽ dùng chung giao dịch đó, thay vì mở kết nối riêng và commit riêng.
const txStorage = new AsyncLocalStorage();

function currentTxClient() {
  const store = txStorage.getStore();
  return store?.active ? store.client : null;
}

export async function query(text, params) {
  const txClient = currentTxClient();
  // Trong giao dịch: không retry (giao dịch đã hỏng thì phải rollback cả cụm).
  if (txClient) return txClient.query(text, params);

  const start = Date.now();
  try {
    const result = await pool.query(text, params);
    const duration = Date.now() - start;
    if (process.env.LOG_LEVEL === 'debug') {
      console.log('Executed query', { text, duration, rows: result.rowCount });
    }
    return result;
  } catch (error) {
    if (isConnectionError(error)) {
      try {
        const result = await pool.query(text, params);
        if (process.env.LOG_LEVEL === 'debug') {
          console.log('Executed query (retry)', { duration: Date.now() - start, rows: result.rowCount });
        }
        return result;
      } catch (retryErr) {
        console.error('Database query error (after retry):', retryErr.message);
        throw retryErr;
      }
    }
    console.error('Database query error:', error.message);
    throw error;
  }
}

// Transaction helper – lồng nhau thì nhập vào giao dịch ngoài cùng (commit/rollback một lần)
export async function transaction(callback) {
  const outer = currentTxClient();
  if (outer) return callback(outer);

  const client = await pool.connect();
  const store = { client, active: true };
  try {
    await client.query('BEGIN');
    const result = await txStorage.run(store, () => callback(client));
    store.active = false;
    await client.query('COMMIT');
    return result;
  } catch (error) {
    store.active = false;
    await client.query('ROLLBACK').catch((rollbackErr) => {
      console.error('Rollback failed:', rollbackErr.message);
    });
    throw error;
  } finally {
    client.release();
  }
}

// Get client from pool (for complex operations)
export async function getClient() {
  return await pool.connect();
}

export default pool;
