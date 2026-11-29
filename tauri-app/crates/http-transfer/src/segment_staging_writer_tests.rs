use super::*;
use std::{
    future::Future,
    path::{Component, Path},
    sync::atomic::{AtomicU64, Ordering},
    task::Poll,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};
const T:&str="/Volumes/lev/Documents/app/闲鱼业务/20260712_生信原始数据下载器/.agents/pro-tauri-3.0.0-20261121";
static SERIAL: AtomicU64 = AtomicU64::new(0);

// Real stage pipeline inputs only; no assembly proof or disk proof mint.
async fn assembly_pair<'o, 'r>(l: &TcpListener, o: &'o OwnedProbedResource, root: &'r FreshRoot<'r>, t: &CancellationToken) -> HeldPair<'o, 'r> {
    let (plan, ranges) = o.stage_plan(policy(), t).unwrap();
    let parts = staged_pair_inputs(l, o, root, t, ranges).await;
    pair_consume(o, root, plan, parts).unwrap()
}

#[tokio::test]
async fn staged_assembly_signed_inode_mutation() {
    bounded(async {
        for slot in 0..2 {
            let (l, o) = setup().await;
            let own = owner(); let t = CancellationToken::new(); let root = own.fresh_root(&t).unwrap();
            let pair = assembly_pair(&l, &o, &root, &t).await;
            let old = pair.segments[slot]._inode;
            // Actual OS same-inode, same-length modification AFTER real signing.
            use std::os::unix::fs::FileExt;
            pair.segments[slot]._file.write_at(b"X", 0).unwrap();
            assert_eq!(identity(&pair.segments[slot]._file).unwrap(), old);
            assert!(matches!(pair.assemble(None, &t), Err(AssemblyError::SourceDigestMismatch)));
            let f = open_at(&root.dir, &name("assembly.tmp"), libc::O_RDONLY, 0).unwrap();
            assert_eq!(f.metadata().unwrap().len(), if slot == 0 {3} else {5});
            for n in ["seg-0.part", "seg-1.part"] { assert!(open_at(&root.dir, &name(n), libc::O_RDONLY, 0).is_ok()); }
            idle(&o);
        }
    }).await;
}
fn owner() -> SyntheticTempOwner {
    // Fixed trusted anchor only; every component opened relative to the previous
    // held directory with NOFOLLOW. No canonicalize or environment-selected path.
    let mut anchor = File::open("/").unwrap();
    let mut anchor_chain = Vec::new();
    for c in Path::new(T).components() {
        if let Component::Normal(c) = c {
            let n = CString::new(c.as_encoded_bytes()).unwrap();
            let next = open_at(&anchor, &n, libc::O_RDONLY | libc::O_DIRECTORY, 0).unwrap();
            anchor_chain.push((anchor, n, next.try_clone().unwrap()));
            anchor = next;
        }
    }
    let label = format!(
        "staging-case-{}-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos(),
        SERIAL.fetch_add(1, Ordering::Relaxed)
    );
    let parent_name = name(&label);
    let parent = new_dir(&anchor, &parent_name).unwrap();
    // One new index per owner, exclusive; never mutate/clean an older index.
    let mut index = open_at(
        &anchor,
        &name(&format!("{label}.index")),
        libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL,
        0o600,
    )
    .unwrap();
    writeln!(
        index,
        "{T}/{label}\n{T}/{label}/run\n{T}/{label}/run/seg-0.part\n{T}/{label}/run/seg-1.part\n{T}/{label}/run/retained.part\n{T}/{label}/retained-root\n{T}/{label}/retained-root/seg-0.part\n{T}/{label}/retained-root/retained.part\n{T}/{label}/run/assembly.tmp\n{T}/{label}/retained-root/seg-1.part\n{T}/{label}/retained-root/assembly.tmp"
    )
    .unwrap();
    SyntheticTempOwner {
        anchor,
        anchor_chain,
        parent,
        parent_name,
    }
}
#[tokio::test]
async fn staged_assembly_real_reverse_no_md5() {
    bounded(async {
        let (l,o)=setup().await; let own=owner(); let t=CancellationToken::new(); let root=own.fresh_root(&t).unwrap();
        let mut run=Box::pin(o.stage_two_held(&root,policy(),&t));
        let mut sockets=Vec::new();
        for _ in 0..2 {sockets.push(tokio::select! {r=&mut run=>{let _=r;panic!("early")},v=request(&l)=>v});}
        if !sockets[0].1.contains("range: bytes=0-2\r\n") {sockets.swap(0,1);}
        for (i,(s,_)) in sockets.iter_mut().enumerate() {header(s,if i==0 {"0-2"} else {"3-4"},"\"v\"").await;}
        sockets[0].0.write_all(b"3\r\nabc\r\n").await.unwrap();
        drive(run.as_mut(),||o.resource.bound.observed_chunks()==2).await;
        sockets[1].0.write_all(b"2\r\nde\r\n0\r\n\r\n").await.unwrap();
        drive(run.as_mut(),||o.resource.bound.current_budget().unwrap().leased==1).await;
        sockets[0].0.write_all(b"0\r\n\r\n").await.unwrap();
        let done=run.await.unwrap().assemble(None,&t).unwrap();
        assert_eq!(done.total(),5); assert_eq!(done.sha256(),&<[u8;32]>::from(Sha256::digest(b"abcde")));
        assert_eq!(done.md5_evidence(),Md5Evidence::NotRequested);
        assert_eq!(identity(&done._file).unwrap(),done._inode);
        assert_eq!(assembly_bytes(&root),b"abcde");
        for n in ["seg-0.part","seg-1.part"] {assert!(open_at(&root.dir,&name(n),libc::O_RDONLY,0).is_ok());}
        assert!(open_at(&root.dir,&name("final"),libc::O_RDONLY,0).is_err()); idle(&o);
    }).await;
}
fn assembly_bytes(root: &FreshRoot<'_>) -> Vec<u8> {
    let mut f=open_at(&root.dir,&name("assembly.tmp"),libc::O_RDONLY,0).unwrap(); let mut b=Vec::new(); f.read_to_end(&mut b).unwrap(); b
}
#[tokio::test]
async fn staged_assembly_expected_md5() {
    bounded(async {
        for good in [true,false] {
            let (l,o)=setup().await; let own=owner(); let t=CancellationToken::new(); let root=own.fresh_root(&t).unwrap();
            let pair=assembly_pair(&l,&o,&root,&t).await;
            let actual: [u8;16]=md5::Md5::digest(b"abcde").into();
            let r=pair.assemble(Some(if good {actual} else {[0;16]}),&t);
            if good {assert_eq!(r.unwrap().md5_evidence(),Md5Evidence::Verified{actual});}
            else {assert!(matches!(r,Err(AssemblyError::ExpectedMd5Mismatch)));}
            assert_eq!(assembly_bytes(&root),b"abcde"); idle(&o);
        }
    }).await;
}
#[tokio::test]
async fn staged_assembly_source_short_long_alias() {
    bounded(async {
        for case in ["short","long","alias"] {
            let (l,o)=setup().await; let own=owner(); let t=CancellationToken::new(); let root=own.fresh_root(&t).unwrap();
            let pair=assembly_pair(&l,&o,&root,&t).await;
            if case=="alias" {
                assert_eq!(unsafe {libc::linkat(root.dir.as_raw_fd(),name("seg-0.part").as_ptr(),root.dir.as_raw_fd(),name("retained.part").as_ptr(),0)},0);
            } else {pair.segments[0]._file.set_len(if case=="short" {2} else {4}).unwrap();}
            let r=pair.assemble(None,&t);
            assert!(matches!(r,Err(e) if e==if case=="alias" {AssemblyError::SourceIdentity} else {AssemblyError::SourceLengthMismatch}));
            if case=="alias" {assert!(open_at(&root.dir,&name("assembly.tmp"),libc::O_RDONLY,0).is_err());} else {assert!(assembly_bytes(&root).is_empty());}
        }
    }).await;
}
#[tokio::test]
async fn staged_assembly_existing_output() {
    bounded(async {
        for kind in ["file","symlink","directory"] {
            let (l,o)=setup().await; let own=owner(); let t=CancellationToken::new(); let root=own.fresh_root(&t).unwrap();
            let pair=assembly_pair(&l,&o,&root,&t).await;
            if kind=="file" {let mut f=open_at(&root.dir,&name("assembly.tmp"),libc::O_WRONLY|libc::O_CREAT|libc::O_EXCL,0o600).unwrap();f.write_all(b"marker").unwrap();}
            else if kind=="directory" {new_dir(&root.dir,&name("assembly.tmp")).unwrap();}
            else {assert_eq!(unsafe {libc::symlinkat(name("seg-0.part").as_ptr(),root.dir.as_raw_fd(),name("assembly.tmp").as_ptr())},0);}
            assert!(matches!(pair.assemble(None,&t),Err(AssemblyError::OutputExists)));
            if kind=="file" {assert_eq!(assembly_bytes(&root),b"marker");}
            assert_eq!(open_at(&root.dir,&name("seg-0.part"),libc::O_RDONLY,0).unwrap().metadata().unwrap().len(),3);
        }
    }).await;
}
#[tokio::test]
async fn staged_assembly_cancel_after_final_identity() {
    bounded(async {
        let (l, o) = setup().await;
        let own = owner();
        let t = CancellationToken::new();
        let root = own.fresh_root(&t).unwrap();
        let pair = assembly_pair(&l, &o, &root, &t).await;
        root.assembly_fault.set(AssemblyFault::CancelFinalIdentity);
        let result = pair.assemble(None, &t);
        assert!(t.is_cancelled());
        assert_eq!(assembly_bytes(&root), b"abcde");
        for (n, expected) in [("seg-0.part", b"abc".as_slice()), ("seg-1.part", b"de".as_slice())] {
            let mut f = open_at(&root.dir, &name(n), libc::O_RDONLY, 0).unwrap();
            let mut bytes = Vec::new();
            f.read_to_end(&mut bytes).unwrap();
            assert_eq!(bytes, expected);
        }
        idle(&o);
        assert!(open_at(&root.dir, &name("final"), libc::O_RDONLY, 0).is_err());
        eprintln!("final identity cancellation: result={}, complete tmp/parts retained, permits zero", if result.is_ok() { "Ok" } else { "Err" });
        assert!(matches!(result, Err(AssemblyError::Cancelled)), "expected Cancelled and no assembly proof");
    }).await;
}
#[tokio::test]
async fn staged_assembly_cancel_boundaries() {
    bounded(async {
        for fault in [AssemblyFault::None,AssemblyFault::CancelChunk,AssemblyFault::CancelSync,AssemblyFault::CancelReread] {
            let (l,o)=setup().await; let own=owner(); let t=CancellationToken::new(); let root=own.fresh_root(&t).unwrap();
            let pair=assembly_pair(&l,&o,&root,&t).await; root.assembly_fault.set(fault);
            if fault==AssemblyFault::None {t.cancel();}
            assert!(matches!(pair.assemble(None,&t),Err(AssemblyError::Cancelled)));
            if fault==AssemblyFault::None {assert!(open_at(&root.dir,&name("assembly.tmp"),libc::O_RDONLY,0).is_err());}
            else {assert_eq!(assembly_bytes(&root),if fault==AssemblyFault::CancelChunk {b"abc".as_slice()} else {b"abcde"});}
        }
    }).await;
}
#[tokio::test]
async fn staged_assembly_injected_io_and_output_tamper() {
    bounded(async {
        for (fault,error,len) in [(AssemblyFault::Write,AssemblyError::Write,1),(AssemblyFault::SourceRead,AssemblyError::SourceRead,0),(AssemblyFault::OutputRead,AssemblyError::OutputRead,5),(AssemblyFault::Flush,AssemblyError::Flush,5),(AssemblyFault::Sync,AssemblyError::SyncData,5),(AssemblyFault::Digest,AssemblyError::OutputDigestMismatch,5),(AssemblyFault::Short,AssemblyError::OutputLengthMismatch,0),(AssemblyFault::Long,AssemblyError::OutputLengthMismatch,6)] {
            let (l,o)=setup().await; let own=owner(); let t=CancellationToken::new(); let root=own.fresh_root(&t).unwrap();
            let pair=assembly_pair(&l,&o,&root,&t).await; root.assembly_fault.set(fault);
            assert!(matches!(pair.assemble(None,&t),Err(e) if e==error)); assert_eq!(assembly_bytes(&root).len(),len);
        }
    }).await;
}
#[tokio::test]
async fn staged_assembly_root_moved() {
    bounded(async {
        for after_sync in [false,true] {
            let (l,o)=setup().await; let own=owner(); let t=CancellationToken::new(); let root=own.fresh_root(&t).unwrap();
            let pair=assembly_pair(&l,&o,&root,&t).await;
            if after_sync {root.assembly_fault.set(AssemblyFault::RootMoved);}
            else {assert_eq!(unsafe {libc::renameat(own.parent.as_raw_fd(),name("run").as_ptr(),own.parent.as_raw_fd(),name("retained-root").as_ptr())},0);}
            assert!(matches!(pair.assemble(None,&t),Err(AssemblyError::RootIdentity)));
            if after_sync {assert_eq!(assembly_bytes(&root),b"abcde");}
            else {assert!(open_at(&root.dir,&name("assembly.tmp"),libc::O_RDONLY,0).is_err());}
        }
    }).await;
}
async fn request(l: &TcpListener) -> (TcpStream, String) {
    let (mut s, _) = l.accept().await.unwrap();
    let mut b = Vec::new();
    while !b.ends_with(b"\r\n\r\n") {
        b.push(s.read_u8().await.unwrap());
        assert!(b.len() < 8192);
    }
    let h = String::from_utf8(b).unwrap().to_ascii_lowercase();
    assert!(
        h.starts_with("get /synthetic?fixture=ordinary http/1.1\r\n"),
        "actual synthetic request: {h:?}"
    );
    assert!(
        h.contains("accept-encoding: identity\r\n"),
        "actual synthetic request: {h:?}"
    );
    (s, h)
}
async fn header(s: &mut TcpStream, r: &str, tag: &str) {
    s.write_all(format!("HTTP/1.1 206 Synthetic\r\nContent-Range: bytes {r}/5\r\nETag: {tag}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n").as_bytes()).await.unwrap();
}
async fn setup() -> (TcpListener, OwnedProbedResource) {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let session = ExperimentalSession::new(2, 2, 2).unwrap();
    let r = session
        .register_resource(&format!(
            "http://127.0.0.1:{}/synthetic?fixture=ordinary",
            l.local_addr().unwrap().port()
        ))
        .unwrap();
    let t = CancellationToken::new();
    let (o, ()) = tokio::join!(r.probe(5, &t), async {
        let (mut s, h) = request(&l).await;
        assert!(h.contains("range: bytes=0-0\r\n"));
        header(&mut s, "0-0", "\"v\"").await;
        s.write_all(b"1\r\na\r\n0\r\n\r\n").await.unwrap();
    });
    (l, o.unwrap())
}
async fn bounded(f: impl Future<Output = ()>) {
    tokio::time::timeout(std::time::Duration::from_secs(8), f)
        .await
        .expect("finite fixture watchdog");
}
async fn drive<F: Future>(mut f: std::pin::Pin<&mut F>, p: impl Fn() -> bool) {
    std::future::poll_fn(|cx| {
        assert!(f.as_mut().poll(cx).is_pending());
        if p() {
            Poll::Ready(())
        } else {
            Poll::Pending
        }
    })
    .await;
}
fn idle(o: &OwnedProbedResource) {
    let b = o.resource.bound.current_budget().unwrap();
    assert_eq!((b.leased, b.reserved, b.queued), (0, 0, 0));
}
fn policy() -> crate::range_foundation::PlanPolicy {
    crate::range_foundation::PlanPolicy {
        enabled: true,
        min_chunk_size: 2,
        max_connections: 2,
    }
}
fn body(o: &OwnedProbedResource) -> ValidatedSegment<'_> {
    let m = ResponseMetadata {
        status: 206,
        content_ranges: &[b"bytes 0-2/5"],
        etags: &[b"\"v\""],
        content_lengths: &[],
        content_encodings: &[],
        redirected: false,
        challenge_or_access_denied: false,
        body_transformed: false,
    };
    let ticket = validate_segment(
        &o.capability,
        o.resource.bound.key(),
        ByteRange::new(0, 3).unwrap(),
        &m,
    )
    .unwrap();
    let mut v = SegmentBodyVerifier::new(ticket);
    v.push(b"abc").unwrap();
    v.finish_eof(false).unwrap()
}
#[tokio::test]
async fn m1_reverse_eof_independent_files() {
    bounded(async {
        let (l, o) = setup().await;
        let own = owner();
        let t = CancellationToken::new();
        let root = own.fresh_root(&t).unwrap();
        let mut run = Box::pin(o.stage_two(&root, policy(), &t));
        let mut sockets = Vec::new();
        for _ in 0..2 {
            let (s, h) =
                tokio::select! {r=&mut run=>{let _=r;panic!("early proof")},v=request(&l)=>v};
            assert!(h.contains("if-range: \"v\"\r\n"));
            sockets.push((s, h));
        }
        if !sockets[0].1.contains("range: bytes=0-2\r\n") {
            sockets.swap(0, 1);
        }
        assert!(sockets[1].1.contains("range: bytes=3-4\r\n"));
        header(&mut sockets[0].0, "0-2", "\"v\"").await;
        header(&mut sockets[1].0, "3-4", "\"v\"").await;
        sockets[0].0.write_all(b"3\r\nabc\r\n").await.unwrap();
        drive(run.as_mut(), || o.resource.bound.observed_chunks() == 2).await;
        sockets[1].0.write_all(b"2\r\nde\r\n").await.unwrap();
        drive(run.as_mut(), || o.resource.bound.observed_chunks() == 3).await;
        assert_eq!(o.resource.bound.current_budget().unwrap().leased, 2);
        sockets[1].0.write_all(b"0\r\n\r\n").await.unwrap();
        drive(run.as_mut(), || {
            o.resource.bound.current_budget().unwrap().leased == 1
        })
        .await;
        sockets[0].0.write_all(b"0\r\n\r\n").await.unwrap();
        let done = run.await.unwrap();
        assert_ne!(done[0].file_identity(), done[1].file_identity());
        assert_eq!((done[0].length(), done[1].length()), (3, 2));
        assert_eq!(
            done[0].disk_sha256(),
            &<[u8; 32]>::from(Sha256::digest(b"abc"))
        );
        assert_eq!(
            done[1].disk_sha256(),
            &<[u8; 32]>::from(Sha256::digest(b"de"))
        );
        idle(&o);
    })
    .await;
}
#[tokio::test]
async fn m2_metadata_body_rejections() {
    bounded(async {
        for case in ["tag", "short", "long", "extra", "transport"] {
            let (l, o) = setup().await;
            let own = owner();
            let t = CancellationToken::new();
            let root = own.fresh_root(&t).unwrap();
            let (result, ()) = tokio::join!(
                o.stage_segment(&root, ByteRange::new(0, 3).unwrap(), 0, &t),
                async {
                    let (mut s, _) = request(&l).await;
                    header(
                        &mut s,
                        "0-2",
                        if case == "tag" { "\"bad\"" } else { "\"v\"" },
                    )
                    .await;
                    let wire = match case {
                        "short" => b"1\r\na\r\n0\r\n\r\n".as_slice(),
                        "long" => b"4\r\nabcd\r\n0\r\n\r\n",
                        "extra" => b"3\r\nabc\r\n1\r\nx\r\n0\r\n\r\n",
                        "transport" => b"Z\r\n",
                        _ => b"",
                    };
                    let _ = s.write_all(wire).await;
                }
            );
            let expected = if case == "tag" {
                ReaderError::Metadata
            } else if case == "transport" {
                ReaderError::Transport
            } else {
                ReaderError::Body
            };
            assert!(matches!(result,Err(StagingError::Reader(e)) if e==expected));
            let part = open_at(&root.dir, &name("seg-0.part"), libc::O_RDONLY, 0);
            if case == "tag" {
                assert!(part.is_err());
            } else if case == "long" {
                assert_eq!(part.unwrap().metadata().unwrap().len(), 0);
            } else {
                assert!(part.is_ok());
            }
            idle(&o);
        }
    })
    .await;
}
#[tokio::test]
async fn m3_real_partial_write_and_sync_failures() {
    bounded(async {
        // Exercise write failure through the actual HTTP pump, not only a sink call.
        let (l, o) = setup().await;
        let own = owner();
        let t = CancellationToken::new();
        let root = own.fresh_root(&t).unwrap();
        root.fault.set(Fault::Write);
        let (result, ()) = tokio::join!(
            o.stage_segment(&root, ByteRange::new(0, 3).unwrap(), 0, &t),
            async {
                let (mut s, _) = request(&l).await;
                header(&mut s, "0-2", "\"v\"").await;
                s.write_all(b"3\r\nabc\r\n0\r\n\r\n").await.unwrap();
            }
        );
        assert!(matches!(result, Err(StagingError::Write)));
        assert_eq!(root.writes.get(), 1);
        idle(&o);
        assert_eq!(
            open_at(&root.dir, &name("seg-0.part"), libc::O_RDONLY, 0)
                .unwrap()
                .metadata()
                .unwrap()
                .len(),
            1
        );
        for fault in [Fault::Write, Fault::Flush, Fault::Sync] {
            let own = owner();
            let t = CancellationToken::new();
            let root = own.fresh_root(&t).unwrap();
            let mut sink = root.part(0).unwrap();
            sink.fault = fault;
            if fault == Fault::Write {
                assert_eq!(sink.write_accepted(b"abc"), Err(StagingError::Write));
                assert_eq!(sink.file.metadata().unwrap().len(), 1);
                assert_eq!(sink.writes, 1);
            } else {
                sink.write_accepted(b"abc").unwrap();
                let expected = if fault == Fault::Flush {
                    StagingError::Flush
                } else {
                    StagingError::SyncData
                };
                assert!(matches!(sink.verify(body(&o),&t),Err(e) if e==expected));
            }
            let mut f = open_at(&root.dir, &name("seg-0.part"), libc::O_RDONLY, 0).unwrap();
            let mut b = Vec::new();
            f.read_to_end(&mut b).unwrap();
            assert_eq!(
                b,
                if fault == Fault::Write {
                    b"a".as_slice()
                } else {
                    b"abc"
                }
            );
        }
    })
    .await;
}
#[tokio::test]
async fn m4_real_reread_tamper_and_faults() {
    bounded(async {
        let (_, o) = setup().await;
        for (fault, error) in [
            (Fault::Digest, StagingError::DigestMismatch),
            (Fault::Short, StagingError::LengthMismatch),
            (Fault::Long, StagingError::LengthMismatch),
            (Fault::Read, StagingError::Reread),
            (Fault::Change, StagingError::FileChanged),
        ] {
            let own = owner();
            let t = CancellationToken::new();
            let root = own.fresh_root(&t).unwrap();
            let mut sink = root.part(0).unwrap();
            sink.write_accepted(b"abc").unwrap();
            sink.fault = fault;
            assert!(matches!(sink.verify(body(&o),&t),Err(e) if e==error));
        }
    })
    .await;
}
#[tokio::test]
async fn m5_cancel_drop_preserves_parts_no_writer() {
    bounded(async {
        for outer in [false, true] {
            let (l, o) = setup().await;
            let own = owner();
            let t = CancellationToken::new();
            let root = own.fresh_root(&t).unwrap();
            let mut run = Box::pin(o.stage_two(&root, policy(), &t));
            let mut sockets = Vec::new();
            for _ in 0..2 {
                let (s, h) =
                    tokio::select! {r=&mut run=>{let _=r;panic!("early")},v=request(&l)=>v};
                sockets.push((s, h));
            }
            for (s, h) in &mut sockets {
                let first = h.contains("range: bytes=0-2\r\n");
                header(s, if first { "0-2" } else { "3-4" }, "\"v\"").await;
                s.write_all(b"1\r\na\r\n").await.unwrap();
            }
            drive(run.as_mut(), || o.resource.bound.observed_chunks() == 3).await;
            let writes = root.writes.get();
            assert_eq!(writes, 2);
            if outer {
                drop(run);
            } else {
                t.cancel();
                assert!(matches!(run.await, Err(StagingError::Cancelled)));
            }
            idle(&o);
            for i in 0..2 {
                let f = open_at(
                    &root.dir,
                    &name(&format!("seg-{i}.part")),
                    libc::O_RDONLY,
                    0,
                )
                .unwrap();
                assert_eq!(f.metadata().unwrap().len(), 1);
            }
            for (s, _) in &mut sockets {
                let _ = s.write_all(b"1\r\nz\r\n0\r\n\r\n").await;
            }
            tokio::task::yield_now().await;
            assert_eq!(root.writes.get(), writes);
            for i in 0..2 {
                let f = open_at(
                    &root.dir,
                    &name(&format!("seg-{i}.part")),
                    libc::O_RDONLY,
                    0,
                )
                .unwrap();
                assert_eq!(f.metadata().unwrap().len(), 1);
            }
        }
        let (_, o) = setup().await;
        for fault in [Fault::CancelSync, Fault::CancelRead] {
            let own = owner();
            let t = CancellationToken::new();
            let root = own.fresh_root(&t).unwrap();
            let mut sink = root.part(0).unwrap();
            sink.write_accepted(b"abc").unwrap();
            sink.fault = fault;
            assert!(matches!(
                sink.verify(body(&o), &t),
                Err(StagingError::Cancelled)
            ));
        }
        let own = owner();
        let t = CancellationToken::new();
        t.cancel();
        assert!(matches!(own.fresh_root(&t), Err(StagingError::Cancelled)));
    })
    .await;
}
#[test]
fn m6_exclusive_ownership_and_identity() {
    let own = owner();
    let t = CancellationToken::new();
    let root = own.fresh_root(&t).unwrap();
    assert!(matches!(own.fresh_root(&t), Err(StagingError::RootCreate)));
    let sink = root.part(0).unwrap();
    assert!(matches!(root.part(0), Err(StagingError::PartExists)));
    drop(sink);
    // Relative held-directory rename only within this newly minted synthetic root.
    assert_eq!(
        unsafe {
            libc::renameat(
                root.dir.as_raw_fd(),
                name("seg-0.part").as_ptr(),
                root.dir.as_raw_fd(),
                name("retained.part").as_ptr(),
            )
        },
        0
    );
    assert_eq!(
        unsafe {
            libc::symlinkat(
                name("retained.part").as_ptr(),
                root.dir.as_raw_fd(),
                name("seg-0.part").as_ptr(),
            )
        },
        0
    );
    assert!(matches!(root.part(0), Err(StagingError::PartExists)));
    assert!(open_at(&root.dir, &name("seg-0.part"), libc::O_RDONLY, 0).is_err());
    assert_eq!(
        unsafe {
            libc::renameat(
                own.parent.as_raw_fd(),
                name("run").as_ptr(),
                own.parent.as_raw_fd(),
                name("retained-root").as_ptr(),
            )
        },
        0
    );
    assert_eq!(root.check(), Err(StagingError::Identity));
    let own = owner();
    assert_eq!(unsafe { libc::fchmod(own.parent.as_raw_fd(), 0o755) }, 0);
    assert!(matches!(
        own.fresh_root(&t),
        Err(StagingError::RootOwnership)
    ));
}
#[tokio::test]
async fn m7_proof_borrows_owner_positive() {
    bounded(async {
        let (_, o) = setup().await;
        let own = owner();
        let t = CancellationToken::new();
        let root = own.fresh_root(&t).unwrap();
        let mut sink = root.part(0).unwrap();
        sink.write_accepted(b"abc").unwrap();
        let proof = sink.verify(body(&o), &t).unwrap();
        assert_eq!(proof.range(), ByteRange::new(0, 3).unwrap());
        assert_eq!(proof.length(), 3);
        root.bind_resource(o.resource.bound.key()).unwrap();
        let (_, other) = setup().await;
        assert!(matches!(
            other
                .stage_segment(&root, ByteRange::new(3, 5).unwrap(), 1, &t)
                .await,
            Err(StagingError::Identity)
        ));
        idle(&other);
    })
    .await;
}
#[tokio::test]
async fn m8_budget_platform_and_no_final() {
    bounded(async {
        assert_eq!(platform_gate(), Ok(()));
        let (_, o) = setup().await;
        let own = owner();
        let t = CancellationToken::new();
        let root = own.fresh_root(&t).unwrap();
        let mut p = policy();
        p.enabled = false;
        assert!(matches!(
            o.stage_two(&root, p, &t).await,
            Err(StagingError::Planning)
        ));
        assert!(open_at(&root.dir, &name("seg-0.part"), libc::O_RDONLY, 0).is_err());
        idle(&o);
    })
    .await;
}

#[tokio::test]
async fn staged_pair_reverse_eof_real_files() {
    bounded(async {
        let (l, o) = setup().await;
        let own = owner();
        let t = CancellationToken::new();
        let root = own.fresh_root(&t).unwrap();
        let mut run = Box::pin(o.stage_two_held(&root, policy(), &t));
        let mut sockets = Vec::new();
        for _ in 0..2 {
            let (s, h) =
                tokio::select! {r=&mut run=>{let _=r;panic!("early proof")},v=request(&l)=>v};
            assert!(h.contains("if-range: \"v\"\r\n"));
            sockets.push((s, h));
        }
        if !sockets[0].1.contains("range: bytes=0-2\r\n") {
            sockets.swap(0, 1);
        }
        assert!(sockets[1].1.contains("range: bytes=3-4\r\n"));
        header(&mut sockets[0].0, "0-2", "\"v\"").await;
        header(&mut sockets[1].0, "3-4", "\"v\"").await;
        sockets[0].0.write_all(b"3\r\nabc\r\n").await.unwrap();
        drive(run.as_mut(), || o.resource.bound.observed_chunks() == 2).await;
        sockets[1].0.write_all(b"2\r\nde\r\n").await.unwrap();
        drive(run.as_mut(), || o.resource.bound.observed_chunks() == 3).await;
        assert_eq!(o.resource.bound.current_budget().unwrap().leased, 2);
        sockets[1].0.write_all(b"0\r\n\r\n").await.unwrap();
        drive(run.as_mut(), || {
            o.resource.bound.current_budget().unwrap().leased == 1
        })
        .await;
        sockets[0].0.write_all(b"0\r\n\r\n").await.unwrap();
        let done = run.await.unwrap();
        assert_eq!(done.ranges(), [ByteRange::new(0,3).unwrap(), ByteRange::new(3,5).unwrap()]);
        assert_eq!(done.lengths(), [3,2]);
        assert_eq!(done.total(), 5);
        for (i, s) in done.segments.iter().enumerate() {
            assert_eq!(identity(&s._file).unwrap(), s._inode);
            assert!(std::ptr::eq(s._root, &root));
            assert_eq!(identity(&open_at(&root.dir, &name(&format!("seg-{i}.part")), libc::O_RDONLY, 0).unwrap()).unwrap(), s._inode);
        }
        assert_eq!(done.segments[0]._disk_sha, <[u8;32]>::from(Sha256::digest(b"abc")));
        assert_eq!(done.segments[1]._disk_sha, <[u8;32]>::from(Sha256::digest(b"de")));
        idle(&o);
    })
    .await;
}

// All pair inputs below originate from real HTTP -> sink -> sync -> reread.
async fn staged_pair_inputs<'o, 'r>(l: &TcpListener, o: &'o OwnedProbedResource, root: &'r FreshRoot<'r>, t: &CancellationToken, ranges: [ByteRange;2]) -> [SegmentDiskVerified<'o,'r>;2] {
    let (result, ()) = tokio::join!(o.stage_ranges(root, ranges, t), async {
        let mut sockets = Vec::new();
        for _ in 0..2 { sockets.push(request(l).await); }
        for (mut s,h) in sockets {
            let r = ranges.iter().find(|r| h.contains(&format!("range: bytes={}-{}\r\n",r.start(),r.end_exclusive()-1))).unwrap();
            header(&mut s, &format!("{}-{}",r.start(),r.end_exclusive()-1), "\"v\"").await;
            let bytes = &b"abcde"[r.start() as usize..r.end_exclusive() as usize];
            s.write_all(format!("{:x}\r\n",bytes.len()).as_bytes()).await.unwrap();
            s.write_all(bytes).await.unwrap();
            s.write_all(b"\r\n0\r\n\r\n").await.unwrap();
        }
    });
    result.unwrap()
}
#[tokio::test]
async fn staged_pair_real_consumption_and_private_faults() {
    bounded(async {
        for case in ["reverse", "root", "slot", "inode", "digest", "duplicate", "overlap", "gap"] {
            let (l,o)=setup().await;
            let own=owner(); let t=CancellationToken::new(); let root=own.fresh_root(&t).unwrap();
            let (plan,mut ranges)=o.stage_plan(policy(),&t).unwrap();
            match case {
                "duplicate"=>ranges[1]=ranges[0],
                "overlap"=>ranges[1]=ByteRange::new(2,5).unwrap(),
                "gap"=>ranges[1]=ByteRange::new(4,5).unwrap(),
                _=>{}
            }
            let mut inputs=staged_pair_inputs(&l,&o,&root,&t,ranges).await;
            let ids=[inputs[0].inode,inputs[1].inode];
            // Impossible via public API: test child mutates private fields on
            // already real proofs, never fabricates a production proof.
            match case {
                "reverse"=>inputs.swap(0,1),
                "slot"=>inputs[1].slot=SegmentSlot::Zero,
                "inode"=>inputs[1].inode=inputs[0].inode,
                "digest"=>inputs[0].disk_sha=[0;32],
                _=>{}
            }
            let other=owner(); let other_root=other.fresh_root(&t).unwrap();
            let writes=root.writes.get();
            let result=pair_consume(&o,if case=="root" {&other_root} else {&root},plan,inputs);
            match case {
                "reverse"=> { let pair=result.unwrap(); assert_eq!(pair.lengths(),[3,2]); assert_eq!([pair.segments[0]._inode,pair.segments[1]._inode],ids); },
                "root"=>assert!(matches!(result,Err(PairError::RootMismatch))),
                "slot"=>assert!(matches!(result,Err(PairError::SlotMismatch))),
                "inode"=>assert!(matches!(result,Err(PairError::DuplicateFile))),
                "digest"=>assert!(matches!(result,Err(PairError::DigestBindingMismatch))),
                "duplicate"=>assert!(matches!(result,Err(PairError::Coverage(CoverageError::Duplicate)))),
                "overlap"=>assert!(matches!(result,Err(PairError::Coverage(CoverageError::Overlap)))),
                "gap"=>assert!(matches!(result,Err(PairError::Coverage(CoverageError::OutOfPlan)))),
                _=>unreachable!()
            }
            assert_eq!(root.writes.get(),writes); idle(&o);
            for i in 0..2 { assert!(open_at(&root.dir,&name(&format!("seg-{i}.part")),libc::O_RDONLY,0).is_ok()); }
        }
    }).await;
}
#[tokio::test]
async fn staged_pair_same_locator_distinct_capability() {
    bounded(async {
        let (l,o)=setup().await;
        let session=ExperimentalSession::new(2,2,2).unwrap();
        let resource=session.register_resource(&format!("http://127.0.0.1:{}/synthetic?fixture=ordinary",l.local_addr().unwrap().port())).unwrap();
        let t=CancellationToken::new();
        let (other,())=tokio::join!(resource.probe(5,&t),async { let (mut s,_)=request(&l).await; header(&mut s,"0-0","\"v\"").await; s.write_all(b"1\r\na\r\n0\r\n\r\n").await.unwrap(); });
        let other=other.unwrap();
        let own=owner(); let root=own.fresh_root(&t).unwrap();
        let (plan,ranges)=other.stage_plan(policy(),&t).unwrap();
        let inputs=staged_pair_inputs(&l,&o,&root,&t,ranges).await;
        assert!(matches!(pair_consume(&other,&root,plan,inputs),Err(PairError::Coverage(CoverageError::SourceVersionWrong))));
        idle(&o); idle(&other);
    }).await;
}

#[tokio::test]
async fn staged_pair_cancel_drop_preserves_parts() {
    bounded(async {
        for outer in [false, true] {
            let (l, o) = setup().await;
            let own = owner();
            let t = CancellationToken::new();
            let root = own.fresh_root(&t).unwrap();
            let mut run = Box::pin(o.stage_two_held(&root, policy(), &t));
            let mut sockets = Vec::new();
            for _ in 0..2 {
                let (s, h) =
                    tokio::select! {r=&mut run=>{let _=r;panic!("early")},v=request(&l)=>v};
                sockets.push((s, h));
            }
            for (s, h) in &mut sockets {
                let first = h.contains("range: bytes=0-2\r\n");
                header(s, if first { "0-2" } else { "3-4" }, "\"v\"").await;
                s.write_all(b"1\r\na\r\n").await.unwrap();
            }
            drive(run.as_mut(), || o.resource.bound.observed_chunks() == 3).await;
            let writes = root.writes.get();
            assert_eq!(writes, 2);
            if outer {
                drop(run);
            } else {
                t.cancel();
                assert!(matches!(run.await, Err(HeldStageError::Stage(StagingError::Cancelled))));
            }
            idle(&o);
            for i in 0..2 {
                let f = open_at(
                    &root.dir,
                    &name(&format!("seg-{i}.part")),
                    libc::O_RDONLY,
                    0,
                )
                .unwrap();
                assert_eq!(f.metadata().unwrap().len(), 1);
            }
            for (s, _) in &mut sockets {
                let _ = s.write_all(b"1\r\nz\r\n0\r\n\r\n").await;
            }
            tokio::task::yield_now().await;
            assert_eq!(root.writes.get(), writes);
            for i in 0..2 {
                let f = open_at(
                    &root.dir,
                    &name(&format!("seg-{i}.part")),
                    libc::O_RDONLY,
                    0,
                )
                .unwrap();
                assert_eq!(f.metadata().unwrap().len(), 1);
            }
        }
    }).await;
}

#[tokio::test]
async fn staged_pair_failure_drops_peer() {
    bounded(async {
        for bad in 0..2 {
            for kind in ["metadata", "body", "disk"] {
                let (l,o)=setup().await;
                let own=owner(); let t=CancellationToken::new(); let root=own.fresh_root(&t).unwrap();
                let mut run=Box::pin(o.stage_two_held(&root,policy(),&t));
                let mut sockets=Vec::new();
                for _ in 0..2 { sockets.push(tokio::select! {r=&mut run=>{let _=r;panic!("early")},v=request(&l)=>v}); }
                if !sockets[0].1.contains("range: bytes=0-2\r\n") { sockets.swap(0,1); }
                let good=1-bad;
                header(&mut sockets[good].0,if good==0 {"0-2"} else {"3-4"},"\"v\"").await;
                sockets[good].0.write_all(b"1\r\na\r\n").await.unwrap();
                drive(run.as_mut(),||root.writes.get()==1).await;
                if kind=="disk" { root.fault.set(Fault::Sync); }
                header(&mut sockets[bad].0,if bad==0 {"0-2"} else {"3-4"},if kind=="metadata" {"\"bad\""} else {"\"v\""}).await;
                if kind=="body" { sockets[bad].0.write_all(b"0\r\n\r\n").await.unwrap(); }
                if kind=="disk" { sockets[bad].0.write_all(if bad==0 {b"3\r\nabc\r\n0\r\n\r\n"} else {b"2\r\nde\r\n0\r\n\r\n"}).await.unwrap(); }
                let expected=match kind {"metadata"=>StagingError::Reader(ReaderError::Metadata),"body"=>StagingError::Reader(ReaderError::Body),_=>StagingError::SyncData};
                assert!(matches!(run.await,Err(HeldStageError::Stage(e)) if e==expected));
                idle(&o);
                let writes=root.writes.get();
                let _=sockets[good].0.write_all(b"0\r\n\r\n").await;
                tokio::task::yield_now().await;
                assert_eq!(root.writes.get(),writes);
                assert_eq!(open_at(&root.dir,&name(&format!("seg-{good}.part")),libc::O_RDONLY,0).unwrap().metadata().unwrap().len(),1);
            }
        }
    }).await;
}

// Single authorized large-payload case; no tasks are spawned or detached.
mod segmented_e2e_fixture {
    use super::*;
    use crate::range_foundation::{plan, validate_capability, BudgetSnapshot, NoSplitReason, PlanDecision, PlanPolicy, RangeRequestFacts};
    const N: u64 = 16 * 1024 * 1024 + 1;
    // Frozen independent Python recurrence, before implementation (oracle.py).
    const MD5: [u8; 16] = [0x4f,0x01,0x6a,0xdc,0xab,0x7d,0x31,0xcf,0x92,0xc1,0xf2,0x76,0x14,0x4f,0xca,0x88];
    const SHA: [u8; 32] = [0xcc,0x87,0x7b,0x08,0xca,0xda,0x9e,0x42,0xb4,0x65,0xd0,0xf3,0xd9,0x0c,0x9a,0x85,0x13,0x43,0x13,0xc3,0x00,0x7c,0xf0,0xdb,0x26,0xf7,0x88,0x1b,0xb5,0xd9,0x3a,0x8c];
    fn part_len(root: &FreshRoot<'_>, slot: usize) -> Option<u64> {
        open_at(&root.dir, &name(&format!("seg-{slot}.part")), libc::O_RDONLY, 0).ok().map(|f| f.metadata().unwrap().len())
    }
    async fn headers(s: &mut TcpStream, r: ByteRange) {
        s.write_all(format!("HTTP/1.1 206 Synthetic\r\nContent-Range: bytes {}-{}/{N}\r\nETag: \"e2e-v1\"\r\nContent-Encoding: identity\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n",r.start(),r.end_exclusive()-1).as_bytes()).await.unwrap();
    }
    async fn payload(s: &mut TcpStream, mut offset: u64, end: u64) {
        let mut buf = [0u8; 65536];
        while offset < end {
            let n = (end-offset).min(buf.len() as u64) as usize;
            for (j,b) in buf[..n].iter_mut().enumerate() { *b = (((offset+j as u64)*73+19)%251) as u8; }
            s.write_all(format!("{n:x}\r\n").as_bytes()).await.unwrap();
            s.write_all(&buf[..n]).await.unwrap();
            s.write_all(b"\r\n").await.unwrap();
            offset += n as u64;
        }
    }
    #[cfg(feature = "stream-publication-unix")]
    async fn publication_case(wrong_identity: bool) {
        // An unrelated HEAD / was observed; its source is unknown. It is not a
        // fixture range request. Bound unexpected handling and keep the outer deadline.
        async fn request(l: &TcpListener) -> (TcpStream, String) {
            let mut unexpected = 0;
            loop {
                let (mut s, _) = l.accept().await.unwrap();
                let mut raw = Vec::new();
                while !raw.ends_with(b"\r\n\r\n") { raw.push(s.read_u8().await.unwrap()); assert!(raw.len()<8192); }
                let h=String::from_utf8(raw).unwrap().to_ascii_lowercase();
                if h.starts_with("head / http/1.1\r\n") {
                    unexpected += 1;
                    assert!(unexpected <= 2, "too many unrelated port probes");
                    eprintln!("round44 ignored unrelated HEAD / port probe");
                    s.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await.unwrap();
                    s.shutdown().await.unwrap(); continue;
                }
                assert!(h.starts_with("get /synthetic?fixture=ordinary http/1.1\r\n"));
                assert!(h.contains("accept-encoding: identity\r\n"));
                return (s,h);
            }
        }
        use crate::publication::{PublicationContext, PublicationBinding, FileIdentity, RecoveryDecision};
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://127.0.0.1:{}/synthetic?fixture=ordinary", listener.local_addr().unwrap().port());
        let session = ExperimentalSession::new(2,2,2).unwrap();
        let resource = session.register_resource(&url).unwrap();
        let token = CancellationToken::new();
        let server = async {
            let (mut socket, h) = request(&listener).await;
            assert!(h.contains("range: bytes=0-0\r\n"));
            headers(&mut socket, ByteRange::new(0,1).unwrap()).await;
            payload(&mut socket,0,1).await;
            socket.write_all(b"0\r\n\r\n").await.unwrap();
            socket.shutdown().await.unwrap();
            let (a, ha) = request(&listener).await;
            let (b, hb) = request(&listener).await;
            let response = |mut s: TcpStream, h: String| async move {
                assert!(h.contains("if-range: \"e2e-v1\"\r\n"));
                let r = if h.contains("range: bytes=0-8388608\r\n") {
                    ByteRange::new(0,8388609).unwrap()
                } else {
                    assert!(h.contains("range: bytes=8388609-16777216\r\n"));
                    ByteRange::new(8388609,N).unwrap()
                };
                headers(&mut s,r).await; payload(&mut s,r.start(),r.end_exclusive()).await;
                s.write_all(b"0\r\n\r\n").await.unwrap(); s.shutdown().await.unwrap();
            };
            tokio::join!(response(a,ha),response(b,hb));
        };
        let client = async {
            let probed = resource.probe(N,&token).await.unwrap();
            let own = owner();
            let root = own.fresh_root(&token).unwrap();
            let pair = probed.stage_two_held(&root,PlanPolicy { enabled:true,..Default::default() },&token).await.unwrap();
            let proof = pair.assemble(Some(MD5),&token).unwrap();
            let directory = std::path::PathBuf::from(T).join(own.parent_name.to_str().unwrap());
            let destination = directory.join("published.bin");
            let m = std::fs::metadata(&directory).unwrap();
            let md5 = MD5.iter().map(|b| format!("{b:02x}")).collect::<String>();
            let mut context = PublicationContext {
                binding: PublicationBinding { store_uuid:"11111111-1111-4111-8111-111111111111".into(), task_uuid:"22222222-2222-4222-8222-222222222222".into(), publication_uuid:"33333333-3333-4333-8333-333333333333".into(), origin_generation:1, metadata_digest:"a".repeat(64) },
                destination:destination.clone(), source_identity:format!("{:x}",Sha256::digest(url.as_bytes())), expected_size:Some(N), expected_md5:Some(md5.clone()), parent_identity:FileIdentity::UnixV1 {device:m.dev(),inode:m.ino()},
            };
            if wrong_identity { context.source_identity = "0".repeat(64); }
            let req = crate::DownloadRequest {url:url.clone(),destination:destination.clone(),size:Some(N),md5:Some(md5)};
            let result = proof.publish(&req,&context,&token);
            if wrong_identity {
                assert!(matches!(result,Err(crate::PublicationDownloadError::Publication(crate::publication::PublicationError::ForeignReceipt))));
                assert!(!destination.exists());
                assert!(!crate::sidecar_paths(&destination).0.exists());
            } else {
                let published = result.unwrap();
                let journal: serde_json::Value = serde_json::from_slice(&std::fs::read(crate::sidecar_paths(&destination).1).unwrap()).unwrap();
                assert_eq!(journal["assembly_copy"],true);
                assert_eq!(journal["response"]["strong_etag"],"\"e2e-v1\"");
                assert_eq!(published.receipt.schema,2);
                assert_eq!(published.receipt.bytes,N);
                assert!(published.receipt.md5_verified);
                assert_eq!(published.receipt.content_sha256,SHA.iter().map(|b| format!("{b:02x}")).collect::<String>());
                assert!(matches!(crate::publication::inspect_publication(&context).await.unwrap(),RecoveryDecision::OwnedPublished(r) if r == published.receipt));
                let mut f = File::open(&destination).unwrap(); let mut md = md5::Md5::new(); let mut buf=[0u8;65536];
                loop {let n=std::io::Read::read(&mut f,&mut buf).unwrap();if n==0 {break;}md.update(&buf[..n]);}
                assert_eq!(<[u8;16]>::from(md.finalize()),MD5);
            }
            for n in ["seg-0.part","seg-1.part","assembly.tmp"] {assert!(open_at(&root.dir,&name(n),libc::O_RDONLY,0).is_ok());}
            idle(&probed);
            eprintln!("round44 retained={} wrong_identity={wrong_identity} bytes={N}",directory.display());
        };
        tokio::join!(server, client);
    }
    #[cfg(feature = "stream-publication-unix")]
    #[tokio::test]
    async fn round44_publication_receipt() {
        tokio::time::timeout(std::time::Duration::from_secs(60),publication_case(false)).await.unwrap();
    }
    #[cfg(feature = "stream-publication-unix")]
    #[tokio::test]
    async fn round44_publication_wrong_identity() {
        tokio::time::timeout(std::time::Duration::from_secs(60),publication_case(true)).await.unwrap();
    }
    fn active(o: &OwnedProbedResource) {
        let b = o.resource.bound.current_budget().unwrap();
        assert_eq!((b.leased,b.reserved,b.queued,b.file_available,b.source_available,b.global_available),(2,0,0,0,0,0));
        assert_eq!(o.resource.bound.ledger(),(2,0,3));
    }
    #[tokio::test]
    async fn segmented_e2e_default_policy_16mib_odd() {
        tokio::time::timeout(std::time::Duration::from_secs(30), async {
            let total_time = std::time::Instant::now();
            let p = PlanPolicy { enabled: true, ..PlanPolicy::default() };
            assert!(!PlanPolicy::default().enabled);
            assert_eq!((p.min_chunk_size,p.max_connections),(8388608,2));
            // Pure metadata negative, not a second resource registration or HTTP probe.
            let small = validate_capability(&RangeRequestFacts { object_key:"pure-negative", requested:ByteRange::new(0,1).unwrap(), expected_total:8388609 }, &ResponseMetadata { status:206, content_ranges:&[b"bytes 0-0/8388609"], etags:&[b"\"e2e-v1\""], content_lengths:&[b"1"], content_encodings:&[b"identity"], redirected:false, challenge_or_access_denied:false, body_transformed:false }).unwrap();
            assert!(matches!(plan(Some(&small),Some(8388609),p,BudgetSnapshot {global_available:2,source_available:2}).unwrap(),PlanDecision::NoSplit(NoSplitReason::BelowSplitThreshold)));
            let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let session = ExperimentalSession::new(2,2,2).unwrap();
            let r = session.register_resource(&format!("http://127.0.0.1:{}/synthetic?fixture=ordinary",l.local_addr().unwrap().port())).unwrap();
            let t = CancellationToken::new();
            let mut requests = 0usize;
            let probe_time = std::time::Instant::now();
            let (o,()) = tokio::join!(r.probe(N,&t),async {
                let (mut s,h) = request(&l).await;
                requests += 1;
                assert_eq!(h.matches("\r\nrange:").count(),1);
                assert!(h.contains("range: bytes=0-0\r\n"));
                assert!(!h.contains("if-range:"));
                eprintln!("request=1 range=0-0 identity=true if_range=absent");
                headers(&mut s,ByteRange::new(0,1).unwrap()).await;
                payload(&mut s,0,1).await;
                s.write_all(b"0\r\n\r\n").await.unwrap();
                s.shutdown().await.unwrap();
            });
            let probe_ms = probe_time.elapsed().as_millis();
            let o = o.unwrap(); idle(&o);
            assert_eq!(o.resource.bound.ledger(),(0,0,1));
            assert_eq!(o.resource.bound.key(),o.capability.object_key());
            let ranges = [ByteRange::new(0,8388609).unwrap(),ByteRange::new(8388609,N).unwrap()];
            let (advisory,actual_ranges) = o.stage_plan(p,&t).unwrap();
            assert_eq!(actual_ranges,ranges);
            assert_eq!(advisory.ranges(),&ranges);
            assert_eq!((advisory.required_global_tokens(),advisory.required_source_tokens(),advisory.max_in_flight()),(2,2,2));
            drop(advisory); idle(&o);
            let own = owner();
            eprintln!("retained_owner={T}/{}",own.parent_name.to_str().unwrap());
            let root = own.fresh_root(&t).unwrap();
            let stage_time = std::time::Instant::now();
            let mut run = Box::pin(o.stage_two_held(&root,p,&t));
            let mut sockets = Vec::new();
            for _ in 0..2 {
                let (s,h) = tokio::select! {r=&mut run=>{let _=r;panic!("early stage completion")},v=request(&l)=>v};
                requests += 1;
                assert_eq!(h.matches("\r\nrange:").count(),1);
                assert_eq!(h.matches("\r\nif-range:").count(),1);
                assert!(h.contains("if-range: \"e2e-v1\"\r\n"));
                sockets.push((s,h));
            }
            if !sockets[0].1.contains("range: bytes=0-8388608\r\n") { sockets.swap(0,1); }
            for (i,(s,h)) in sockets.iter_mut().enumerate() {
                assert!(h.contains(&format!("range: bytes={}-{}\r\n",ranges[i].start(),ranges[i].end_exclusive()-1)));
                eprintln!("segment_slot={i} range={}-{} identity=true if_range=strong_same",ranges[i].start(),ranges[i].end_exclusive()-1);
                headers(s,ranges[i]).await;
            }
            // Both files are created only after the client validates both real headers.
            drive(run.as_mut(),||part_len(&root,0)==Some(0)&&part_len(&root,1)==Some(0)).await;
            active(&o); eprintln!("gate=two_headers leased=2 send=3 body_eof=0");
            for (i,(s,_)) in sockets.iter_mut().enumerate() {
                payload(s,ranges[i].start(),ranges[i].start()+65536).await;
                drive(run.as_mut(),||part_len(&root,i)==Some(65536)).await;
                active(&o);
                eprintln!("gate=body_progress slot={i} disk_bytes=65536 leased=2 pending=true");
            }
            for (i,(s,_)) in sockets.iter_mut().enumerate() {
                tokio::select! {r=&mut run=>{let _=r;panic!("proof before EOF")},()=payload(s,ranges[i].start()+65536,ranges[i].end_exclusive())=>{}}
                drive(run.as_mut(),||part_len(&root,i)==Some(ranges[i].length())).await;
            }
            active(&o); eprintln!("gate=both_full_no_eof leased=2");
            sockets[1].0.write_all(b"0\r\n\r\n").await.unwrap();
            drive(run.as_mut(),||o.resource.bound.current_budget().unwrap().leased==1).await;
            assert_eq!(o.resource.bound.ledger(),(1,0,3));
            eprintln!("gate=second_eof leased=1 stage_pending=true");
            sockets[0].0.write_all(b"0\r\n\r\n").await.unwrap();
            let pair = run.await.unwrap();
            let stage_ms = stage_time.elapsed().as_millis();
            assert_eq!(pair.ranges(),ranges); assert_eq!(pair.lengths(),[8388609,8388608]); assert_eq!(pair.total(),N);
            assert_ne!(pair.segments[0]._inode,pair.segments[1]._inode);
            for (i,s) in pair.segments.iter().enumerate() {
                assert_eq!(s._file.metadata().unwrap().len(),ranges[i].length());
                assert_eq!(identity(&s._file).unwrap(),s._inode);
                assert!(std::ptr::eq(s._root,&root));
                assert_eq!(part_len(&root,i),Some(ranges[i].length()));
            }
            idle(&o);
            let assembly_time = std::time::Instant::now();
            let mut done = pair.assemble(Some(MD5),&t).unwrap();
            let assembly_ms = assembly_time.elapsed().as_millis();
            assert_eq!(done.total(),N); assert_eq!(done.sha256(),&SHA); assert_eq!(done.md5_evidence(),Md5Evidence::Verified {actual:MD5});
            assert_eq!(done._file.metadata().unwrap().len(),N);
            // Additional independent read through the held proof, bounded memory.
            done._file.seek(SeekFrom::Start(0)).unwrap();
            let mut sha = Sha256::new(); let mut md5 = md5::Md5::new(); let mut count = 0u64; let mut buf = [0u8;65536];
            loop { let n = std::io::Read::read(&mut done._file,&mut buf).unwrap(); if n==0 {break;} count+=n as u64; sha.update(&buf[..n]); md5.update(&buf[..n]); }
            assert_eq!(count,N); assert_eq!(<[u8;32]>::from(sha.finalize()),SHA); assert_eq!(<[u8;16]>::from(md5.finalize()),MD5);
            assert_eq!(identity(&done._file).unwrap(),done._inode);
            for n in ["final","journal"] { assert!(open_at(&root.dir,&name(n),libc::O_RDONLY,0).is_err()); }
            for (s,_) in &mut sockets { s.shutdown().await.unwrap(); }
            drop(sockets); drop(l);
            assert_eq!(requests,3); assert_eq!(o.resource.bound.ledger(),(0,0,3)); idle(&o);
            eprintln!("requests=3 chosen=2 file_budget_max_observed=2 all_idle=true assembly_verified=true published=false production_owner=false retained_bytes={} probe_ms={probe_ms} stage_ms={stage_ms} assembly_ms={assembly_ms} total_ms={}",2*N,total_time.elapsed().as_millis());
        }).await.expect("single E2E 30s async deadline");
    }
}
