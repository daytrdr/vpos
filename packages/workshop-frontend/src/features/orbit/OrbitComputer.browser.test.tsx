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
  const rename = (name: string) => act(async () => root.render(
    <TooltipProvider><OrbitComputer name={name} workpieces={[{ type: 'gadget', id: 0, urlId: 'url-0', title: 'My trip' }]} onOpen={open} /></TooltipProvider>,
  ))
  await rename('Nova')
  return { open, rename }
}
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
})

const click = (label: string) => act(async () => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click())

it('renames the computer in place and keeps the suffix visible on a narrow screen', async () => {
  const { rename } = await render(320)
  const computer = host.querySelector('[aria-label="Nova’s computer"]')!
  const title = computer.querySelector('strong')!
  expect(title.textContent).toBe('Nova’s computer')
  await click('Notes')
  const scratchpad = host.querySelector('textarea')
  await rename('Sage')
  expect(computer.getAttribute('aria-label')).toBe('Sage’s computer')
  expect(title.textContent).toBe('Sage’s computer')
  expect(host.querySelector('textarea')).toBe(scratchpad)
  await rename('W'.repeat(48))
  expect(title.scrollWidth).toBe(title.clientWidth)
  expect(title.lastElementChild!.getBoundingClientRect().right).toBeLessThanOrEqual(computer.querySelector('time')!.getBoundingClientRect().left)
})

it('keeps a simulated window inside the desktop, supports restoring it and links only real outputs', async () => {
  const { open } = await render(545)
  const browser = host.querySelector<HTMLElement>('[aria-label="Browser window"]')!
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
  const link = host.querySelector<HTMLButtonElement>('[aria-label="Files window"] button:not([aria-label])')!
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
