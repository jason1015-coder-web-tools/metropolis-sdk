/**
 * The Vite configuration every Project Metropolis site shares: React, Tailwind
 * and the GitHub Pages base path (`/<repo>/` for a project site, `/` for a
 * user site), which the deploy workflow passes as VITE_BASE_PATH.
 *
 * Plain JavaScript on purpose: Vite loads vite.config.ts through Node, which
 * cannot import TypeScript sources from node_modules, so this entry ships as
 * .mjs with types in src/vite-config.d.ts.
 *
 * A consumer project is a single line:
 *
 *   import { metropolisViteConfig } from 'metropolis-sdk/vite-config'
 *   export default metropolisViteConfig()
 */
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { loadEnv } from 'vite'

/** @type {(overrides?: import('vite').UserConfig) => import('vite').UserConfig} */
export function metropolisViteConfig(overrides = {}) {
  const config = ({ mode }) => {
    const base = loadEnv(mode, '.', 'VITE_BASE_PATH').VITE_BASE_PATH || '/'
    const { plugins: extraPlugins, server, ...rest } = overrides
    return {
      ...rest,
      base,
      plugins: [react(), tailwindcss(), ...(extraPlugins ? [].concat(extraPlugins) : [])],
      server: { port: 5174, strictPort: false, ...server },
    }
  }
  return config
}
