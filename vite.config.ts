import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig, type Plugin } from 'vite'

const __dirname = dirname(fileURLToPath(import.meta.url))
const { version } = JSON.parse(readFileSync(resolve(__dirname, 'package.json'), 'utf-8')) as {
  version: string
}

// Dev-only: stop the server once the browser tab/window is closed (used by launch.bat).
// The page beacons "bye" on close; a reload re-pings within the grace period and cancels it.
// A slow heartbeat covers browser crashes/kills.
function autoShutdown(): Plugin {
  const GRACE_MS = 5000
  const STALE_MS = 3 * 60 * 1000
  const NO_CLIENT_MS = 2 * 60 * 1000
  return {
    name: 'litho-auto-shutdown',
    apply: 'serve',
    configureServer(server) {
      let lastPing = Date.now()
      let seen = false
      let byeTimer: NodeJS.Timeout | undefined
      const quit = () => {
        setTimeout(() => process.exit(0), 1500).unref()
        void server.close().finally(() => process.exit(0))
      }
      server.middlewares.use('/LithoLab/__litho/ping', (req, res) => {
        lastPing = Date.now()
        seen = true
        if (req.url?.includes('bye')) {
          clearTimeout(byeTimer)
          byeTimer = setTimeout(quit, GRACE_MS)
        } else {
          clearTimeout(byeTimer)
        }
        res.statusCode = 204
        res.end()
      })
      setInterval(() => {
        const idle = Date.now() - lastPing
        if (idle > (seen ? STALE_MS : NO_CLIENT_MS)) quit()
      }, 15000).unref()
    },
    transformIndexHtml() {
      return [
        {
          tag: 'script',
          injectTo: 'body',
          children: `(()=>{const u='/LithoLab/__litho/ping';const p=()=>fetch(u,{keepalive:true}).catch(()=>{});p();setInterval(p,20000);addEventListener('pagehide',()=>navigator.sendBeacon(u+'?bye'));})();`,
        },
      ]
    },
  }
}

export default defineConfig({
  plugins: [autoShutdown()],
  base: '/LithoLab/',
  define: {
    __APP_VERSION__: JSON.stringify(version),
  },
})
