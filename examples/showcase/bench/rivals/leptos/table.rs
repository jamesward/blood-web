use leptos::prelude::*;

const FIRST: [&str; 8] = ["Ada", "Grace", "Edsger", "Barbara", "Alan", "Radia", "Donald", "Frances"];
const LAST: [&str; 8] = ["Lovelace", "Hopper", "Dijkstra", "Liskov", "Turing", "Perlman", "Knuth", "Allen"];
const SHOWS: [&str; 4] = ["Evening tour", "Matinee", "Closing night", "Workshop"];

#[derive(Clone)]
pub struct Order {
    pub id: u64,
    pub customer: String,
    pub show: String,
    pub seat: u32,
    pub cents: u64,
    pub paid: bool,
}

pub fn orders(n: u64) -> Vec<Order> {
    (0..n)
        .map(|i| Order {
            id: 10_000 + i * 7,
            customer: format!("{} {}", FIRST[(i % 8) as usize], LAST[((i / 8 + i) % 8) as usize]),
            show: SHOWS[(i % 4) as usize].to_string(),
            seat: (i % 240) as u32 + 1,
            cents: 1800 + (i % 5) * 450,
            paid: i % 6 != 0,
        })
        .collect()
}

/// What the server benchmark renders: plain values, no signals.
pub fn table(rows: &[Order]) -> impl IntoView + use<> {
    view! {
        <table class="orders">
            <tbody>
                {rows
                    .iter()
                    .map(|o| {
                        view! {
                            <tr class=(!o.paid).then_some("is-open")>
                                <td>{o.id}</td>
                                <td>{o.customer.clone()}</td>
                                <td>{o.show.clone()}</td>
                                <td>{o.seat}</td>
                                <td>{o.cents}</td>
                            </tr>
                        }
                    })
                    .collect_view()}
            </tbody>
        </table>
    }
}

/// A row in the browser. The two fields the buttons change are signals of their own.
#[derive(Clone)]
struct Row {
    order: Order,
    customer: RwSignal<String>,
    paid: RwSignal<bool>,
}

fn live(n: u64) -> Vec<Row> {
    orders(n)
        .into_iter()
        .map(|order| Row { customer: RwSignal::new(order.customer.clone()), paid: RwSignal::new(order.paid), order })
        .collect()
}

#[component]
pub fn TableApp() -> impl IntoView {
    let rows = RwSignal::new(Vec::<Row>::new());
    let update = move |_| {
        for row in rows.read_untracked().iter().step_by(10) {
            row.customer.update(|c| c.push_str(" !"));
        }
    };
    let mark = move |_| rows.read_untracked()[500].paid.update(|p| *p = !*p);
    view! {
        <div class="bench">
            <div class="bench__bar">
                <button type="button" data-op="create" on:click=move |_| rows.set(live(1000))>"Create"</button>
                <button type="button" data-op="update" on:click=update>"Update"</button>
                <button type="button" data-op="mark" on:click=mark>"Mark"</button>
                <button type="button" data-op="swap" on:click=move |_| rows.write().swap(1, 998)>"Swap"</button>
                <button type="button" data-op="clear" on:click=move |_| rows.set(Vec::new())>"Clear"</button>
            </div>
            <table class="orders">
                <tbody>
                    <For each=move || rows.get() key=|r| r.order.id let:r>
                        <tr class=move || (!r.paid.get()).then_some("is-open")>
                            <td>{r.order.id}</td>
                            <td>{r.customer}</td>
                            <td>{r.order.show}</td>
                            <td>{r.order.seat}</td>
                            <td>{r.order.cents}</td>
                        </tr>
                    </For>
                </tbody>
            </table>
        </div>
    }
}
