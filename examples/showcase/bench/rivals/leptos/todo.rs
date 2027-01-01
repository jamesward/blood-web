use leptos::prelude::*;

#[derive(Clone)]
struct Item {
    id: u32,
    title: String,
    done: RwSignal<bool>,
}

#[derive(Clone, Copy, PartialEq)]
enum Filter {
    All,
    Active,
    Done,
}

impl Filter {
    fn keeps(self, done: bool) -> bool {
        match self {
            Filter::All => true,
            Filter::Active => !done,
            Filter::Done => done,
        }
    }

    fn name(self) -> &'static str {
        match self {
            Filter::All => "All",
            Filter::Active => "Active",
            Filter::Done => "Done",
        }
    }
}

const SEED: [(&str, bool); 3] =
    [("Measure bare WASM counter", true), ("Ship keyed reconciler", true), ("Port a landing page", false)];

#[component]
pub fn Todo() -> impl IntoView {
    let items = RwSignal::new(
        SEED.iter()
            .zip(1u32..)
            .map(|((title, done), id)| Item { id, title: title.to_string(), done: RwSignal::new(*done) })
            .collect::<Vec<_>>(),
    );
    let draft = RwSignal::new(String::new());
    let filter = RwSignal::new(Filter::All);
    let next_id = StoredValue::new(4u32);

    let add = move |ev: leptos::ev::SubmitEvent| {
        ev.prevent_default();
        let title = draft.get_untracked().trim().to_string();
        if title.is_empty() {
            return;
        }
        let id = next_id.get_value();
        next_id.set_value(id + 1);
        items.write().push(Item { id, title, done: RwSignal::new(false) });
        draft.set(String::new());
    };
    let shown = move || items.get().into_iter().filter(|t| filter.get().keeps(t.done.get())).collect::<Vec<_>>();
    let left = move || items.get().iter().filter(|t| !t.done.get()).count();

    view! {
        <div class="todo">
            <form class="todo__form" method="post" action="/todos" on:submit=add>
                <input
                    type="text"
                    aria-label="New task"
                    name="title"
                    class="todo__input"
                    placeholder="Add a task..."
                    prop:value=draft
                    on:input:target=move |ev| draft.set(ev.target().value())
                />
                <button type="submit" class="todo__add">"Add"</button>
            </form>
            <ul class="todo__list">
                <For each=shown key=|t| t.id let:t>
                    <li class="todo__item" class:is-done=t.done>
                        <label class="todo__label">
                            <input
                                type="checkbox"
                                aria-label=t.title.clone()
                                prop:checked=t.done
                                on:change=move |_| t.done.update(|d| *d = !*d)
                            />
                            <span>{t.title.clone()}</span>
                        </label>
                        <button
                            type="button"
                            class="todo__del"
                            aria-label="Remove task"
                            on:click=move |_| items.write().retain(|x| x.id != t.id)
                        >
                            "×"
                        </button>
                    </li>
                </For>
            </ul>
            <div class="todo__foot">
                <span class="todo__count">{left} " left"</span>
                <div class="todo__filters">
                    {[Filter::All, Filter::Active, Filter::Done]
                        .map(|f| {
                            view! {
                                <button
                                    type="button"
                                    class="todo__filter"
                                    class:is-active=move || filter.get() == f
                                    on:click=move |_| filter.set(f)
                                >
                                    {f.name()}
                                </button>
                            }
                        })}
                </div>
            </div>
        </div>
    }
}