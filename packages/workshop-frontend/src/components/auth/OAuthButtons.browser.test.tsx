/* eslint-disable react/react-in-jsx-scope */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it } from 'vitest'
import type { RpcStub } from 'capnweb'
import type { PublicApi } from '@gadgets/workshop-shared/api'
import OAuthButtons from './OAuthButtons'
import '../../styles.css'

let host: HTMLDivElement | undefined, root: Root | undefined
afterEach(async () => { await act(async () => root?.unmount()); host?.remove() })

// The sign-in pages' column on a 320px-wide screen: the width less the pages' own padding.
function mount(siteName: string) {
  host = document.body.appendChild(document.createElement('div'))
  host.style.width = '288px'
  root = createRoot(host)
  act(() => root!.render(
    <OAuthButtons rpcStub={{} as RpcStub<PublicApi>} siteName={siteName}
      vendors={[{ vendorId: 'clerk', displayName: 'Clerk' }]} />,
  ))
  const button = host.querySelector('button')!
  return { button, label: button.querySelector('span')! }
}

it('keeps a long site name inside the sole sign-in button, which grows to hold it', () => {
  const { button, label } = mount('The Northwind Traders Internal Engineering Workshop')
  const outer = button.getBoundingClientRect()
  const inner = label.getBoundingClientRect()
  expect(outer.width).toBe(288)
  expect(inner.left).toBeGreaterThanOrEqual(outer.left)
  expect(inner.right).toBeLessThanOrEqual(outer.right)
  expect(inner.top).toBeGreaterThanOrEqual(outer.top)
  expect(inner.bottom).toBeLessThanOrEqual(outer.bottom)
  // More than one line, so taller than the one-line button.
  expect(outer.height).toBeGreaterThan(36)
  expect(button.scrollWidth).toBeLessThanOrEqual(button.clientWidth)
})

it('breaks a site name with no spaces rather than letting it run past the button', () => {
  const { button, label } = mount('Northwind'.repeat(8))
  const outer = button.getBoundingClientRect()
  const inner = label.getBoundingClientRect()
  expect(inner.left).toBeGreaterThanOrEqual(outer.left)
  expect(inner.right).toBeLessThanOrEqual(outer.right)
  expect(button.scrollWidth).toBeLessThanOrEqual(button.clientWidth)
})

it('leaves a short label on the one-line button', () => {
  const { button } = mount('Acme')
  expect(button.getBoundingClientRect().height).toBe(36)
})
