// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

// What the sign-in and sign-up pages call a provider's button: the site, when that button is the
// only way in.

import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RpcStub } from 'capnweb'
import type { AuthVendorInfo, PublicApi, ServerConfig } from '@gadgets/workshop-shared/api'
import { ServerConfigContext } from './ServerConfigContext'
import LoginPage from './LoginPage'
import SignupPage from './SignupPage'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// The pages link to each other beside the password form; no router is mounted here.
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}))

const CLERK: AuthVendorInfo = { vendorId: 'clerk', displayName: 'Clerk' }
const GITHUB: AuthVendorInfo = { vendorId: 'github', displayName: 'GitHub' }
const rpcStub = {} as RpcStub<PublicApi>

describe.each([
  { name: 'LoginPage', Page: LoginPage },
  { name: 'SignupPage', Page: SignupPage },
])('$name', ({ Page }) => {
  let root: Root | undefined
  let container: HTMLDivElement | undefined

  afterEach(() => {
    act(() => root?.unmount())
    container?.remove()
  })

  /** The labels of the page's provider buttons, under the given deployment config. */
  function providerButtons(config: Partial<ServerConfig>) {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    const value = { siteName: 'Acme', signupsEnabled: true, ...config } as ServerConfig
    act(() => root!.render(
      <ServerConfigContext.Provider value={value}>
        <Page rpcStub={rpcStub} />
      </ServerConfigContext.Provider>,
    ))
    return [...container.querySelectorAll('button')]
      .map((button) => button.textContent)
      .filter((label) => /^(Sign in to|Continue with) /.test(label ?? ''))
  }

  it('names the site on a provider button that is the only way in', () => {
    expect(providerButtons({ authVendors: [CLERK], passwordAuthEnabled: false }))
      .toEqual(['Sign in to Acme'])
  })

  it('names the provider beside the password form', () => {
    expect(providerButtons({ authVendors: [CLERK], passwordAuthEnabled: true }))
      .toEqual(['Continue with Clerk'])
  })

  it('names each provider when there are several', () => {
    expect(providerButtons({ authVendors: [CLERK, GITHUB], passwordAuthEnabled: false }))
      .toEqual(['Continue with Clerk', 'Continue with GitHub'])
  })
})
