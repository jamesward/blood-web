import { createSignal, Show } from "solid-js"

export function Counter(props) {
  const [count, setCount] = createSignal(props.start ?? 0)
  return (
    <div class="counter">
      <Show when={props.label}><span class="counter__label">{props.label}</span></Show>
      <button type="button" class="counter__btn" aria-label="Decrement" onClick={() => setCount((c) => c - 1)}>-</button>
      <span class="counter__val">{count()}</span>
      <button type="button" class="counter__btn" aria-label="Increment" onClick={() => setCount((c) => c + 1)}>+</button>
    </div>
  )
}