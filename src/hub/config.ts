// Config comes from env with these defaults only (alpha trap: a Dockerfile ENV silently beat .env).
export const config = () => ({
  port: Number(process.env.PORT || 3060),
  bind: process.env.BIND || '127.0.0.1',
  dataDir: process.env.DATA_DIR || './data',
});
