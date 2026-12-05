import type { UserConfig } from 'vite'

/**
 * The Vite configuration every Project Metropolis site shares: React, Tailwind
 * and the GitHub Pages base path (`/<repo>/` for a project site, `/` for a
 * user site), which the deploy workflow passes as VITE_BASE_PATH.
 */
export declare function metropolisViteConfig(overrides?: UserConfig): UserConfig
