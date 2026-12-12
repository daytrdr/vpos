/* eslint-disable react/react-in-jsx-scope */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@cloudflare/kumo'
import { OrbitComputer } from './OrbitComputer'
import '../../styles.css'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let host: HTMLDivElement

const render = async (width: number) => {
  host = document.body.appendChild(document.createElement('div'))
  host.style.cssText = `height:650px;width:${width}px`
  root = createRoot(host)
  const open = vi.fn<(id: number) => void>()
  await act(async () => root.render(
    <TooltipProvider><OrbitComputer name="Nova" workpieces={[{ type: 'gadget', id: 0, title: 'My trip' }]} onOpen={open} /></TooltipProvider>,
  ))
  return open
}
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
})

const click = (label: string) => act(async () => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click())

it('keeps a simulated window inside the desktop, supports restoring it and links only real outputs', async () => {
  const open = await render(545)
  const browser = host.querySelector<HTMLElement>('[aria-label="Browser · Simulated"]')!
  const stage = browser.parentElement!.getBoundingClientRect()
  expect(browser.getBoundingClientRect().width).toBeLessThan(stage.width)
  await click('Maximize Browser')
  expect(browser.getBoundingClientRect().width).toBeCloseTo(stage.width)
  await click('Restore Browser')
  await click('Next guide')
  expect(browser.textContent).toContain('Oregon')
  await click('Minimize Browser')
  expect(browser.hidden).toBe(true)
  await click('Browser')
  expect(browser.hidden).toBe(false)
  await click('Files')
  const link = host.querySelector<HTMLButtonElement>('[aria-label="Files · Simulated"] button:not([aria-label])')!
  expect(link.textContent).toContain('My trip')
  expect(open).not.toHaveBeenCalled()
  await act(async () => link.click())
  expect(open).toHaveBeenCalledWith(0)
})

it('allows a keyboard user to minimize the scratchpad and resume on a small screen', async () => {
  await render(320)
  await click('Notes')
  const textarea = host.querySelector('textarea')!
  await act(async () => {
    textarea.focus()
    textarea.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }))
  })
  expect(textarea.getClientRects().length).toBe(0)
  await click('Notes')
  expect(textarea.getClientRects().length).toBe(1)
  expect(host.scrollWidth).toBe(host.clientWidth)
})
