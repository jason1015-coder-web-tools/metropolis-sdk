/**
 * Runtime configuration for a Project Metropolis site.
 *
 * A consumer project needs no configuration at all: the GitHub account is read
 * from the surveyed layout file (`owner <login>`), which the survey workflow
 * writes from the repository owner. Everything below is an optional override,
 * set with Vite environment variables in the consumer project, e.g. in a
 * `.env` file or the deploy workflow:
 *
 *   VITE_CITY_OWNER         GitHub account/organisation the city belongs to
 *   VITE_CITY_TITLE         <title> text (defaults to a title built from the owner)
 *   VITE_CITY_DESCRIPTION   meta description
 *   VITE_CITY_LAYOUT_FILE   layout file name under the site base (default city-layout.txt)
 */

const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {}

function text(name: string): string {
  const value = env[name]
  return typeof value === 'string' ? value.trim() : ''
}

export const config = {
  /** Override for the GitHub owner; empty means "read it from the layout file". */
  owner: text('VITE_CITY_OWNER'),
  title: text('VITE_CITY_TITLE'),
  description: text('VITE_CITY_DESCRIPTION'),
  layoutFile: text('VITE_CITY_LAYOUT_FILE') || 'city-layout.txt',
} as const

export type MetropolisConfig = typeof config
