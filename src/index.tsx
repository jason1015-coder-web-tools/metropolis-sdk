import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'

import { App } from './App'
import './styles.css'

export { App } from './App'
export { config, type MetropolisConfig } from './config'
export {
  fileUrl,
  languageFor,
  loadCityLayout,
  parseCityLayout,
  repoFullName,
  repoOwner,
  repositoryUrl,
  webRepoUrl,
  type CityFile,
  type CityLayout,
  type DistrictData,
  type RepoSummary,
} from './lib/cityData'

/**
 * Mount the metropolis into a DOM element. A consumer project only needs:
 *
 *   import { mountMetropolis } from 'metropolis-sdk'
 *   mountMetropolis(document.getElementById('root')!)
 */
export function mountMetropolis(element: HTMLElement) {
  createRoot(element).render(
    <StrictMode>
      <App />
    </StrictMode>,
  )
  return element
}
