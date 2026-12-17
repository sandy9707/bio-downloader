#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod bridge;
mod shell_path;
mod update;
use bridge::Bridge;
use serde_json::{json,Value};
use std::sync::atomic::{AtomicBool,AtomicU64,Ordering};
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_dialog::DialogExt;
struct Closing(AtomicBool);
static SPEEDTEST_DOCUMENT: AtomicU64 = AtomicU64::new(1);
fn retire_speedtest(app: &AppHandle) {
 let generation = SPEEDTEST_DOCUMENT.fetch_add(1, Ordering::SeqCst);
 let app = app.clone();
 tauri::async_runtime::spawn(async move {
  if let Some(bridge) = app.try_state::<Bridge>() {
   let _ = bridge.call("speedtest-dispose".into(), json!({"generation":generation})).await;
  }
 });
}
fn local(url:&tauri::Url)->bool { matches!((url.scheme(),url.host_str()),("tauri",Some("localhost"))|("http"|"https",Some("tauri.localhost"))) && url.port().is_none() }
fn cloud_embed_subframe(url:&tauri::Url)->bool { url.scheme()=="https" && url.host_str()==Some("biodown.ye.aimeals.cn") && url.port().is_none() && matches!(url.path(),"/cloud-embed"|"/shared/cloud-guide.html") }
#[tauri::command]
async fn core_call(app:AppHandle,window:WebviewWindow,bridge:State<'_,Bridge>,channel:String,payload:Option<Value>)->Result<Value,String>{
 let mut payload=payload.unwrap_or(Value::Null);
 let url=window.url().map_err(|e|e.to_string())?;
 if !local(&url) { return Err("无权访问本地文件和下载服务".into()); }
 if channel == "speedtest-dispose" { return Err("当前窗口没有此权限".into()); }
 let speed_call = matches!(channel.as_str(), "speedtest-network" | "speedtest-downloader" | "speedtest-stop" | "close-speedtest-page");
 if speed_call {
  if window.label() != "speedtest" || url.path() != "/speedtest.html" { return Err("请从下载中心打开测速".into()); }
  if channel == "close-speedtest-page" { window.close().map_err(|e| e.to_string())?; return Ok(Value::Null); }
  payload = json!({"generation": SPEEDTEST_DOCUMENT.load(Ordering::SeqCst), "input":payload});
 } else if window.label() != "main" && !(window.label() == "speedtest" && channel == "get-settings") { return Err("当前窗口没有此权限".into()); }
 let _transfer = if matches!(channel.as_str(), "start-download" | "resume-download" | "download-curl" | "repair-transfer-gzip" | "verify-transfer-md5" | "speedtest-downloader") {
     Some(update::TRANSFERS.try_read().map_err(|_| "正在安装更新，请重启后再开始任务")?)
 } else { None };
 match channel.as_str(){
  "open-speedtest-page"=>{if let Some(w)=app.get_webview_window("speedtest"){w.set_focus().map_err(|e|e.to_string())?;}else{make_window(&app,"speedtest","speedtest.html","网络测速",900.,650.).map_err(|e|e.to_string())?;}Ok(json!({"success":true}))},
  "ssh-select-key"=>Ok(json!(app.dialog().file().blocking_pick_file().and_then(|p|p.into_path().ok()).map(|p|p.to_string_lossy().into_owned()))),
  "select-plugin-file"=>Ok(json!(app.dialog().file().blocking_pick_file().and_then(|p|p.into_path().ok()).map(|p|p.to_string_lossy().into_owned()))),
  "ssh-tunnel-open"=>{let state=bridge.call(channel,payload).await?;let u=tauri::Url::parse(state["url"].as_str().unwrap_or("")).map_err(|_|"SSH 隧道未连接".to_owned())?;if u.scheme()!="http" || u.host_str()!=Some("127.0.0.1"){return Err("转发地址无效".into())}open::that(u.as_str()).map_err(|e|e.to_string())?;Ok(json!({"success":true}))},
  "select-directory"=>Ok(json!(app.dialog().file().blocking_pick_folder().and_then(|p|p.into_path().ok()).map(|p|p.to_string_lossy().into_owned()))),
  "open-downloads-folder"=>{let path=payload.as_str().or_else(||payload.get("folderPath").and_then(Value::as_str)).unwrap_or("");let folder=shell_path::folder_for_location(std::path::Path::new(path))?;open::that(&folder).map_err(|e|e.to_string())?;Ok(json!({"success":true}))},
  "open-external-url"=>{let u=tauri::Url::parse(payload["url"].as_str().unwrap_or("")).map_err(|e|e.to_string())?;if !matches!(u.scheme(),"https"|"http")|| !u.username().is_empty()||u.password().is_some(){return Err("只支持 HTTP/HTTPS 链接".into());}open::that(u.as_str()).map_err(|e|e.to_string())?;Ok(json!({"success":true}))},
  "get-app-version"=>Ok(json!(app.package_info().version.to_string())),
  _=>bridge.call(channel,payload).await,
 }
}
fn make_window(app:&AppHandle,label:&str,page:&str,title:&str,width:f64,height:f64)->tauri::Result<WebviewWindow>{
 let speedtest = label == "speedtest";
 let main_win = label == "main";
 let host = app.clone();
 WebviewWindowBuilder::new(app,label,WebviewUrl::App(page.into())).title(title).inner_size(width,height).on_navigation(move |url| {
  if !local(url) && !(main_win && cloud_embed_subframe(url)) { return false; }
  if speedtest { retire_speedtest(&host); }
  true
 }).build()
}
#[tauri::command]
fn finish_close(app:AppHandle,window:WebviewWindow)->Result<(),String>{if window.label()!="main" || !local(&window.url().map_err(|e|e.to_string())?){return Err("非法窗口".into());}app.state::<Closing>().0.store(true,Ordering::Release);app.exit(0);Ok(())}
fn main(){
 let app=tauri::Builder::default().plugin(tauri_plugin_single_instance::init(|app,_,_|{if let Some(w)=app.get_webview_window("main"){let _=w.set_focus();}})).plugin(tauri_plugin_dialog::init()).plugin(tauri_plugin_updater::Builder::new().build()).manage(Closing(AtomicBool::new(false))).setup(|app|{
  let dir=app.path().resource_dir()?.join("resources");app.manage(Bridge::spawn(app.handle().clone(),&dir)?);
  make_window(app.handle(),"main","index.html","BioDownloader Lite",1280.,850.)?;Ok(())
 }).invoke_handler(tauri::generate_handler![core_call,finish_close,update::update_mode,update::check_stable_update,update::install_stable_update]).build(tauri::generate_context!()).expect("初始化桌面窗口失败");
 app.run(|app,event|match event{
  tauri::RunEvent::WindowEvent{label,event:tauri::WindowEvent::CloseRequested{api,..},..} if label=="main"&&!app.state::<Closing>().0.load(Ordering::Acquire)=>{api.prevent_close();let _=app.emit_to("main","save-before-close",());},
  tauri::RunEvent::WindowEvent{label,event:tauri::WindowEvent::Destroyed,..} if label=="speedtest"=>retire_speedtest(app),
  tauri::RunEvent::ExitRequested{code:None,api,..} if !app.state::<Closing>().0.load(Ordering::Acquire)=>{api.prevent_exit();let _=app.emit_to("main","save-before-close",());},
  tauri::RunEvent::Exit=>{if let Some(b)=app.try_state::<Bridge>(){b.shutdown();}},_=>{}
 });
}
