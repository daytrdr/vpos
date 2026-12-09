/* eslint-disable react/react-in-jsx-scope */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { ServerConfig } from '@gadgets/workshop-shared/api'
import { ServerConfigContext } from '../ServerConfigContext'
import UserMenu from './UserMenu'
import '../styles.css'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('@tanstack/react-router', () => ({ useNavigate: () => () => undefined }))
vi.mock('../useAvatar', () => ({ useAvatar: () => null }))
vi.mock('../FeatureFlagsContext', () => ({ useUiFeatureFlag: () => ({ enabled: false, loading: false }) }))
vi.mock('../AuthContext', () => ({
  useAuthenticatedApi: () => ({
    authenticatedApi: {}, logout: () => undefined, currentUser: { id: 'ada@example.test', name: 'Ada' }, isAdmin: false,
  }),
}))

let host: HTMLDivElement | undefined, root: Root | undefined
afterEach(async () => { await act(async () => root?.unmount()); host?.remove() })

it('offers the sign-in account page as a menu item that says it opens a new tab', async () => {
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  const config = {
    authVendors: [{ vendorId: 'clerk', displayName: 'Clerk', accountUrl: 'https://accounts.example.test/user' }],
  } as ServerConfig
  act(() => root!.render(
    <ServerConfigContext.Provider value={config}><UserMenu /></ServerConfigContext.Provider>,
  ))

  await act(async () => host!.querySelector<HTMLButtonElement>('button[aria-label="Open profile menu"]')!.click())
  await expect.poll(() => document.querySelector('a[role="menuitem"]')).not.toBeNull()

  const link = document.querySelector<HTMLAnchorElement>('a[role="menuitem"]')!
  expect(link.href).toBe('https://accounts.example.test/user')
  expect(link.target).toBe('_blank')
  expect(link.rel).toBe('noopener noreferrer')
  // The name a screen reader announces carries the notice; the eye gets the icon instead.
  expect(link.textContent).toBe('Manage account (opens in a new tab)')
  const notice = link.querySelector('.sr-only')!.getBoundingClientRect()
  expect(notice.width).toBeLessThanOrEqual(1)
  const icon = link.querySelector('svg')!.getBoundingClientRect()
  const row = link.getBoundingClientRect()
  expect(icon.width).toBeGreaterThan(0)
  expect(row.right - icon.right).toBeLessThan(16)
})
