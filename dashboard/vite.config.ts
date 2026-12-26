import react from '@vitejs/plugin-react'
import { execSync } from 'node:child_process'
import { defineConfig } from 'vite'

const API_TARGET = process.env.VNEDGE_API ?? 'http://localhost:8787'

/** The commit the dashboard was built from; 'unknown' where git is not available. */
function commit() {
  try {
    return execSync('git rev-parse --short=8 HEAD', { stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .trim()
  } catch {
    return 'unknown'
  }
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  define: {
    __BUILD_COMMIT__: JSON.stringify(process.env.VNEDGE_BUILD ?? commit()),
    __BUILD_AT__: JSON.stringify(Date.now()),
  },
  server: {
    port: 5173,
    strictPort: false,
    proxy: {
      // SSE (`/api/events`) streams through this proxy as well: http-proxy keeps
      // the connection open and does not buffer text/event-stream responses.
      '/api': { target: API_TARGET, changeOrigin: true },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
    chunkSizeWarningLimit: 4000,
  },
})
