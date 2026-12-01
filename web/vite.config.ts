import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// The site's official address for canonical links, share previews and the sitemap (deploys pass their own domain).
process.env.VITE_SITE_URL ??= 'https://nashr.restbits.online'

export default defineConfig({
  root: 'web',
  plugins: [react()],
  // keep the browser's Host header, as production does (web and API on one origin): the API refuses writes from other origins
  server: { port: 5173, proxy: Object.fromEntries(['/api', '/mcp', '/oauth', '/.well-known/oauth-authorization-server', '/.well-known/oauth-protected-resource', '/.well-known/openid-configuration']
    .map(p => [p, { target: 'http://localhost:3000', changeOrigin: false }])) },
  build: { outDir: '../dist/web', emptyOutDir: true },
})
