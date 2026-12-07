use reqwest::header::{CONTENT_TYPE, RANGE};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

static ACTIVE: AtomicBool = AtomicBool::new(false);
const LIMIT: u64 = 4 * 1024 * 1024;
struct Active;
impl Drop for Active {
    fn drop(&mut self) {
        ACTIVE.store(false, Ordering::Release);
    }
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Target {
    Network,
    Sra,
    Ebi,
    Cncb,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Sample {
    bytes: u64,
    elapsed_seconds: f64,
    bytes_per_second: f64,
    accelerated: bool,
}

#[tauri::command]
pub(crate) async fn measure_direct_speed(
    transfers: tauri::State<'_, Arc<crate::transfers::TransferService>>,
    target: Target,
) -> Result<Sample, String> {
    if ACTIVE
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return Err("已有测速正在进行".into());
    }
    let _active = Active;
    let (url, use_accelerator) = match target {
        Target::Network => (
            "https://cdn.npmmirror.com/binaries/node/v20.11.0/node-v20.11.0-darwin-arm64.tar.gz",
            false,
        ),
        Target::Sra => (
            "https://sra-pub-run-odp.s3.amazonaws.com/sra/SRR390728/SRR390728",
            true,
        ),
        Target::Ebi => (
            "https://ftp.sra.ebi.ac.uk/vol1/fastq/SRR390/SRR390728/SRR390728_1.fastq.gz",
            true,
        ),
        Target::Cncb => (
            "https://download.cncb.ac.cn/gsa/CRA002032/CRR077958/CRR077958_f1.fastq.gz",
            false,
        ),
    };
    let active_proxy = if use_accelerator {
        transfers.route_owner().active_proxy_url()
    } else {
        None
    };
    let mut builder = reqwest::Client::builder()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::limited(3))
        .connect_timeout(Duration::from_secs(6))
        .timeout(Duration::from_secs(14));
    let accelerated = if let Some(proxy_url) = active_proxy.as_deref() {
        let proxy = reqwest::Proxy::all(proxy_url).map_err(|_| "加速代理地址无效")?;
        builder = builder.proxy(proxy);
        true
    } else {
        builder = builder.no_proxy();
        false
    };
    let client = builder.build().map_err(|_| "测速连接初始化失败")?;
    let start = Instant::now();
    let mut response = client
        .get(url)
        .header(RANGE, format!("bytes=0-{}", LIMIT - 1))
        .send()
        .await
        .map_err(|e| {
            let detail = e.to_string().to_ascii_lowercase();
            if accelerated
                && (detail.contains("10013")
                    || detail.contains("refused")
                    || detail.contains("reset")
                    || detail.contains("proxy"))
            {
                "加速通道连接异常（若本机开启了第三方代理软件的 TUN 模式，请先关闭 TUN 模式后重试）".to_owned()
            } else {
                "无法连接测速地址，请稍后重试".to_owned()
            }
        })?;
    if !matches!(response.status().as_u16(), 200 | 206) {
        return Err(format!("测速源返回 HTTP {}", response.status().as_u16()));
    }
    if response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.starts_with("text/") || v.contains("json") || v.contains("xml"))
    {
        return Err("测速源返回非文件内容".into());
    }
    let mut bytes = 0u64;
    while bytes < LIMIT {
        match response.chunk().await {
            Ok(Some(chunk)) => bytes += (chunk.len() as u64).min(LIMIT - bytes),
            Ok(None) => break,
            Err(e) if e.is_timeout() && bytes > 0 => break,
            Err(_) => return Err("测速传输中断，请重试".into()),
        }
    }
    if bytes == 0 {
        return Err("未收到测速数据".into());
    }
    let elapsed_seconds = start.elapsed().as_secs_f64().max(0.001);
    Ok(Sample {
        bytes,
        elapsed_seconds,
        bytes_per_second: bytes as f64 / elapsed_seconds,
        accelerated,
    })
}
