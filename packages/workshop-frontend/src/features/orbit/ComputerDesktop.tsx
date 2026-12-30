import { useEffect, useRef, type RefObject } from 'react'
import type { OrbitComputerChange } from '@gadgets/workshop-shared/api'
import type { ComputerLink } from './computerLink'
import { OwnerInput, displayHeight, displayWidth } from './ownerInput'

/** The computer's display while its owner uses it: drawn as it changes, and taking their input. */
export const ComputerDesktop = ({ name, control, finish, onLost }: {
  name: string
  control: NonNullable<ComputerLink['control']>
  /** Set to what ends the owner's use: resolves once all their input has arrived and nothing is still being watched. */
  finish: RefObject<(() => Promise<unknown>) | null>
  onLost: () => void
}) => {
  const canvas = useRef<HTMLCanvasElement>(null)
  const lost = useRef(onLost)
  lost.current = onLost

  useEffect(() => {
    const element = canvas.current!
    const context = element.getContext('2d')!
    const listeners = new AbortController()
    const { signal } = listeners
    // Even once handing back: input that did not arrive may have left a key or button down.
    const fail = () => lost.current()
    let sent: Promise<unknown> = Promise.resolve()
    const input = new OwnerInput(events => { sent = Promise.all([sent, control.input(events)]).catch(fail) })

    let drawn = Promise.resolve()
    const draw = ({ x, y, jpeg }: OrbitComputerChange) => {
      const image = createImageBitmap(new Blob([Uint8Array.from(atob(jpeg), c => c.charCodeAt(0))]))
      return drawn = Promise.all([image, drawn]).then(([bitmap]) => {
        context.drawImage(bitmap, x, y)
        bitmap.close()
      })
    }
    const visible = () => new Promise<void>(resolve => {
      if (!document.hidden) return resolve()
      document.addEventListener('visibilitychange', () => resolve(), { once: true, signal })
      signal.addEventListener('abort', () => resolve())
    })
    const watch = async () => {
      while (!signal.aborted) {
        await visible()
        if (signal.aborted) return
        const change = await control.watch()
        if (change && !signal.aborted) await draw(change)
      }
    }
    // One change is on its way here while the computer looks for the next.
    const watched = Promise.all([watch(), watch()]).catch(fail)

    const point = (event: PointerEvent) => {
      const { left, top, width, height } = element.getBoundingClientRect()
      input.point((event.clientX - left) * displayWidth / width, (event.clientY - top) * displayHeight / height, event.buttons)
    }
    element.addEventListener('pointerdown', event => {
      element.focus()
      element.setPointerCapture(event.pointerId)
      point(event)
    }, { signal })
    for (const type of ['pointermove', 'pointerup', 'pointercancel'] as const) element.addEventListener(type, point, { signal })
    element.addEventListener('contextmenu', event => event.preventDefault(), { signal })
    element.addEventListener('wheel', event => {
      event.preventDefault()
      input.scroll(event)
    }, { signal, passive: false })
    element.addEventListener('keydown', event => {
      event.stopPropagation() // Escape is the computer's too.
      if (event.key === 'Escape' && event.shiftKey) {
        event.preventDefault()
        element.blur()
      } else if (input.keyDown(event)) event.preventDefault()
    }, { signal })
    element.addEventListener('keyup', event => input.keyUp(event), { signal })
    element.addEventListener('paste', event => {
      event.preventDefault()
      input.paste(event.clipboardData?.getData('text/plain') ?? '')
    }, { signal })
    element.addEventListener('blur', () => input.leave(), { signal })
    element.focus()
    const end = () => {
      input.release()
      listeners.abort()
      return Promise.all([sent, watched])
    }
    finish.current = end
    return () => void end()
  }, [control, finish])

  return (
    <div className="flex h-full min-h-0 w-full items-center justify-center overflow-hidden bg-kumo-recessed">
      <canvas ref={canvas} width={displayWidth} height={displayHeight} tabIndex={0} role="application"
        aria-label={name + '’s desktop. Your mouse and keyboard work here. Press Shift and Escape to leave it.'}
        className="aspect-[8/5] max-h-full max-w-full touch-none outline-none focus-visible:ring-2 focus-visible:ring-kumo-brand focus-visible:ring-inset"
        style={{ width: 'min(100%, 160cqh)' }} />
    </div>
  )
}
