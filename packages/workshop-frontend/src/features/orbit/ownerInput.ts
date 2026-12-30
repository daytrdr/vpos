import type { OrbitComputerInput } from '@gadgets/workshop-shared/api'

export const displayWidth = 1440
export const displayHeight = 900

const control = 0xffe3
/** X11 keysyms of the keys that do not name a character. */
const named: Record<string, number> = {
  Backspace: 0xff08, Tab: 0xff09, Enter: 0xff0d, Escape: 0xff1b, Insert: 0xff63, Delete: 0xffff,
  Home: 0xff50, End: 0xff57, PageUp: 0xff55, PageDown: 0xff56,
  ArrowLeft: 0xff51, ArrowUp: 0xff52, ArrowRight: 0xff53, ArrowDown: 0xff54,
  Shift: 0xffe1, Control: control, Alt: 0xffe9,
}
const keysym = (key: string) => {
  const code = key.codePointAt(0)!
  if (key.length === String.fromCodePoint(code).length) return code < 0x100 ? code : code | 0x01000000
  const f = /^F(\d\d?)$/.exec(key)
  return f ? 0xffbd + Number(f[1]) : named[key]
}
const clamp = (value: number, size: number) => Math.min(size - 1, Math.max(0, Math.floor(value)))

/** One message to the computer holds at most 64 KiB. */
const batch = 500
const pasteLimit = 10_000
const wheelNotch = 60

/** Turns the owner's pointer and keyboard events into the computer's inputs, and sends them in order. */
export class OwnerInput {
  private queue: OrbitComputerInput[] = []
  private timer?: ReturnType<typeof setTimeout>
  /** What each physical key that is down was sent as. */
  private held = new Map<string, number>()
  private pointer = { x: 0, y: 0, buttons: 0 }
  private wheel = { x: 0, y: 0 }
  private copied = false

  constructor(
    private readonly send: (events: OrbitComputerInput[]) => void,
    private readonly mac = /Mac|iP(ad|hone)/.test(navigator.platform),
  ) {}

  /** The pointer at a display position, with `MouseEvent.buttons`, which orders right before middle. */
  point(x: number, y: number, pressed: number) {
    const buttons = (pressed & 1) | ((pressed & 4) >> 1) | ((pressed & 2) << 1)
    const next = { x: clamp(x, displayWidth), y: clamp(y, displayHeight), buttons }
    const changed = buttons !== this.pointer.buttons
    const last = this.queue.at(-1)
    // Only where the pointer ends up matters, unless a button went down or up there.
    if (!changed && last && 'x' in last && last.buttons === buttons) this.queue.pop()
    this.pointer = next
    this.queue.push(next)
    if (changed) this.flush()
    else this.timer ??= setTimeout(this.flush, 25)
  }

  /** The wheel, moved by `WheelEvent` deltas. */
  scroll({ deltaX, deltaY, deltaMode }: Pick<WheelEvent, 'deltaX' | 'deltaY' | 'deltaMode'>) {
    const scale = deltaMode === 0 ? 1 : 20 // Lines or pages, in the browsers that count them.
    const turn = (axis: 'x' | 'y', delta: number, back: number, forward: number) => {
      const total = this.wheel[axis] + delta * scale
      const notches = Math.trunc(total / wheelNotch)
      this.wheel[axis] = total - notches * wheelNotch
      for (let n = Math.min(10, Math.abs(notches)); n > 0; n--) {
        this.queue.push({ ...this.pointer, buttons: this.pointer.buttons | (notches < 0 ? back : forward) }, this.pointer)
      }
    }
    turn('y', deltaY, 8, 16)
    turn('x', deltaX, 32, 64)
    this.timer ??= setTimeout(this.flush, 25)
  }

  /** Returns whether the key was sent. If not, it is the browser's. */
  keyDown(event: KeyboardEvent) {
    const command = event.ctrlKey || (this.mac && event.metaKey)
    const letter = command ? event.key.toLowerCase() : ''
    // Copying on the computer keeps the text there. Any other paste is of text from this device,
    // which the browser then hands to paste().
    if (letter === 'v' && !this.copied) return false
    if (letter === 'c' || letter === 'x') this.copied = true
    // A key repeats as what it went down as, even if a modifier has changed its character since.
    const code = (event.repeat ? this.held.get(event.code) : undefined) ?? (this.mac && event.key === 'Meta' ? control
      : this.mac && event.key === 'Alt' ? undefined // Option composes the character itself.
      : event.isComposing ? undefined : keysym(event.key))
    if (code === undefined) return false
    if (event.getModifierState('AltGraph')) this.release()
    this.queue.push({ key: code, down: true })
    // macOS never reports a key coming up while Command is down.
    if (this.mac && event.metaKey && event.key !== 'Meta') this.queue.push({ key: code, down: false })
    else this.held.set(event.code, code)
    this.flush()
    return true
  }

  keyUp(event: KeyboardEvent) {
    // Keys let go while Command was down went unreported.
    if (this.mac && event.key === 'Meta') this.releaseKeys()
    const code = this.held.get(event.code)
    if (code !== undefined) this.queue.push({ key: code, down: false })
    this.held.delete(event.code)
    this.flush()
  }

  /** Types text from this device. */
  paste(text: string) {
    this.release()
    for (const character of text.slice(0, pasteLimit).replace(/\r\n?/g, '\n')) {
      const code = character === '\n' ? named.Enter! : character === '\t' ? named.Tab! : keysym(character)!
      if (code < 0x20) continue
      this.queue.push({ key: code, down: true }, { key: code, down: false })
    }
    this.flush()
  }

  /** The owner went elsewhere, where they may copy something else. */
  leave() {
    this.copied = false
    this.release()
  }

  /** Lets go of everything held, so that nothing stays pressed on the computer. */
  release() {
    this.releaseKeys()
    if (this.pointer.buttons) this.queue.push(this.pointer = { ...this.pointer, buttons: 0 })
    this.flush()
  }

  private releaseKeys() {
    for (const key of this.held.values()) this.queue.push({ key, down: false })
    this.held.clear()
  }

  private flush = () => {
    clearTimeout(this.timer)
    this.timer = undefined
    while (this.queue.length) this.send(this.queue.splice(0, batch))
  }
}
