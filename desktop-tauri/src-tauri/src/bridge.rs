#[path = "process_tree.rs"]
mod process_tree;
use process_tree::ProcessTree;
use serde_json::{json, Value};
use std::{collections::HashMap, io::{BufRead, BufReader, Write}, path::Path, process::{Child,ChildStdin, Command, Stdio}, sync::{Arc,Mutex,atomic::{AtomicU64, Ordering}}, thread, time::Duration};
use tauri::{AppHandle, Emitter};
use tokio::sync::oneshot;

type Pending = Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value,String>>>>>;
pub struct Bridge { tree:ProcessTree, child: Mutex<Child>, stdin: Mutex<ChildStdin>, pending: Pending, next: AtomicU64 }
impl Bridge {
 pub fn spawn(app: AppHandle, root: &Path) -> std::io::Result<Self> {
  let mut command=Command::new(root.join(if cfg!(windows){"runtime.exe"}else{"runtime"}));
  command.arg("entry.cjs").current_dir(root).env_remove("NODE_OPTIONS").env_remove("NODE_PATH").env_remove("BUN_OPTIONS").stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::inherit());
  let (mut child,tree)=ProcessTree::spawn(&mut command)?; let stdin=child.stdin.take().unwrap(); let stdout=child.stdout.take().unwrap();
  let pending:Pending=Default::default(); let readers=pending.clone();
  thread::spawn(move || {for line in BufReader::new(stdout).lines().map_while(Result::ok) {let Ok(frame)=serde_json::from_str::<Value>(&line) else {continue};
   if let Some(id)=frame["id"].as_u64() { if let Some(tx)=readers.lock().unwrap().remove(&id){let _=tx.send(if frame.get("error").is_some(){Err(frame["error"]["message"].as_str().unwrap_or("请求失败").to_string())}else{Ok(frame["result"].clone())});}}
   else if frame["event"].is_string(){let _=app.emit("core-event",frame);}
  }
  for (_,tx) in readers.lock().unwrap().drain(){let _=tx.send(Err("下载服务已退出".into()));}
  });
  Ok(Self{tree,child:Mutex::new(child),stdin:Mutex::new(stdin),pending,next:AtomicU64::new(1)})
 }
 pub async fn call(&self,channel:String,payload:Value)->Result<Value,String>{
  if self.child.lock().unwrap().try_wait().map_err(|e|e.to_string())?.is_some(){return Err("下载服务已退出".into())}
  let id=self.next.fetch_add(1,Ordering::Relaxed);let (tx,rx)=oneshot::channel();self.pending.lock().unwrap().insert(id,tx);
  let result=writeln!(self.stdin.lock().unwrap(),"{}",json!({"id":id,"channel":channel,"payload":payload}));
  if result.is_err(){self.pending.lock().unwrap().remove(&id);return Err("下载服务连接中断".into())}rx.await.map_err(|_|"下载服务已退出".to_owned())?
 }
 pub fn shutdown(&self){let mut child=self.child.lock().unwrap();let _=writeln!(self.stdin.lock().unwrap(),"{{\"shutdown\":true}}");
  for _ in 0..40{if child.try_wait().ok().flatten().is_some(){break}thread::sleep(Duration::from_millis(50));}
  self.tree.terminate();
  if child.try_wait().ok().flatten().is_none(){let _=child.kill();}let _=child.wait();
 }
}
