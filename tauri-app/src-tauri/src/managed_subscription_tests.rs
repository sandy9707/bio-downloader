use super::*;
const V: &str = "proxies:\n- name: synthetic\n  type: vless\n  server: example.test\n  port: 443\n  uuid: 00000000-0000-4000-8000-000000000001\n  tls: true\n  flow: xtls-rprx-vision\n  servername: example.test\n  client-fingerprint: chrome\n  skip-cert-verify: false\n  reality-opts:\n    public-key: AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\n    short-id: 0123abcd\n";
#[test]
fn reality_projection_and_authority_removal() {
 let input=format!("{V}rules: [MATCH,DIRECT]\ndns: {{enable: true}}\nproxy-providers: {{evil: {{url: https://example.test}}}}\n");
 let n=parse(input.as_bytes()).unwrap(); assert_eq!(n.counts(),(1,0));
 assert_eq!(n.0[0]["tls"],true);assert_eq!(n.0[0]["skip-cert-verify"],false);
 assert_eq!(n.0[0]["name"],"node-0");assert!(n.0[0].get("rules").is_none());
 assert_eq!(format!("{n:?}"),"Nodes([redacted])");
}
#[test]
fn ordinary_tls_and_trojan_preserve_explicit_tunnel_cert_flag() {
 let ordinary=V.split("  reality-opts:").next().unwrap().replace("skip-cert-verify: false","skip-cert-verify: true");
 let trojan="- name: synthetic2\n  type: trojan\n  server: example.test\n  port: 443\n  password: synthetic-only\n  sni: example.test\n  skip-cert-verify: true\n";
 let n=parse(format!("{ordinary}{trojan}").as_bytes()).unwrap();assert_eq!(n.counts(),(2,2));
 assert!(n.0.iter().all(|v|v["skip-cert-verify"]==true));
}
#[test]
fn exact_reality_and_tls_contract_rejects_invalid_fields() {
 for (a,b) in [("0123abcd","abc"),("0123abcd","0123456789abcdef00"),("0123abcd","xx"),("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB"),("tls: true","tls: false"),("xtls-rprx-vision","unknown"),("client-fingerprint: chrome","client-fingerprint: random"),("example.test","bad/name"),("00000000-0000-4000-8000-000000000001","not-uuid"),("skip-cert-verify: false","skip-cert-verify: maybe")] { assert!(parse(V.replace(a,b).as_bytes()).is_err(),"case rejected"); }
 for extra in ["  network: ws\n","  dialer-proxy: evil\n","  plugin: evil\n","  certificate: external\n","  password: extraneous\n"] { assert!(parse(format!("{}{}",V.split("  reality-opts:").next().unwrap(),extra).as_bytes()).is_err()); }
 assert!(parse(V.replace("    short-id:","    injected: true\n    short-id:").as_bytes()).is_err());
}
#[test]
fn bounded_yaml_reader_stays_strict() {
 for input in ["proxies: &x []","proxies: !!seq []","proxies: []\nproxies: []","proxies: [*x]","proxies: []\n---\nproxies: []"] {assert!(parse(input.as_bytes()).is_err());}
 assert!(parse(&vec![b'a';1024*1024+1]).is_err());
 assert!(parse(format!("proxies: {}0{}","[".repeat(18),"]".repeat(18)).as_bytes()).is_err());
}
#[test]
fn legacy_ss_and_tcp_trojan_remain_supported() {
 let s="proxies:\n- name: synthetic\n  type: ss\n  server: example.test\n  port: 443\n  cipher: aes-128-gcm\n  password: synthetic-only\n";
 assert_eq!(parse(s.as_bytes()).unwrap().counts(),(1,0));
 let t=s.replace("type: ss","type: trojan").replace("  cipher: aes-128-gcm\n","  network: tcp\n");
 assert_eq!(parse(t.as_bytes()).unwrap().counts(),(1,0));
}
#[test]
fn vmess_and_mixed_unsupported_protocols_keep_valid_nodes() {
 let mixed="proxies:\n- name: vm\n  type: vmess\n  server: example.test\n  port: 443\n  uuid: 00000000-0000-4000-8000-000000000001\n  alterId: 0\n  cipher: auto\n  tls: false\n  skip-cert-verify: true\n  udp: true\n- name: exotic\n  type: wireguard\n  server: example.test\n  port: 443\n  password: synthetic-only\n";
 let n=parse(mixed.as_bytes()).unwrap();
 assert_eq!(n.counts(),(1,1));
 assert_eq!(n.0[0]["type"],"vmess");
 assert_eq!(n.0[0]["skip-cert-verify"],true);
}
#[test]
fn hysteria2_nodes_preserve_ports_sni_fingerprint_and_reject_invalid() {
 let hy2="proxies:\n- name: jp-hy2\n  type: hysteria2\n  server: hy2.example.test\n  port: 61000\n  ports: 61000-62000\n  mport: 61000-62000\n  password: synthetic-password\n  sni: hy2.example.test\n  fingerprint: 1d7995901a93bada6d17f10289441793e8ec54ee314d9f04f3a9d05daa622331\n  skip-cert-verify: true\n  udp: true\n";
 let n=parse(hy2.as_bytes()).unwrap();
 assert_eq!(n.counts(),(1,1));
 assert_eq!(n.0[0]["type"],"hysteria2");
 assert_eq!(n.0[0]["ports"],"61000-62000");
 assert_eq!(n.0[0]["skip-cert-verify"],true);
 assert!(parse(hy2.replace("61000-62000","61000;rm").as_bytes()).is_err());
 assert!(parse(hy2.replace("1d7995901a93bada6d17f10289441793e8ec54ee314d9f04f3a9d05daa622331","not-hex!").as_bytes()).is_err());
}
#[test]
fn live_mixed_vless_trojan_vmess_and_extra_ws_node_keeps_valid_nodes() {
 let mixed = format!(
  "{V}- name: non-reality\n  type: vless\n  server: hk2.example.test\n  port: 443\n  uuid: 00000000-0000-4000-8000-000000000002\n  tls: true\n  flow: xtls-rprx-vision\n  servername: example.test\n  skip-cert-verify: true\n  udp: true\n- name: tr\n  type: trojan\n  server: tr.example.test\n  port: 443\n  password: synthetic-only\n  sni: example.test\n  skip-cert-verify: true\n  udp: true\n- name: vm\n  type: vmess\n  server: vm.example.test\n  port: 8443\n  uuid: 00000000-0000-4000-8000-000000000003\n  alterId: 1\n  cipher: auto\n  tls: false\n  skip-cert-verify: false\n  udp: true\n- name: ws-unsupported\n  type: vmess\n  server: ws.example.test\n  port: 443\n  uuid: 00000000-0000-4000-8000-000000000004\n  alterId: 0\n  cipher: auto\n  tls: true\n  network: ws\n  ws-opts:\n    path: /ws\n"
 );
 let n = parse(mixed.as_bytes()).unwrap();
 assert_eq!(n.counts(), (4, 2));
}
