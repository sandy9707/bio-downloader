//! Local macOS WKWebView snapshot & UI smoke runner, active only when BIODL_SMOKE_SPEC is set.
use block2::RcBlock;
use objc2::msg_send;
use objc2::runtime::{AnyClass, AnyObject};
use serde::Deserialize;
use std::path::PathBuf;
use std::sync::mpsc::sync_channel;
use std::time::Duration;
use tauri::Manager;

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum SmokeStep {
    WaitMs { ms: u64 },
    Eval { js: String },
    Snapshot { path: String },
    Exit,
}

pub fn maybe_spawn(app: &tauri::AppHandle) {
    let Some(spec_path) = std::env::var_os("BIODL_SMOKE_SPEC") else {
        return;
    };
    let spec_path = PathBuf::from(spec_path);
    let handle = app.clone();
    std::thread::spawn(move || {
        let Ok(raw) = std::fs::read_to_string(&spec_path) else {
            return;
        };
        let Ok(steps) = serde_json::from_str::<Vec<SmokeStep>>(&raw) else {
            return;
        };
        for step in steps {
            match step {
                SmokeStep::WaitMs { ms } => std::thread::sleep(Duration::from_millis(ms)),
                SmokeStep::Eval { js } => {
                    if let Some(window) = handle.get_webview_window("main") {
                        let _ = window.eval(&js);
                    }
                }
                SmokeStep::Snapshot { path } => {
                    if let Some(window) = handle.get_webview_window("main") {
                        let _ = capture_webview_png(&window, PathBuf::from(path));
                    }
                }
                SmokeStep::Exit => {
                    handle.exit(0);
                    return;
                }
            }
        }
    });
}

fn capture_webview_png(window: &tauri::WebviewWindow, out_path: PathBuf) -> Result<(), String> {
    let (tx, rx) = sync_channel::<Result<(), String>>(1);
    window
        .with_webview(move |webview| unsafe {
            let wk: *mut AnyObject = webview.inner().cast();
            if wk.is_null() {
                let _ = tx.send(Err("null WKWebView".into()));
                return;
            }
            let out = out_path.clone();
            let sender = tx.clone();
            let block = RcBlock::new(move |image: *mut AnyObject, error: *mut AnyObject| {
                if image.is_null() || !error.is_null() {
                    let _ = sender.send(Err("takeSnapshot failed".into()));
                    return;
                }
                let tiff: *mut AnyObject = msg_send![image, TIFFRepresentation];
                if tiff.is_null() {
                    let _ = sender.send(Err("null TIFFRepresentation".into()));
                    return;
                }
                let Some(rep_cls) = AnyClass::get(c"NSBitmapImageRep") else {
                    let _ = sender.send(Err("missing NSBitmapImageRep".into()));
                    return;
                };
                let rep: *mut AnyObject = msg_send![rep_cls, imageRepWithData: tiff];
                if rep.is_null() {
                    let _ = sender.send(Err("null imageRep".into()));
                    return;
                }
                let Some(dict_cls) = AnyClass::get(c"NSDictionary") else {
                    let _ = sender.send(Err("missing NSDictionary".into()));
                    return;
                };
                let empty_dict: *mut AnyObject = msg_send![dict_cls, dictionary];
                let png_data: *mut AnyObject =
                    msg_send![rep, representationUsingType: 4usize, properties: empty_dict];
                if png_data.is_null() {
                    let _ = sender.send(Err("null png data".into()));
                    return;
                }
                let len: usize = msg_send![png_data, length];
                let ptr: *const u8 = msg_send![png_data, bytes];
                if ptr.is_null() || len == 0 {
                    let _ = sender.send(Err("empty png bytes".into()));
                    return;
                }
                let bytes = std::slice::from_raw_parts(ptr, len);
                if let Some(parent) = out.parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                let res = std::fs::write(&out, bytes).map_err(|e| e.to_string());
                let _ = sender.send(res);
            });
            let null_cfg: *const AnyObject = std::ptr::null();
            let _: () = msg_send![
                wk,
                takeSnapshotWithConfiguration: null_cfg,
                completionHandler: &*block
            ];
        })
        .map_err(|e| e.to_string())?;
    rx.recv_timeout(Duration::from_secs(10))
        .map_err(|e| e.to_string())?
}
