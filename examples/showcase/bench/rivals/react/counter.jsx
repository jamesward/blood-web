import { useState } from "react"

export function Counter({ start = 0, label = "" }) {
  const [count, setCount] = useState(start)
  return (
    <div className="counter">
      {label && <span className="counter__label">{label}</span>}
      <button type="button" className="counter__btn" aria-label="Decrement" onClick={() => setCount((c) => c - 1)}>-</button>
      <span className="counter__val">{count}</span>
      <button type="button" className="counter__btn" aria-label="Increment" onClick={() => setCount((c) => c + 1)}>+</button>
    </div>
  )
}