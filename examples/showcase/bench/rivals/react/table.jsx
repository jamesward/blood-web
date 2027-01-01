import { memo, useState } from "react"
import { orders } from "../model.js"

const Row = memo(({ order: o }) => (
  <tr className={o.paid ? undefined : "is-open"}>
    <td>{o.id}</td>
    <td>{o.customer}</td>
    <td>{o.show}</td>
    <td>{o.seat}</td>
    <td>{o.cents}</td>
  </tr>
))

export const Table = ({ rows }) => (
  <table className="orders">
    <tbody>{rows.map((o) => <Row key={o.id} order={o} />)}</tbody>
  </table>
)

const swap = (list) => {
  const next = list.slice()
  ;[next[1], next[998]] = [next[998], next[1]]
  return next
}

export function TableApp() {
  const [rows, setRows] = useState([])
  const update = () => setRows((list) => list.map((o, i) => (i % 10 === 0 ? { ...o, customer: o.customer + " !" } : o)))
  const mark = () => setRows((list) => list.map((o, i) => (i === 500 ? { ...o, paid: !o.paid } : o)))
  return (
    <div className="bench">
      <div className="bench__bar">
        <button type="button" data-op="create" onClick={() => setRows(orders(1000))}>Create</button>
        <button type="button" data-op="update" onClick={update}>Update</button>
        <button type="button" data-op="mark" onClick={mark}>Mark</button>
        <button type="button" data-op="swap" onClick={() => setRows(swap)}>Swap</button>
        <button type="button" data-op="clear" onClick={() => setRows([])}>Clear</button>
      </div>
      <Table rows={rows} />
    </div>
  )
}
