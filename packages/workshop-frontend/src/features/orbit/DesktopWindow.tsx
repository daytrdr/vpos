import { useRef, useState, type ReactNode } from 'react'
import { ArrowsInSimple, ArrowsOutSimple, Minus, X } from '@phosphor-icons/react'

const clamp = (n: number, max: number) => Math.max(0, Math.min(max, n))

/** Positions and sizes are relative to the usable desktop so they survive a pane resize. */
export const DesktopWindow = ({ title, front, visible, children, index, layer, onFocus, onClose }: {
  title: string
  index: number
  layer: number
  front: boolean
  visible: boolean
  children: ReactNode
  onFocus: () => void
  onClose: (minimize: boolean) => void
}) => {
  const [full, setFull] = useState(false)
  const [box, setBox] = useState({ x: [5, 20, 9][index], y: [7, 23, 12][index],
    w: [83, 75, 81][index], h: [76, 71, 65][index] })
  const drag = useRef<{ x: number; y: number; width: number; height: number; resize: boolean; start: typeof box } | undefined>(undefined)
  const toggle = () => setFull(v => !v)
  const bounds = full ? { x: 0, y: 0, w: 100, h: 100 } : box
  return (
    <section aria-label={title + ' · Simulated'} hidden={!visible}
      className={`absolute overflow-hidden rounded-xl border border-kumo-line bg-kumo-base shadow-2xl ${front ? 'ring-1 ring-kumo-contrast/10' : ''}`}
      style={{ zIndex: layer, left: bounds.x + '%', top: bounds.y + '%', width: bounds.w + '%', height: bounds.h + '%' }}
      onPointerDownCapture={onFocus} onFocus={onFocus}
      onKeyDown={e => { if (e.key === 'Escape') onClose(true) }}
      onPointerDown={e => {
        if (full || e.button !== 0 || !(e.target instanceof Element)) return
        const handle = e.target.closest('[data-handle]')
        if (!handle || e.target.closest('button')) return
        const { width, height } = e.currentTarget.parentElement!.getBoundingClientRect()
        drag.current = { x: e.clientX, y: e.clientY, width, height, resize: handle.getAttribute('data-handle') === 'resize', start: box }
        e.currentTarget.setPointerCapture(e.pointerId)
      }}
      onLostPointerCapture={() => { drag.current = undefined }}
      onPointerMove={e => {
        const start = drag.current
        if (!start || !e.currentTarget.hasPointerCapture(e.pointerId)) return
        const { x, y, w, h } = start.start
        const dx = (e.clientX - start.x) / start.width * 100
        const dy = (e.clientY - start.y) / start.height * 100
        setBox(start.resize
          ? { x, y, w: Math.min(100 - x, Math.max(55, w + dx)), h: Math.min(100 - y, Math.max(44, h + dy)) }
          : { w, h, x: clamp(x + dx, 100 - w), y: clamp(y + dy, 100 - h) })
      }}>
      <div className="flex h-full flex-col">
        <div data-handle="move" onDoubleClick={toggle}
          className="flex h-9 shrink-0 cursor-grab touch-none select-none items-center gap-1 border-b border-kumo-line bg-kumo-tint px-2 active:cursor-grabbing">
          <button aria-label={'Close ' + title} onClick={() => onClose(false)}
            className="grid size-5 place-items-center rounded-full bg-kumo-danger/15 text-kumo-danger hover:bg-kumo-danger/30"><X size={12} /></button>
          <button aria-label={'Minimize ' + title} onClick={() => onClose(true)}
            className="grid size-5 place-items-center rounded-full bg-kumo-warning/20 text-kumo-warning hover:bg-kumo-warning/30"><Minus size={12} /></button>
          <button aria-label={(full ? 'Restore ' : 'Maximize ') + title} onClick={toggle}
            className="grid size-5 place-items-center rounded-full bg-kumo-success/15 text-kumo-success hover:bg-kumo-success/30">
            {full ? <ArrowsInSimple size={12} /> : <ArrowsOutSimple size={12} />}
          </button>
          <span className="min-w-0 flex-1 truncate px-2 text-center text-xs font-medium">{title}</span>
          <span className="text-[10px] text-kumo-subtle">Simulated</span>
        </div>
        <div className="min-h-0 flex-1 overflow-auto">{children}</div>
        {!full && <div data-handle="resize" className="absolute bottom-0 right-0 size-5 cursor-nwse-resize touch-none p-1">
          <div className="size-3 rounded-br-md border-b-2 border-r-2 border-kumo-line" />
        </div>}
      </div>
    </section>
  )
}
