use leptos::prelude::*;

#[component]
pub fn Counter(#[prop(default = 0)] start: i64, #[prop(into, default = String::new())] label: String) -> impl IntoView {
    let (count, set_count) = signal(start);
    view! {
        <div class="counter">
            {(!label.is_empty()).then(|| view! { <span class="counter__label">{label}</span> })}
            <button type="button" class="counter__btn" aria-label="Decrement" on:click=move |_| *set_count.write() -= 1>"-"</button>
            <span class="counter__val">{count}</span>
            <button type="button" class="counter__btn" aria-label="Increment" on:click=move |_| *set_count.write() += 1>"+"</button>
        </div>
    }
}