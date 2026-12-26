import { useEffect, useState } from 'react'
import s from './style.module.css'
export default function Dots() {
  const [paused, set] = useState(document.hidden)
  useEffect(() => {
    const toggle = () => set(document.hidden)
    document.addEventListener('visibilitychange', toggle)
    return () => document.removeEventListener('visibilitychange', toggle)
  }, [])
  return (
    <svg width="48" height="22" aria-hidden="true" viewBox="0 0 48 22" className={s.wave}>
      {Array.from({ length: 60 }, (_, i) => {
        const x = i % 12,
          y = Math.floor(i / 12),
          height = [0, 1, 1, 2, 1, 0, 1, 2, 2, 1, 0, 1][x]
        return (
          <circle
            key={i}
            cx={2 + x * 4}
            cy={3 + 4 * y}
            r="1.45"
            fill="currentColor"
            opacity={Math.abs(y - 2) <= height ? 1 : 0.18}
            style={{
              animationDelay: -x * 125 + 'ms',
              animationPlayState: paused ? 'paused' : 'running',
            }}
          />
        )
      })}
    </svg>
  )
}
