import { useEffect, useRef } from 'react'

export default function SilkBackdrop() {
  const canvas = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const el = canvas.current!
    const observer = new ResizeObserver(() => {
      const ctx = el.getContext('2d')
      if (!ctx) return
      const width = el.clientWidth
      const height = el.clientHeight
      const ratio = Math.min(window.devicePixelRatio, 2)
      el.width = width * ratio
      el.height = height * ratio
      ctx.scale(ratio, ratio)

      // 竖屏时把褶皱移到上下两端，给输入框留出横向空间
      const portrait = width < 768
      const w = portrait ? height : width
      const h = portrait ? width : height
      if (portrait) {
        ctx.translate(width, 0)
        ctx.rotate(Math.PI / 2)
      }
      const edge = Math.max(w * 0.13, Math.min(w * 0.31, (w - 520) / 2))
      ctx.strokeStyle = getComputedStyle(el).color
      for (let side = 0; side < 2; side++) {
        // 让相邻丝线在转折处交叠，靠疏密变化表现透光和阴影
        for (let i = 0; i <= 240; i++) {
          const t = i / 240
          const fold = Math.sin(t * Math.PI)
          ctx.globalAlpha = 0.09 + 0.2 * fold
          ctx.lineWidth = i % 6 === 0 ? 0.95 : 0.55
          ctx.beginPath()
          ctx.moveTo(-edge * 0.12, h * (0.14 + t * 0.6))
          const x = edge * (0.26 + fold * 0.39 + t * 0.17)
          const y = h * (0.81 - t * 0.31)
          const dx = edge * (0.11 + t * 0.35)
          const dy = h * (0.34 - t * 0.49)
          ctx.bezierCurveTo(
            edge * (0.66 - t * 0.3), h * (0.19 + t * 0.63),
            x - dx, y - dy, x, y,
          )
          ctx.bezierCurveTo(
            x + dx, y + dy,
            edge * (1.6 - t * 0.9), h * (0.58 + t * 0.19),
            edge * (1.62 - t * 1.45), h * 1.15,
          )
          ctx.stroke()
        }
        ctx.translate(w, h)
        ctx.rotate(Math.PI)
      }
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  return (
    <canvas
      ref={canvas}
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 h-full w-full text-blue-500 opacity-40 dark:opacity-30 motion-safe:transition-transform motion-safe:duration-1000 motion-safe:group-focus-within:scale-105"
    />
  )
}
