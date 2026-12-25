'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const storage = require('../src/main/storage-inspector');
const { createVolumeDeliveryQueue, createStagingSpaceLedger } = require('../src/main/staging-queue');
const { deliver } = require('../src/main/staging-delivery');
const { publicSettings, validatePublicSettings } = require('../src/main/public-settings');

test('storage-inspector parses Windows UNC, USB-FIXED HDD, and internal SATA/NVMe correctly', () => {
  assert.deepEqual(storage.parseWindowsRoot('\\\\NAS01\\Share\\bio\\data'), {
    volumeKey: '\\\\nas01\\share',
    driveLetter: null,
    isUnc: true,
  });
  assert.deepEqual(storage.parseWindowsRoot('f:\\seq_data\\run1'), {
    volumeKey: 'F:\\',
    driveLetter: 'F',
    isUnc: false,
  });

  // Real-world WD Elements SE 2622: DriveType=3 (FIXED) but BusType=USB
  const usbHdd = storage.parseWindowsProbeJson(
    JSON.stringify({
      DriveType: 3,
      VolumeName: 'Elements',
      FileSystemLabel: 'Elements',
      FileSystem: 'NTFS',
      BusType: 'USB',
      FriendlyName: 'WD Elements SE 2622',
    }),
    'F',
    'F:\\'
  );
  assert.equal(usbHdd.isExternal, true);
  assert.equal(usbHdd.kind, 'usb');
  assert.equal(usbHdd.volumeKey, 'F:\\');
  assert.match(usbHdd.volumeLabel, /WD Elements SE 2622/);
  assert.match(usbHdd.reason, /USB/);

  // Internal CMR drive (D:)
  const internalHdd = storage.parseWindowsProbeJson(
    JSON.stringify({
      DriveType: 3,
      FileSystemLabel: 'Data',
      FileSystem: 'NTFS',
      BusType: 'SATA',
      FriendlyName: 'WDC WD10EZEX-08WN4A1',
    }),
    'D',
    'D:\\'
  );
  assert.equal(internalHdd.isExternal, false);
  assert.equal(internalHdd.kind, 'internal');

  // Mapped network drive (Z:)
  const netDrive = storage.parseWindowsProbeJson(
    JSON.stringify({ DriveType: 4, VolumeName: 'lab-nas', FileSystem: 'NTFS', BusType: '' }),
    'Z',
    'Z:\\'
  );
  assert.equal(netDrive.isExternal, true);
  assert.equal(netDrive.kind, 'network');
});

test('storage-inspector parses macOS diskutil plist for external USB vs internal APFS', () => {
  const usbPlist = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>Internal</key><false/>
  <key>RemovableMediaOrExternalDevice</key><true/>
  <key>Ejectable</key><true/>
  <key>BusProtocol</key><string>USB</string>
  <key>MediaName</key><string>WD Elements SE 2622</string>
  <key>VolumeName</key><string>BioDisk</string>
  <key>FilesystemName</key><string>ExFAT</string>
</dict></plist>`;
  const ext = storage.parseMacDiskutilPlist(usbPlist, '/Volumes/BioDisk');
  assert.equal(ext.isExternal, true);
  assert.equal(ext.kind, 'usb');
  assert.equal(ext.filesystem, 'ExFAT');
  assert.match(ext.volumeLabel, /BioDisk/);
  assert.match(ext.volumeLabel, /WD Elements SE 2622/);

  const internalPlist = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>Internal</key><true/>
  <key>RemovableMediaOrExternalDevice</key><false/>
  <key>Ejectable</key><false/>
  <key>BusProtocol</key><string>Apple Fabric</string>
  <key>VolumeName</key><string>Macintosh HD</string>
  <key>FilesystemName</key><string>APFS</string>
</dict></plist>`;
  const internal = storage.parseMacDiskutilPlist(internalPlist, '/');
  assert.equal(internal.isExternal, false);
  assert.equal(internal.kind, 'internal');
});

test('storage-inspector classifies Linux mounts (USB, CIFS network, internal NVMe)', () => {
  const mounts = [
    '/dev/nvme0n1p2 / ext4 rw,relatime 0 0',
    '/dev/sdb1 /media/user/My\\040Disk exfat rw 0 0',
    '//192.168.50.114/bio /mnt/nas cifs rw 0 0',
  ].join('\n');

  const usbEntry = storage.matchLinuxMount(mounts, '/media/user/My Disk/PRJNA123');
  assert.equal(usbEntry.mountPoint, '/media/user/My Disk');
  assert.equal(storage.linuxBaseBlockDevice(usbEntry.source), 'sdb');
  const usbCls = storage.classifyLinuxMount(usbEntry, '0', '../devices/pci0000:00/0000:00:14.0/usb2/2-1/host3/block/sdb');
  assert.equal(usbCls.isExternal, true);
  assert.equal(usbCls.kind, 'usb');

  const nasEntry = storage.matchLinuxMount(mounts, '/mnt/nas/fastq');
  const nasCls = storage.classifyLinuxMount(nasEntry, null, null);
  assert.equal(nasCls.isExternal, true);
  assert.equal(nasCls.kind, 'network');

  const rootEntry = storage.matchLinuxMount(mounts, '/home/user/downloads');
  assert.equal(storage.linuxBaseBlockDevice(rootEntry.source), 'nvme0n1');
  const rootCls = storage.classifyLinuxMount(rootEntry, '0', '../devices/pci0000:00/nvme/nvme0/nvme0n1');
  assert.equal(rootCls.isExternal, false);
  assert.equal(rootCls.kind, 'internal');
});

test('storage-inspector live local temp dir inspection + sameVolumeAs check', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'biodl-storage-live-'));
  try {
    const a = path.join(tmp, 'nonexistent-sub', 'dirA');
    const b = path.join(tmp, 'dirB');
    const res = await storage.inspectStorageLocation(a, b);
    assert.equal(res.path, a);
    assert.equal(res.sameVolumeAs, true);
    assert.equal(typeof res.freeBytes, 'number');
    assert.ok(res.freeBytes > 0);
    assert.ok(res.volumeKey.length > 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('staging-queue serializes same-volume deliveries, parallelizes distinct volumes, and honors cancel-while-waiting', async () => {
  const q = createVolumeDeliveryQueue();
  let activeSame = 0;
  let peakSame = 0;
  let waitedEvents = 0;

  const runOnVol = async (vol, holdMs, isCancelled = () => false) => {
    const release = await q.acquire(vol, isCancelled, () => { waitedEvents++; });
    try {
      if (vol === 'F:\\') {
        activeSame++;
        peakSame = Math.max(peakSame, activeSame);
      }
      await new Promise((r) => setTimeout(r, holdMs));
    } finally {
      if (vol === 'F:\\') activeSame--;
      release();
    }
  };

  // 3 concurrent deliveries to same volume F:\ must stay strictly peak=1
  await Promise.all([runOnVol('F:\\', 40), runOnVol('f:\\', 40), runOnVol('F:\\', 40)]);
  assert.equal(peakSame, 1, 'same volume (case-insensitive) must strictly serialize to 1 active stream');
  assert.ok(waitedEvents >= 2, 'second and third deliveries must observe waiting callback');
  assert.deepEqual(q.status(), { active: 0, waiting: 0, volumes: 0 });

  // Distinct volumes must run in parallel
  let activeCross = 0;
  let peakCross = 0;
  const runCross = async (vol) => {
    const release = await q.acquire(vol);
    try {
      activeCross++;
      peakCross = Math.max(peakCross, activeCross);
      await new Promise((r) => setTimeout(r, 60));
    } finally {
      activeCross--;
      release();
    }
  };
  await Promise.all([runCross('F:\\'), runCross('G:\\')]);
  assert.equal(peakCross, 2, 'distinct volumes must deliver concurrently');

  // Cancel while waiting must reject promptly without blocking holder or next waiter
  const holdRelease = await q.acquire('H:\\');
  let cancelled = false;
  const waiterP = q.acquire('H:\\', () => cancelled);
  setTimeout(() => { cancelled = true; }, 40);
  await assert.rejects(waiterP, /Cancelled/);
  holdRelease();
  assert.deepEqual(q.status(), { active: 0, waiting: 0, volumes: 0 });

  // Post-wakeup microtask cancel race: Waiter 1 is cancelled in the same tick right after
  // holder releases (after grant() resolves Waiter 1's promise, before Waiter 1 resumes).
  // Waiter 1 must reject with Cancelled AND Waiter 2 must immediately receive the slot!
  const hold2 = await q.acquire('I:\\');
  let cancelW1 = false;
  const w1 = q.acquire('I:\\', () => cancelW1);
  const w2 = q.acquire('I:\\', () => false);
  hold2(); // grants slot to w1 synchronously while cancelW1 is still false
  cancelW1 = true; // cancel w1 before microtask resumes!
  await assert.rejects(w1, /Cancelled/);
  const rW2 = await Promise.race([
    w2,
    new Promise((_, rej) => setTimeout(() => rej(new Error('Waiter 2 deadlocked!')), 1000)),
  ]);
  rW2();
  assert.deepEqual(q.status(), { active: 0, waiting: 0, volumes: 0 });
});

test('StagingSpaceLedger accounts for concurrent in-flight reservations and prevents overcommit', async () => {
  const ledger = createStagingSpaceLedger({ marginBytes: 100 });
  const fakeAvail = async () => 1000;
  const r1 = await ledger.tryReserve('f1', '/stage', '/stage/nonexistent1', 450, fakeAvail);
  assert.equal(r1.ok, true);
  assert.equal(ledger.totalReserved(), 450);

  // Second 450 + 450 reserved = 900; effective = 550 >= 450 + 100 -> OK
  const r2 = await ledger.tryReserve('f2', '/stage', '/stage/nonexistent2', 450, fakeAvail);
  assert.equal(r2.ok, true);
  assert.equal(ledger.totalReserved(), 900);

  // Third 50: effective = 100 < 50 + 100 -> rejected
  const r3 = await ledger.tryReserve('f3', '/stage', '/stage/nonexistent3', 50, fakeAvail);
  assert.equal(r3.ok, false);

  r1.release();
  r1.release(); // idempotent double release
  const r3Retry = await ledger.tryReserve('f3', '/stage', '/stage/nonexistent3', 50, fakeAvail);
  assert.equal(r3Retry.ok, true);
  r2.release();
  r3Retry.release();
  assert.equal(ledger.totalReserved(), 0);

  // Concurrent race test: two async tryReserve calls over delayed availableFn must NOT overcommit!
  const slowAvail = async () => {
    await new Promise((r) => setTimeout(r, 25));
    return 1000;
  };
  const [c1, c2] = await Promise.all([
    ledger.tryReserve('race1', '/stage', '/stage/r1', 600, slowAvail),
    ledger.tryReserve('race2', '/stage', '/stage/r2', 600, slowAvail),
  ]);
  const okCount = [c1, c2].filter((r) => r.ok).length;
  assert.equal(okCount, 1, 'concurrent tryReserve must serialize and reject overcommit');
  for (const r of [c1, c2]) if (r.ok) r.release();
  assert.equal(ledger.totalReserved(), 0);
});

test('staging-delivery allowNoHardlinkFallback supports exFAT/FAT32 atomically without overwriting existing files and reports progress', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'biodl-exfat-deliver-'));
  const origLink = fsp.link;
  const origLstat = fsp.lstat;
  try {
    const src = path.join(tmp, 'src.bin');
    const dst = path.join(tmp, 'dst.bin');
    const payload = Buffer.alloc(128 * 1024 + 9, 42);
    fs.writeFileSync(src, payload);

    fsp.link = async () => {
      throw Object.assign(new Error('exfat no hardlink'), { code: 'ENOTSUP' });
    };

    // Default (allowNoHardlinkFallback omitted) MUST fail closed
    await assert.rejects(deliver(src, dst), (err) => err.code === 'ENOTSUP');
    assert.equal(fs.existsSync(dst), false);
    assert.equal(fs.existsSync(src), true);

    // Existing destination MUST still fail even with allowNoHardlinkFallback: true
    const existing = path.join(tmp, 'existing.bin');
    fs.writeFileSync(existing, 'do-not-overwrite');
    await assert.rejects(deliver(src, existing, async () => {}, { allowNoHardlinkFallback: true }), /已存在/);
    assert.equal(fs.readFileSync(existing, 'utf8'), 'do-not-overwrite');

    // Concurrent external race appearing right after absence() MUST fail with EEXIST and NEVER overwrite
    const raced = path.join(tmp, 'raced-exfat.bin');
    let racedInjected = false;
    fsp.lstat = async function (p, ...args) {
      try {
        return await origLstat.call(this, p, ...args);
      } catch (e) {
        if (p === raced && e.code === 'ENOENT' && !racedInjected) {
          racedInjected = true;
          fs.writeFileSync(raced, 'concurrent-winner');
        }
        throw e;
      }
    };
    await assert.rejects(
      deliver(src, raced, async () => {}, { allowNoHardlinkFallback: true }),
      (err) => err.code === 'EEXIST' || /已存在/.test(err.message)
    );
    fsp.lstat = origLstat;
    assert.equal(fs.readFileSync(raced, 'utf8'), 'concurrent-winner', 'O_EXCL fallback must never overwrite raced file');
    assert.equal(fs.existsSync(src), true, 'source must be preserved after EEXIST race');

    // Opt-in allowNoHardlinkFallback: true succeeds on clean destination and emits copying + verifying progress
    const phases = [];
    const out = await deliver(src, dst, async () => {}, {
      allowNoHardlinkFallback: true,
      onProgress: (p) => phases.push(p.phase),
    });
    assert.equal(out, dst);
    assert.deepEqual(fs.readFileSync(dst), payload);
    assert.equal(fs.existsSync(src), false);
    assert.ok(phases.includes('copying'), 'should emit copying progress');
    assert.ok(phases.includes('verifying'), 'should emit verifying progress');
  } finally {
    fsp.link = origLink;
    fsp.lstat = origLstat;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('public-settings validates dismissedStagingVolumes and preserves safe fields', () => {
  const valid = validatePublicSettings({
    dismissedStagingVolumes: ['F:\\', '/Volumes/WD'],
    stagingEnabled: false,
  });
  assert.deepEqual(valid.dismissedStagingVolumes, ['F:\\', '/Volumes/WD']);
  assert.equal(valid.stagingEnabled, false);

  assert.throws(
    () => validatePublicSettings({ dismissedStagingVolumes: 'not-an-array' }),
    /忽略提醒磁盘列表格式无效/
  );
  assert.throws(
    () => validatePublicSettings({ dismissedStagingVolumes: ['   '] }),
    /忽略提醒磁盘列表格式无效/
  );
  assert.throws(
    () => validatePublicSettings({ dismissedStagingVolumes: ['bad\0vol'] }),
    /忽略提醒磁盘列表格式无效/
  );
  assert.throws(
    () => validatePublicSettings({ dismissedStagingVolumes: Array.from({ length: 65 }, (_, i) => `V${i}`) }),
    /忽略提醒磁盘列表格式无效/
  );

  const filtered = publicSettings({ dismissedStagingVolumes: ['G:\\'], token: 'secret' });
  assert.deepEqual(filtered, { dismissedStagingVolumes: ['G:\\'] });
});
