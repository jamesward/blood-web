//! The same three apps in Leptos. Each browser build turns on one app feature, and either `hydrate`,
//! which takes over the server's HTML, or `csr`, which draws the page itself and is smaller.
pub mod counter;
pub mod table;
pub mod todo;

#[cfg(any(feature = "hydrate", feature = "csr"))]
mod start {
    #[cfg(feature = "hydrate")]
    use leptos::mount::hydrate_body as mount;
    #[cfg(feature = "csr")]
    use leptos::mount::mount_to_body as mount;
    use leptos::prelude::*;

    #[wasm_bindgen::prelude::wasm_bindgen(start)]
    pub fn start() {
        #[cfg(feature = "counter")]
        mount(|| view! { <crate::counter::Counter /> });
        #[cfg(feature = "todo")]
        mount(|| view! { <crate::todo::Todo /> });
        #[cfg(feature = "table")]
        mount(|| view! { <crate::table::TableApp /> });
    }
}
