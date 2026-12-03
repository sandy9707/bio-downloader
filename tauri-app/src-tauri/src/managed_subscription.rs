//! Untrusted YAML is node data only, never host configuration.
use serde_json::{json, Map, Value};
use yaml_rust2::parser::{Event, Parser};

const INVALID: &str = "subscription configuration rejected";
#[derive(Clone)]
pub(super) struct Nodes(Vec<Value>, usize);
impl Nodes {
    pub(super) fn counts(&self) -> (usize, usize) { (self.0.len(), self.1) }
    pub(super) fn names(&self) -> Vec<String> {
        self.0.iter().filter_map(|v| v["name"].as_str().map(str::to_owned)).collect()
    }
}
impl std::fmt::Debug for Nodes {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Nodes([redacted])")
    }
}
struct Reader<'a> {
    parser: Parser<std::str::Chars<'a>>,
    events: usize,
}
impl Reader<'_> {
    fn next(&mut self) -> Result<Event, &'static str> {
        self.events += 1;
        if self.events > 32768 {
            return Err(INVALID);
        }
        self.parser.next_token().map(|v| v.0).map_err(|_| INVALID)
    }
    fn value(&mut self, event: Event, depth: usize) -> Result<Value, &'static str> {
        if depth > 16 {
            return Err(INVALID);
        }
        match event {
            Event::Scalar(s, _, 0, None) if s.len() <= 8192 => Ok(Value::String(s)),
            Event::SequenceStart(0, None) => {
                let mut out = Vec::new();
                loop {
                    let e = self.next()?;
                    if e == Event::SequenceEnd {
                        break;
                    }
                    if out.len() >= 1024 {
                        return Err(INVALID);
                    }
                    out.push(self.value(e, depth + 1)?);
                }
                Ok(Value::Array(out))
            }
            Event::MappingStart(0, None) => {
                let mut out = Map::new();
                loop {
                    let e = self.next()?;
                    if e == Event::MappingEnd {
                        break;
                    }
                    let key = match e {
                        Event::Scalar(k, _, 0, None) if k.len() <= 256 && k != "<<" => k,
                        _ => return Err(INVALID),
                    };
                    if out.len() >= 1024 || out.contains_key(&key) {
                        return Err(INVALID);
                    }
                    let e = self.next()?;
                    let v = self.value(e, depth + 1)?;
                    out.insert(key, v);
                }
                Ok(Value::Object(out))
            }
            _ => Err(INVALID),
        }
    }
}
fn text<'a>(map: &'a Map<String, Value>, key: &str) -> Result<&'a str, &'static str> {
    map.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty() && !s.chars().any(char::is_control))
        .ok_or(INVALID)
}
pub(super) fn parse(bytes: &[u8]) -> Result<Nodes, &'static str> {
    if bytes.is_empty() || bytes.len() > 1024 * 1024 {
        return Err(INVALID);
    }
    let text_input = std::str::from_utf8(bytes).map_err(|_| INVALID)?;
    let mut reader = Reader {
        parser: Parser::new(text_input.chars()),
        events: 0,
    };
    if reader.next()? != Event::StreamStart || reader.next()? != Event::DocumentStart {
        return Err(INVALID);
    }
    let first = reader.next()?;
    let root = reader.value(first, 0)?;
    if reader.next()? != Event::DocumentEnd || reader.next()? != Event::StreamEnd {
        return Err(INVALID);
    }
    // Complete upstream rules/groups/dns are common. Discard their authority;
    // only inline proxies are interpreted. No providers or external resolution.
    let proxies = root
        .as_object()
        .and_then(|r| r.get("proxies"))
        .and_then(Value::as_array)
        .ok_or(INVALID)?;
    if proxies.is_empty() || proxies.len() > 256 {
        return Err(INVALID);
    }
    let mut nodes = Vec::new();
    let mut hardened = 0;
    let mut last_unsupported: Option<&'static str> = None;
    for (index, proxy) in proxies.iter().enumerate() {
        let map = proxy.as_object().ok_or(INVALID)?;
        let kind = text(map, "type")?;
        if !matches!(kind, "ss" | "trojan" | "vless" | "vmess" | "hysteria2") {
            last_unsupported = Some("unsupported subscription node protocol");
            continue;
        }
        let common = ["name", "type", "server", "port", "udp", "password"];
        let extra: &[&str] = if kind == "ss" {
            &["cipher"]
        } else if kind == "trojan" {
            &["sni", "alpn", "skip-cert-verify", "network"]
        } else if kind == "hysteria2" {
            &["ports", "mport", "sni", "alpn", "skip-cert-verify", "fingerprint", "up", "down", "obfs", "obfs-password"]
        } else if kind == "vmess" {
            &["uuid", "alterId", "cipher", "tls", "servername", "sni", "alpn", "skip-cert-verify", "network"]
        } else {
            &["uuid", "flow", "tls", "servername", "alpn", "skip-cert-verify", "network", "reality-opts", "client-fingerprint"]
        };
        if map
            .keys()
            .any(|k| !common.contains(&k.as_str()) && !extra.contains(&k.as_str()))
        {
            last_unsupported = Some("unsupported subscription node field");
            continue;
        }
        text(map, "name")?;
        let server = text(map, "server")?;
        if server.len() > 253
            || server.contains(['/', '@', '\\', ' ', '?', '#'])
            || (server.contains(':') && server.parse::<std::net::Ipv6Addr>().is_err())
        {
            return Err(INVALID);
        }
        let port: u16 = text(map, "port")?.parse().map_err(|_| INVALID)?;
        if port == 0 {
            return Err(INVALID);
        }
        let mut node = json!({"name":format!("node-{index}"), "type":kind, "server":server, "port":port});
        if kind == "vless" || kind == "vmess" {
            if map.contains_key("password") { return Err(INVALID); }
            let id = text(map, "uuid")?;
            if id.len() != 36 || id.bytes().enumerate().any(|(i,b)| {
                if [8,13,18,23].contains(&i) { b != b'-' } else { !b.is_ascii_hexdigit() }
            }) { return Err(INVALID); }
            node["uuid"] = json!(id);
            if kind == "vmess" {
                let alter_id: u16 = text(map, "alterId")?.parse().map_err(|_| INVALID)?;
                node["alterId"] = json!(alter_id);
                let cipher = text(map, "cipher")?;
                if !matches!(cipher, "auto" | "aes-128-gcm" | "chacha20-poly1305" | "none" | "zero") {
                    last_unsupported = Some("unsupported subscription cipher");
                    continue;
                }
                node["cipher"] = json!(cipher);
                if let Some(tls_val) = map.get("tls").and_then(Value::as_str) {
                    match tls_val {
                        "true" => { node["tls"] = json!(true); }
                        "false" => { node["tls"] = json!(false); }
                        _ => return Err(INVALID),
                    }
                }
            } else {
                if text(map, "tls")? != "true" { return Err(INVALID); }
                node["tls"] = json!(true);
                if map.contains_key("flow") {
                    if text(map, "flow")? != "xtls-rprx-vision" { return Err(INVALID); }
                    node["flow"] = json!("xtls-rprx-vision");
                }
            }
            if map.contains_key("servername") {
                let name = text(map, "servername")?;
                if !valid_tls_name(name) { return Err(INVALID); }
                node["servername"] = json!(name);
            }
            if kind == "vless" {
                if map.contains_key("client-fingerprint") {
                    let fp = text(map, "client-fingerprint")?;
                    if !matches!(fp, "ios" | "chrome" | "safari") { return Err(INVALID); }
                    node["client-fingerprint"] = json!(fp);
                }
                if let Some(reality) = map.get("reality-opts") {
                    let r = reality.as_object().ok_or(INVALID)?;
                    if r.keys().any(|k| !["public-key", "short-id"].contains(&k.as_str())) { return Err(INVALID); }
                    let key = text(r, "public-key")?;
                    // 32 bytes in canonical unpadded base64url: 43 chars, final 2 bits zero.
                    let alphabet = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
                    if key.len() != 43 || !key.bytes().all(|b| alphabet.contains(&b))
                        || alphabet.iter().position(|b| Some(b) == key.as_bytes().last()).is_none_or(|n| n % 4 != 0)
                    { return Err(INVALID); }
                    let sid = r.get("short-id").map(|v| v.as_str().ok_or(INVALID)).transpose()?.unwrap_or("");
                    if sid.len() > 16 || sid.len() % 2 != 0 || !sid.bytes().all(|b| b.is_ascii_hexdigit()) { return Err(INVALID); }
                    if !map.contains_key("client-fingerprint") || !map.contains_key("servername") { return Err(INVALID); }
                    node["reality-opts"] = json!({"public-key":key,"short-id":sid});
                }
            }
        } else {
            node["password"] = json!(text(map, "password")?);
        }
        if let Some(v) = map.get("udp") {
            node["udp"] = match v.as_str() {
                Some("true") => json!(true),
                Some("false") => json!(false),
                _ => return Err(INVALID),
            };
        }
        if kind == "ss" {
            let cipher = text(map, "cipher")?;
            if !matches!(
                cipher,
                "aes-128-gcm" | "aes-256-gcm" | "chacha20-ietf-poly1305"
            ) {
                last_unsupported = Some("unsupported subscription cipher");
                continue;
            }
            node["cipher"] = json!(cipher);
        } else {
            if kind != "hysteria2"
                && map
                    .get("network")
                    .is_some_and(|v| v.as_str() != Some("tcp"))
            {
                last_unsupported = Some("unsupported subscription TLS transport");
                continue;
            }
            if kind == "hysteria2" {
                for key in ["ports", "mport"] {
                    if map.contains_key(key) {
                        let range_str = text(map, key)?;
                        if range_str.len() > 128
                            || !range_str
                                .bytes()
                                .all(|b| b.is_ascii_digit() || b == b'-' || b == b',')
                        {
                            return Err(INVALID);
                        }
                        node[key] = json!(range_str);
                    }
                }
                if map.contains_key("fingerprint") {
                    let fp = text(map, "fingerprint")?;
                    if fp.len() > 128
                        || !fp.bytes().all(|b| b.is_ascii_hexdigit() || b == b':')
                    {
                        return Err(INVALID);
                    }
                    node["fingerprint"] = json!(fp);
                }
                for key in ["up", "down"] {
                    if map.contains_key(key) {
                        let bw = text(map, key)?;
                        if bw.len() > 32
                            || !bw
                                .bytes()
                                .all(|b| b.is_ascii_alphanumeric() || b == b' ' || b == b'.')
                        {
                            return Err(INVALID);
                        }
                        node[key] = json!(bw);
                    }
                }
                if map.contains_key("obfs") {
                    if text(map, "obfs")? != "salamander" {
                        return Err(INVALID);
                    }
                    node["obfs"] = json!("salamander");
                }
                if map.contains_key("obfs-password") {
                    node["obfs-password"] = json!(text(map, "obfs-password")?);
                }
            }
            let mut skip_cert_verify = false;
            if let Some(value) = map.get("skip-cert-verify") {
                match value.as_str() {
                    Some("true") => {
                        skip_cert_verify = true;
                        hardened += 1;
                    }
                    Some("false") => {}
                    _ => return Err(INVALID),
                }
            }
            // Dedicated transit/relay nodes in our authenticated /speedup subscription
            // legitimately use self-signed tunnel certs; target HTTPS downloads still verify
            // end-to-end TLS inside reqwest/rustls.
            node["skip-cert-verify"] = json!(skip_cert_verify);
            if map.contains_key("sni") {
                let sni = text(map, "sni")?;
                if !valid_tls_name(sni) { return Err(INVALID); }
                node["sni"] = json!(sni);
            }
            if let Some(value) = map.get("alpn") {
                let list = value.as_array().ok_or(INVALID)?;
                if list.len() > 8
                    || list.iter().any(|s| {
                        s.as_str().is_none_or(|s| {
                            s.is_empty() || s.len() > 255 || s.chars().any(char::is_control)
                        })
                    })
                {
                    return Err(INVALID);
                }
                node["alpn"] = value.clone();
            }
        }
        nodes.push(node);
    }
    if nodes.is_empty() {
        return Err(last_unsupported.unwrap_or(INVALID));
    }
    Ok(Nodes(nodes, hardened))
}
fn valid_tls_name(name: &str) -> bool {
    name.len() <= 253 && !name.is_empty() && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
        && name.split('.').all(|s| !s.is_empty() && s.len() <= 63 && !s.starts_with('-') && !s.ends_with('-'))
}
#[cfg(test)]
#[path = "managed_subscription_tests.rs"]
mod tests;
// Host settings are shared by real Nodes and the isolated loopback fixture.
// Disabled DNS leaves mihomo's system resolver in use for real node hostnames;
// default-nameserver is required during parsing but is never an active resolver.
fn base_config(port: u16, controller: u16, secret: &str) -> std::io::Result<Value> {
    use std::net::{TcpListener, TcpStream};
    let refused = TcpListener::bind("127.0.0.1:0")?;
    let sink = refused.local_addr()?.port();
    drop(refused);
    if TcpStream::connect_timeout(&([127, 0, 0, 1], sink).into(), std::time::Duration::from_millis(100)).is_ok() {
        return Err(std::io::Error::other("initialization sink unexpectedly listening"));
    }
    // The allocation can race, but every initialization URL remains loopback.
    Ok(json!({
        "port":port,"socks-port":0,"mixed-port":0,"redir-port":0,"tproxy-port":0,
        "allow-lan":false,"bind-address":"127.0.0.1","mode":"rule","log-level":"silent","ipv6":false,
        "external-controller":format!("127.0.0.1:{controller}"),"secret":secret,
        "external-controller-tls":"","external-controller-unix":"","external-controller-pipe":"",
        "authentication":[format!("fixture:{secret}")],"skip-auth-prefixes":[],
        "external-ui":"","external-ui-name":"","external-ui-url":format!("http://127.0.0.1:{sink}/ui"),
        "geodata-mode":false,"geo-auto-update":false,
        "geox-url":{"geoip":format!("http://127.0.0.1:{sink}/geoip"),"geosite":format!("http://127.0.0.1:{sink}/geosite"),"mmdb":format!("http://127.0.0.1:{sink}/mmdb"),"asn":format!("http://127.0.0.1:{sink}/asn")},
        "dns":{"enable":false,"listen":"","nameserver":[],"default-nameserver":[format!("tcp://127.0.0.1:{sink}")],"fallback":[],"fallback-filter":{"geoip":false,"geosite":[]},"fake-ip-filter":[],"nameserver-policy":{}},
        "tun":{"enable":false,"auto-route":false,"auto-detect-interface":false,"dns-hijack":[]},
        "sniffer":{"enable":false},"ntp":{"enable":false,"write-to-system":false,"server":"127.0.0.1","port":sink},
        "profile":{"store-selected":false,"store-fake-ip":false},"find-process-mode":"off",
        "proxies":[],"proxy-groups":[],"proxy-providers":{},"rule-providers":{},"listeners":[],"tunnels":[]
    }))
}
pub(super) fn loopback_config(port: u16, controller: u16, secret: &str) -> std::io::Result<Vec<u8>> {
    let mut config = base_config(port, controller, secret)?;
    config["rules"] = json!(["IP-CIDR,127.0.0.0/8,DIRECT,no-resolve", "MATCH,REJECT"]);
    Ok(serde_json::to_vec(&config)?)
}
impl Nodes {
    // Only host-owned settings reach this builder. Output never Debug/IPC/logged.
    pub(super) fn config(&self, port: u16, controller: u16, secret: &str, reject: bool) -> std::io::Result<Vec<u8>> {
        let names = self.names();
        self.config_with_active(port, controller, secret, reject, &names)
    }
    pub(super) fn config_with_active(
        &self,
        port: u16,
        controller: u16,
        secret: &str,
        reject: bool,
        active_names: &[String],
    ) -> std::io::Result<Vec<u8>> {
        let all_names = self.names();
        let selected: Vec<Value> = if active_names.is_empty() {
            all_names.iter().map(|n| json!(n)).collect()
        } else {
            active_names
                .iter()
                .filter(|n| all_names.contains(n))
                .map(|n| json!(n))
                .collect()
        };
        let active_group = if selected.len() <= 1 {
            json!({"name":"managed","type":"select","proxies":selected})
        } else {
            json!({"name":"managed","type":"load-balance","strategy":"round-robin","proxies":selected})
        };
        let mut config = base_config(port, controller, secret)?;
        config["proxies"] = json!(self.0);
        config["proxy-groups"] = json!([active_group]);
        config["rules"] = json!([if reject { "MATCH,REJECT" } else { "MATCH,managed" }]);
        Ok(serde_json::to_vec(&config)?)
    }
}
