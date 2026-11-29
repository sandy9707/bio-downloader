# Synthetic stream receipt contract

[stream-receipt-v2.json](<stream-receipt-v2.json>) is a fixed HTTP/store serde golden, not filesystem ownership evidence. All UUIDs, path, native identities, source digest (`b` × 64), journal digest (`c` × 64), and journal length are synthetic. No real account, URL, machine path or inode is embedded.

`metadata_digest` follows the store canonical tuple supplied by the parent/store agent: task_id=`golden-task`, fixture store/task UUIDs, generation 7, source=`b` × 64, destination/parent identity as in the fixture, size 6, MD5 as shown, route=`direct`. Its digest is `722dd9a9d438b87a6c3e402ef6fb127677eae6de926199ede3a4bf80c6c4b667`. HTTP treats this as an opaque lower-case hex64 binding and does not recompute the store tuple. Source/journal digests do not claim a real source or journal. The file ends with one newline; exact compact serde bytes are tested after trimming that newline.
