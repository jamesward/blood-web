//! `server ssr <rows>` times server rendering and prints one line of JSON.
//! `server pages <dir>` writes the pages the browser modules hydrate.
use bench_leptos::{counter::Counter, table, todo::Todo};
use leptos::prelude::*;
use std::{hint::black_box, time::Instant};

fn page(html: &str) -> String {
    format!(
        "<!DOCTYPE html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><title>Orders</title></head><body>{html}</body></html>"
    )
}

fn render<V: IntoView>(view: impl FnOnce() -> V) -> String {
    Owner::new().with(|| view().to_html())
}

fn write_page(dir: &str, app: &str, html: String) {
    let script = format!(
        "<script type=\"module\">import init from \"/client/leptos-{app}/leptos-{app}.js\"; init({{ module_or_path: \"/client/leptos-{app}/leptos-{app}_bg.wasm\" }})</script>"
    );
    let head = "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>Bench</title><link rel=\"icon\" href=\"data:,\">";
    std::fs::write(format!("{dir}/leptos-{app}.html"), format!("{head}{script}</head><body>{html}</body></html>")).unwrap();
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args[1] == "pages" {
        write_page(&args[2], "counter", render(|| view! { <Counter /> }));
        write_page(&args[2], "todo", render(|| view! { <Todo /> }));
        write_page(&args[2], "table-app", render(|| view! { <table::TableApp /> }));
        return;
    }
    let rows = table::orders(args[2].parse().unwrap());
    let run = |times: u32| {
        let start = Instant::now();
        for _ in 0..times {
            black_box(page(&render(|| table::table(black_box(&rows)))));
        }
        start.elapsed().as_nanos() as f64
    };
    // Warm up for two seconds, then take 41 samples of about 50 ms each.
    let warm = Instant::now();
    let mut each = f64::INFINITY;
    while warm.elapsed().as_secs() < 2 {
        each = each.min(run(1));
    }
    let times = (50e6 / each).round().max(1.0) as u32;
    let samples: Vec<String> = (0..41).map(|_| (run(times) / times as f64).to_string()).collect();
    println!(
        "{{\"name\":\"leptos\",\"op\":\"ssr-{}\",\"bytes\":{},\"samples\":[{}]}}",
        rows.len(),
        page(&render(|| table::table(&rows))).len(),
        samples.join(",")
    );
}
