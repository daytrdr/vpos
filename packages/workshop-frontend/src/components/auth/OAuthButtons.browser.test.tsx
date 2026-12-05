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

// A sign-in that never gets its link: the button stays in its loading state once clicked.
const rpcStub = { startGatekeeperLogin: () => new Promise(() => {}) } as unknown as RpcStub<PublicApi>

// The sign-in pages' column on a 320px-wide screen: the width less the pages' own padding.
function mount(siteName: string) {
  host = document.body.appendChild(document.createElement('div'))
  host.style.width = '288px'
  root = createRoot(host)
  act(() => root!.render(
    <OAuthButtons rpcStub={rpcStub} siteName={siteName}
      vendors={[{ vendorId: 'clerk', displayName: 'Clerk' }]} />,
  ))
  return host.querySelector('button')!
}

/** Where the button's text is drawn, whatever elements wrap it. */
function textRect(button: HTMLButtonElement) {
  const text = document.createTreeWalker(button, NodeFilter.SHOW_TEXT).nextNode()!
  const range = document.createRange()
  range.selectNodeContents(text)
  return range.getBoundingClientRect()
}

/** Asserts the button's text lies inside the button, on both axes. */
function expectTextInside(button: HTMLButtonElement) {
  const outer = button.getBoundingClientRect()
  const inner = textRect(button)
  expect(inner.width).toBeGreaterThan(0)
  expect(inner.left).toBeGreaterThanOrEqual(outer.left)
  expect(inner.right).toBeLessThanOrEqual(outer.right)
  expect(inner.top).toBeGreaterThanOrEqual(outer.top)
  expect(inner.bottom).toBeLessThanOrEqual(outer.bottom)
}

it('keeps a long site name inside the sole sign-in button, which grows to hold it', () => {
  const button = mount('The Northwind Traders Internal Engineering Workshop')
  expect(button.getBoundingClientRect().width).toBe(288)
  expectTextInside(button)
  // More than one line, so taller than the one-line button.
  expect(button.getBoundingClientRect().height).toBeGreaterThan(36)
})

it('breaks a site name with no spaces rather than letting it run past the button', () => {
  const button = mount('Northwind'.repeat(8))
  expectTextInside(button)
  expect(button.scrollWidth).toBeLessThanOrEqual(button.clientWidth)
})

it('leaves a short label on the one-line button', () => {
  const button = mount('Acme')
  expect(button.getBoundingClientRect().height).toBe(36)
  expectTextInside(button)
})

it('keeps the loading spinner its size beside a long label', async () => {
  const button = mount('The Northwind Traders Internal Workshop')
  await act(async () => { button.click() })
  const spinner = button.querySelector('svg')!.getBoundingClientRect()
  expect(spinner.width).toBe(14)
  expect(spinner.height).toBe(14)
  expectTextInside(button)
})
