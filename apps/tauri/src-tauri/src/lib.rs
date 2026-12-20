// Blind Chat app shell. The UI and all cryptography come from web/dist (Rust → WASM),
// so desktop, Android and iOS run exactly the same code as the web version.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .run(tauri::generate_context!())
        .expect("error while running Blind Chat");
}
