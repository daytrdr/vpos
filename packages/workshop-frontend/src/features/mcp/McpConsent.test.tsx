// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { AuthenticatedApi } from '@gadgets/workshop-shared/api'
import { registerMcpClient } from '@gadgets/workshop-shared/mcp-oauth'
import { McpConsent } from './McpConsent'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
const container = document.createElement('div')
const redirect = 'https://app.example/cb'
const registration = registerMcpClient({ client_name: 'Example', redirect_uris: [redirect] })!

afterEach(() => {
  act(() => root.unmount())
  window.history.replaceState({}, '', '/')
})

const render = async (uri = redirect) => {
  const query = new URLSearchParams({
    client_id: registration.client_id, redirect_uri: uri, response_type: 'code',
    code_challenge_method: 'S256', code_challenge: 'a'.repeat(43),
  })
  window.history.replaceState({}, '', `/oauth/authorize?${query}`)
  const authorizeMcp = vi.fn<AuthenticatedApi['authorizeMcp']>(async () => redirect + '?result')
  const api = { authorizeMcp, whoami: async () => ({ type: 'user' as const, name: 'Alice', id: 'alice' }) }
  const onRedirect = vi.fn<(url: string) => void>()
  root = createRoot(container)
  await act(async () => { root.render(<McpConsent api={api} onRedirect={onRedirect} />) })
  return { authorizeMcp, onRedirect }
}

it.each(['Allow', 'Cancel'])('waits for %s and follows only the server’s response', async decision => {
  const { authorizeMcp, onRedirect } = await render()
  expect(container.textContent).toContain('Alice (alice)')
  expect(container.textContent).toContain('Example')
  expect(container.textContent).toContain('unverified')
  expect(container.textContent).toContain('app.example')
  expect(authorizeMcp).not.toHaveBeenCalled()
  const button = [...container.querySelectorAll('button')].find(item => item.textContent === decision)
  await act(async () => { button!.click() })
  expect(authorizeMcp).toHaveBeenCalledWith(window.location.search, decision === 'Allow')
  expect(onRedirect).toHaveBeenCalledWith(redirect + '?result')
})

it('does not offer either redirect for an unregistered callback', async () => {
  const { authorizeMcp, onRedirect } = await render('https://attacker.example/cb')
  expect(container.querySelector('[role=alert]')?.textContent).toContain('invalid')
  expect(container.querySelector('button')).toBeNull()
  expect(authorizeMcp).not.toHaveBeenCalled()
  expect(onRedirect).not.toHaveBeenCalled()
})
