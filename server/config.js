import path from 'node:path';

/** Reads settings from environment variables (see .env.example). */
export function loadConfig(env = process.env) {
  const dataDir = path.resolve(env.DATA_DIR || 'data');
  return {
    port: Number(env.PORT ?? 3000),
    host: env.HOST || '0.0.0.0',
    dataDir,
    dbFile: env.DB_FILE || path.join(dataDir, 'disasterevac.db'),
    uploadDir: path.join(dataDir, 'uploads'),
    publicDir: path.resolve(env.PUBLIC_DIR || new URL('../public', import.meta.url).pathname),
    hotline: env.HOTLINE || '911',
    // Key for responder/dispatcher endpoints. If empty, one is generated on
    // first start, stored in the database and printed to the console.
    dispatchKey: env.DISPATCH_API_KEY || '',
    maxPhotoBytes: Math.round(Number(env.MAX_PHOTO_MB || 10) * 1048576),
    defaultCenter: {
      lat: Number(env.DEFAULT_LAT || 10.3157),
      lng: Number(env.DEFAULT_LNG || 123.8854),
    },
    tileUrl: env.TILE_URL || 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    tileAttribution: env.TILE_ATTRIBUTION || '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    trustProxy: env.TRUST_PROXY === '1',
    corsOrigin: env.CORS_ORIGIN || '',
    rateLimit: {
      windowMs: Number(env.RATE_LIMIT_WINDOW_MIN || 10) * 60 * 1000,
      max: Number(env.RATE_LIMIT_MAX || 20),
    },
    log: env.LOG !== '0',
  };
}
