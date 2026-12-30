import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { OrbitComputerInput } from '@gadgets/workshop-shared/api'
import { OwnerInput } from './ownerInput'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

const setup = (mac = false) => {
  const sent: OrbitComputerInput[][] = []
  const input = new OwnerInput(events => void sent.push(events), mac)
  return { input, sent, keys: () => sent.splice(0).flat().map(e => 'key' in e ? `${e.down ? '+' : '-'}${e.key.toString(16)}` : `@${e.buttons}`) }
}
const key = (key: string, { code = key, altGraph = false, ...held }: Partial<KeyboardEvent> & { altGraph?: boolean } = {}) =>
  ({ key, code, ctrlKey: false, metaKey: false, altKey: false, isComposing: false, getModifierState: () => altGraph, ...held }) as KeyboardEvent

it('sends where the pointer got to, and every press where it happened', () => {
  const { input, sent } = setup()
  input.point(1, 1, 0)
  input.point(2.7, 2, 0)
  expect(sent).toEqual([])
  vi.advanceTimersByTime(25)
  input.point(3, 3, 0)
  input.point(5, 5, 2) // Right, by the DOM's order.
  input.point(9999, -5, 0)
  expect(sent).toEqual([
    [{ x: 2, y: 2, buttons: 0 }],
    [{ x: 3, y: 3, buttons: 0 }, { x: 5, y: 5, buttons: 4 }],
    [{ x: 1439, y: 0, buttons: 0 }],
  ])
})

it('turns small wheel movements into whole notches', () => {
  const { input, keys } = setup()
  const wheel = (deltaY: number, deltaX = 0, deltaMode = 0) => input.scroll({ deltaX, deltaY, deltaMode })
  wheel(40)
  vi.advanceTimersByTime(25)
  expect(keys()).toEqual([])
  wheel(40)
  wheel(-120)
  wheel(0, 60)
  vi.advanceTimersByTime(25)
  expect(keys()).toEqual(['@16', '@0', '@8', '@0', '@64', '@0'])
})

it('releases the key that was pressed, whatever its character has become', () => {
  const { input, keys } = setup()
  input.keyDown(key('Shift', { code: 'ShiftLeft' }))
  input.keyDown(key('A', { code: 'KeyA' }))
  input.keyUp(key('Shift', { code: 'ShiftLeft' }))
  input.keyUp(key('a', { code: 'KeyA' }))
  expect(keys()).toEqual(['+ffe1', '+41', '-ffe1', '-41'])
  input.keyDown(key('Ω', { code: 'KeyZ' }))
  input.keyDown(key('z', { code: 'KeyZ', repeat: true }))
  input.keyUp(key('z', { code: 'KeyZ' }))
  expect(keys()).toEqual(['+10003a9', '+10003a9', '-10003a9'])
  expect(input.keyDown(key('Dead'))).toBe(false)
  for (const name of ['F5', '€', 'Enter']) input.keyDown(key(name))
  input.point(0, 0, 1)
  keys()
  input.leave()
  expect(keys()).toEqual(['-ffc2', '-10020ac', '-ff0d', '@0'])
  // AltGr reports itself as Ctrl+Alt, which would make the character a shortcut.
  input.keyDown(key('Control', { code: 'ControlLeft' }))
  input.keyDown(key('@', { code: 'KeyQ', ctrlKey: true, altGraph: true }))
  expect(keys()).toEqual(['+ffe3', '-ffe3', '+40'])
})

it('uses Command as Ctrl on a Mac, which never reports the other key coming up', () => {
  const { input, keys } = setup(true)
  input.keyDown(key('Meta', { code: 'MetaLeft', metaKey: true }))
  input.keyDown(key('t', { code: 'KeyT', metaKey: true }))
  input.point(0, 0, 1)
  input.keyUp(key('Meta', { code: 'MetaLeft' }))
  // A drag goes on.
  expect(keys()).toEqual(['+ffe3', '+74', '-74', '@1', '-ffe3'])
  expect(input.keyDown(key('Alt', { altKey: true }))).toBe(false)
})

it('types what this device copied, unless the owner last copied on the computer', () => {
  const { input, keys } = setup()
  const ctrl = () => input.keyDown(key('Control', { code: 'ControlLeft', ctrlKey: true }))
  const v = () => input.keyDown(key('v', { code: 'KeyV', ctrlKey: true }))
  ctrl()
  expect(v()).toBe(false)
  input.paste('é\r\n\t\0')
  expect(keys()).toEqual(['+ffe3', '-ffe3', '+e9', '-e9', '+ff0d', '-ff0d', '+ff09', '-ff09'])
  input.keyDown(key('c', { code: 'KeyC', ctrlKey: true }))
  expect(v()).toBe(true)
  input.leave()
  expect(v()).toBe(false)
})

it('splits a long paste into messages the computer accepts, in order', () => {
  const { input, sent } = setup()
  input.paste('ab'.repeat(6000))
  expect(sent.every(events => events.length <= 500)).toBe(true)
  expect(sent.flat()).toHaveLength(20_000)
})
