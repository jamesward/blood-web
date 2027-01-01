import { For } from "solid-js"
import { createStore, produce } from "solid-js/store"
import { orders } from "../model.js"

export const Table = (props) => (
  <table class="orders">
    <tbody>
      <For each={props.rows}>
        {(o) => (
          <tr class={o.paid ? undefined : "is-open"}>
            <td>{o.id}</td>
            <td>{o.customer}</td>
            <td>{o.show}</td>
            <td>{o.seat}</td>
            <td>{o.cents}</td>
          </tr>
        )}
      </For>
    </tbody>
  </table>
)

export function TableApp() {
  const [state, setState] = createStore({ rows: [] })
  const edit = (change) => setState(produce((s) => change(s.rows)))
  const fill = (rows) => setState("rows", rows)
  const update = () => edit((rows) => { for (let i = 0; i < rows.length; i += 10) rows[i].customer += " !" })
  const mark = () => edit((rows) => { rows[500].paid = !rows[500].paid })
  const swap = () => edit((rows) => { const row = rows[1]; rows[1] = rows[998]; rows[998] = row })
  return (
    <div class="bench">
      <div class="bench__bar">
        <button type="button" data-op="create" onClick={() => fill(orders(1000))}>Create</button>
        <button type="button" data-op="update" onClick={update}>Update</button>
        <button type="button" data-op="mark" onClick={mark}>Mark</button>
        <button type="button" data-op="swap" onClick={swap}>Swap</button>
        <button type="button" data-op="clear" onClick={() => fill([])}>Clear</button>
      </div>
      <Table rows={state.rows} />
    </div>
  )
}
