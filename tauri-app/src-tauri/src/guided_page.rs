use reqwest::{header::CONTENT_TYPE, redirect::Policy, Url};
use std::{net::IpAddr, time::Duration};

const LIMIT: usize = 1024 * 1024;

fn public_ip(ip: IpAddr) -> bool {
    let IpAddr::V4(v) = ip else { return false };
    let [a, b, c, _] = v.octets();
    !matches!(a, 0 | 10 | 127 | 224..=255)
        && !(a == 100 && (64..=127).contains(&b))
        && !(a == 169 && b == 254)
        && !(a == 172 && (16..=31).contains(&b))
        && !(a == 192 && (b == 168 || b == 0 || (b == 88 && c == 99)))
        && !(a == 198 && (b == 18 || b == 19 || (b == 51 && c == 100)))
        && !(a == 203 && b == 0 && c == 113)
}

async fn fetch_page(input: String) -> Result<String, String> {
    let url = Url::parse(&input).map_err(|_| "请输入完整网页地址")?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || input.len() > 4096
        || url.fragment().is_some()
        || !url.query_pairs().all(|(k, v)| {
            matches!(k.as_ref(), "acc" | "term" | "id" | "page" | "record") && v.len() <= 128
        })
    {
        return Err("仅支持普通 HTTP(S) 网页及公开编号参数".into());
    }
    let host = url
        .domain()
        .filter(|h| {
            h.contains('.')
                && !h.ends_with('.')
                && !h.ends_with(".local")
                && !h.ends_with(".localhost")
                && !h.ends_with(".internal")
        })
        .ok_or("请输入公网域名")?
        .to_owned();
    if !matches!(
        host.as_str(),
        "www.ncbi.nlm.nih.gov"
            | "ftp.ncbi.nlm.nih.gov"
            | "www.ebi.ac.uk"
            | "ftp.sra.ebi.ac.uk"
            | "ftp.ebi.ac.uk"
            | "ngdc.cncb.ac.cn"
            | "download.cncb.ac.cn"
            | "download.big.ac.cn"
            | "zenodo.org"
            | "sra-pub-run-odp.s3.amazonaws.com"
    ) {
        return Err("其他网站请在浏览器复制网页 HTML 或文件链接，粘贴到下方提取".into());
    }
    let addresses: Vec<_> =
        tokio::net::lookup_host((host.as_str(), url.port_or_known_default().unwrap()))
            .await
            .map_err(|_| "无法解析网页域名")?
            .collect();
    let addr = addresses
        .iter()
        .find(|a| public_ip(a.ip()))
        .ok_or("网页没有可用的公网 IPv4 地址")?;
    if addresses.iter().any(|a| a.is_ipv4() && !public_ip(a.ip())) {
        return Err("网页域名包含非公网地址".into());
    }
    // Pin the vetted socket address for this request, including TLS hostname verification.
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(Policy::none())
        .resolve(&host, *addr)
        .timeout(Duration::from_secs(8))
        .build()
        .map_err(|_| "无法创建网页连接")?;
    let mut response = client
        .get(url)
        .send()
        .await
        .map_err(|_| "网页读取失败，可改为粘贴网页 HTML")?;
    if !response.status().is_success() {
        return Err(format!(
            "网页返回 HTTP {}，请使用最终公开页面地址",
            response.status().as_u16()
        ));
    }
    let mime = response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim();
    if !matches!(mime, "text/html" | "application/xhtml+xml" | "text/plain") {
        return Err("该地址没有返回网页或文本".into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "网页读取中断")? {
        if bytes.len() + chunk.len() > LIMIT {
            return Err("网页超过 1 MiB，请粘贴需要提取的部分".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

#[tauri::command]
pub async fn read_guided_public_page(url: String) -> Result<String, String> {
    tokio::time::timeout(Duration::from_secs(10), fetch_page(url))
        .await
        .map_err(|_| "网页读取超时")?
}
