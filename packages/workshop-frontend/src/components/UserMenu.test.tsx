// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

// The user menu's links to the account pages of the deployment's sign-in vendors.

import { act, type ComponentProps, type ReactElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AuthVendorInfo, ServerConfig } from '@gadgets/workshop-shared/api'
import { ServerConfigContext } from '../ServerConfigContext'
import UserMenu from './UserMenu'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('@cloudflare/kumo', () => ({
  DropdownMenu: Object.assign(({ children }: { children: ReactNode }) => <div>{children}</div>, {
    Trigger: ({ render }: { render: ReactElement }) => render,
    Content: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    Item: ({ children }: { children: ReactNode }) => <button type="button">{children}</button>,
    LinkItem: ({ children, className: _className, ...props }: ComponentProps<'a'>) => <a {...props}>{children}</a>,
    Separator: () => <hr />,
  }),
}))

vi.mock('@tanstack/react-router', () => ({ useNavigate: () => () => undefined }))
vi.mock('../useAvatar', () => ({ useAvatar: () => null }))
vi.mock('../AuthContext', () => ({
  useAuthenticatedApi: () => ({
    authenticatedApi: {}, logout: () => undefined, currentUser: { id: 'ada@example.test', name: 'Ada' }, isAdmin: false,
  }),
}))

const CLERK: AuthVendorInfo = {
  vendorId: 'clerk', displayName: 'Clerk', accountUrl: 'https://accounts.example.test/user',
}
const GITHUB: AuthVendorInfo = { vendorId: 'github', displayName: 'GitHub' }

describe('UserMenu', () => {
  let root: Root | undefined
  let container: HTMLDivElement | undefined

  afterEach(() => {
    act(() => root?.unmount())
    container?.remove()
  })

  /** The menu's links out of the Workshop, under a deployment with these sign-in vendors. */
  function accountLinks(authVendors: AuthVendorInfo[]) {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    act(() => root!.render(
      <ServerConfigContext.Provider value={{ authVendors } as ServerConfig}>
        <UserMenu />
      </ServerConfigContext.Provider>,
    ))
    return [...container.querySelectorAll('a')]
  }

  it('links to the account page of a vendor that signs users in, by name and in a new tab', () => {
    const [link, ...others] = accountLinks([CLERK, GITHUB])
    expect(others).toEqual([])
    expect(link.textContent).toBe('Manage Clerk account (opens in a new tab)')
    expect(link.href).toBe('https://accounts.example.test/user')
    expect(link.target).toBe('_blank')
    expect(link.rel).toBe('noopener noreferrer')
  })

  it('names the vendor even when it is the only way in, since an older session may not be its', () => {
    expect(accountLinks([CLERK]).map((link) => link.textContent))
      .toEqual(['Manage Clerk account (opens in a new tab)'])
  })

  it('links to each vendor that has an account page', () => {
    const gitlab = { vendorId: 'gitlab', displayName: 'GitLab', accountUrl: 'https://gitlab.example.test/-/profile' }
    expect(accountLinks([CLERK, gitlab]).map((link) => link.textContent))
      .toEqual(['Manage Clerk account (opens in a new tab)', 'Manage GitLab account (opens in a new tab)'])
  })

  it.each([
    ['no sign-in vendor has an account page', [GITHUB]],
    ['no vendor signs users in', []],
  ])('offers no link when %s', (_name, vendors) => {
    expect(accountLinks(vendors)).toEqual([])
  })
})
