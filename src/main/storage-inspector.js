'use strict';

// Cross-platform read-only external/removable/USB/network storage inspector for BioDownloader Lite.
// Strictly read-only: never writes probe files, caches per volume (10s TTL), deduplicates in-flight
// inspections per volume key, and fails safe (`isExternal: false`).

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');

const CACHE_TTL_MS = 30_000;
const volumeCache = new Map();
const inflightByKey = new Map();

function nearestExistingAncestorSync(targetPath) {
  let cur = path.resolve(String(targetPath || ''));
  while (cur) {
    try {
      if (fs.existsSync(cur)) {
        try { return fs.realpathSync(cur); } catch (_) { return cur; }
      }
    } catch (_) {}
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return path.resolve(String(targetPath || ''));
}

function parseWindowsRoot(raw) {
  const s = String(raw || '').trim();
  const normalized = s.startsWith('\\\\?\\UNC\\')
    ? '\\\\' + s.slice(8)
    : (s.startsWith('\\\\?\\') ? s.slice(4) : s);
  if (normalized.startsWith('\\\\') || normalized.startsWith('//')) {
    const parts = normalized.replace(/^[\\/]+/, '').split(/[\\/]+/).filter(Boolean);
    if (!parts.length) return null;
    const key = (parts.length >= 2 ? `\\\\${parts[0]}\\${parts[1]}` : `\\\\${parts[0]}`).toLowerCase();
    return { volumeKey: key, driveLetter: null, isUnc: true };
  }
  const m = normalized.match(/^([A-Za-z]):/);
  if (m) {
    const letter = m[1].toUpperCase();
    return { volumeKey: `${letter}:\\`, driveLetter: letter, isUnc: false };
  }
  return null;
}

function unescapeMountField(raw) {
  return String(raw || '')
    .replace(/\\040/g, ' ')
    .replace(/\\011/g, '\t')
    .replace(/\\012/g, '\n')
    .replace(/\\134/g, '\\');
}

function matchLinuxMount(mountsContent, targetPath) {
  const target = String(targetPath || '');
  let best = null;
  for (const line of String(mountsContent || '').split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 3) continue;
    const src = unescapeMountField(parts[0]);
    const mp = unescapeMountField(parts[1]);
    const fsType = parts[2];
    const matches = mp === '/' ? target.startsWith('/') : (target === mp || target.startsWith(mp + '/'));
    if (matches && (!best || mp.length >= best.mountPoint.length)) {
      best = { source: src, mountPoint: mp, fsType };
    }
  }
  return best;
}

function linuxBaseBlockDevice(source) {
  const s = String(source || '');
  if (!s.startsWith('/dev/')) return null;
  const dev = s.slice(5);
  if (!dev || dev.includes('/')) return null;
  const nvmeMatch = dev.match(/^((?:nvme\d+n\d+|mmcblk\d+))p\d+$/);
  if (nvmeMatch) return nvmeMatch[1];
  const trimmed = dev.replace(/\d+$/, '');
  return trimmed || null;
}

function classifyLinuxMount(entry, removableFlag, sysfsTarget) {
  const fsLower = String(entry.fsType || '').toLowerCase();
  const volLabel = path.posix.basename(entry.mountPoint) || entry.mountPoint;
  if (['cifs', 'smb3', 'nfs', 'nfs4', 'fuse.sshfs', 'fuse.rclone', 'davfs', '9p', 'glusterfs', 'ceph'].includes(fsLower)) {
    return {
      isExternal: true,
      kind: 'network',
      volumeKey: entry.mountPoint,
      volumeLabel: volLabel,
      filesystem: entry.fsType.toUpperCase(),
      busType: 'Network',
      reason: `网络共享盘（${entry.fsType}）`,
    };
  }
  const targetStr = String(sysfsTarget || '');
  const isUsb = targetStr.includes('/usb');
  const isMmc = targetStr.includes('/mmc');
  const isRemovable = String(removableFlag || '').trim() === '1';
  if (isUsb || isMmc || isRemovable) {
    const bus = isUsb ? 'USB' : (isMmc ? 'SD/MMC' : 'Removable');
    return {
      isExternal: true,
      kind: isUsb ? 'usb' : 'removable',
      volumeKey: entry.mountPoint,
      volumeLabel: volLabel,
      filesystem: entry.fsType.toUpperCase(),
      busType: bus,
      reason: `${bus} 外置/可移动磁盘（${entry.fsType}）`,
    };
  }
  return {
    isExternal: false,
    kind: 'internal',
    volumeKey: entry.mountPoint,
    volumeLabel: volLabel,
    filesystem: entry.fsType.toUpperCase(),
    busType: 'Internal',
    reason: '',
  };
}

function plistBool(xml, key) {
  const idx = xml.indexOf(`<key>${key}</key>`);
  if (idx < 0) return null;
  const rest = xml.slice(idx + key.length + 11).trimStart();
  if (rest.startsWith('<true/>')) return true;
  if (rest.startsWith('<false/>')) return false;
  return null;
}

function plistString(xml, key) {
  const idx = xml.indexOf(`<key>${key}</key>`);
  if (idx < 0) return '';
  const rest = xml.slice(idx + key.length + 11).trimStart();
  if (!rest.startsWith('<string>')) return '';
  const end = rest.indexOf('</string>');
  return end > 8 ? rest.slice(8, end).trim() : '';
}

function parseMacDiskutilPlist(plist, mountOn, fallbackFs = '') {
  if (!String(plist || '').includes('<plist')) return null;
  const internal = plistBool(plist, 'Internal');
  const removableOrExt = plistBool(plist, 'RemovableMediaOrExternalDevice');
  const ejectable = plistBool(plist, 'Ejectable');
  const bus = plistString(plist, 'BusProtocol');
  const mediaName = plistString(plist, 'MediaName');
  const volName = plistString(plist, 'VolumeName') || path.posix.basename(mountOn) || mountOn;
  const fsName = plistString(plist, 'FilesystemName') || plistString(plist, 'FilesystemType') || String(fallbackFs || '').toUpperCase();
  const busLower = bus.toLowerCase();
  const busIsExt = ['usb', 'thunderbolt', 'firewire', 'sd', 'secure digital'].includes(busLower);
  const isExternal = internal === false || removableOrExt === true || ejectable === true || busIsExt;
  const kind = !isExternal ? 'internal' : (busLower.includes('usb') ? 'usb' : (busLower.includes('thunderbolt') ? 'thunderbolt' : 'removable'));
  const volumeLabel = mediaName && mediaName !== volName ? `${volName} (${mediaName})` : volName;
  const reason = isExternal
    ? (bus ? `${bus} 外置存储（${fsName || '外置卷'}）` : `外置/可移动磁盘（${fsName || '外置卷'}）`)
    : '';
  return {
    isExternal,
    kind,
    volumeKey: mountOn,
    volumeLabel,
    filesystem: fsName,
    busType: bus,
    reason,
  };
}

function parseWindowsProbeJson(rawJson, letter, volKey) {
  try {
    const parsed = JSON.parse(String(rawJson || '').trim());
    const driveType = Number(parsed?.DriveType || 0);
    const bus = String(parsed?.BusType || '').trim();
    const busUpper = bus.toUpperCase();
    const volName = String(parsed?.FileSystemLabel || parsed?.VolumeName || '').trim();
    const fsName = String(parsed?.FileSystem || '').trim();
    const model = String(parsed?.FriendlyName || parsed?.Model || '').trim();
    if (driveType === 4) {
      return {
        isExternal: true,
        kind: 'network',
        volumeKey: volKey,
        volumeLabel: volName ? `${letter}: ${volName}` : `${letter}: 网络驱动器`,
        filesystem: fsName,
        busType: 'Network',
        reason: '映射网络驱动器',
      };
    }
    const busIsExt = ['USB', '1394', 'SD', 'MMC', '7', '4', '12', '13'].includes(busUpper);
    const isExternal = busIsExt || driveType === 2 || driveType === 5;
    const kind = !isExternal ? 'internal' : (busUpper === 'USB' || busUpper === '7' ? 'usb' : 'removable');
    let label = `${letter}:`;
    if (volName) label += ` ${volName}`;
    if (model && model.toLowerCase() !== volName.toLowerCase()) label += ` (${model})`;
    const busDisplay = busUpper === '7' ? 'USB' : (bus || (driveType === 2 ? 'Removable' : ''));
    const reason = isExternal
      ? `${busDisplay ? `${busDisplay} 外置磁盘` : '可移动外置磁盘'}${fsName ? `（${fsName}）` : ''}`
      : '';
    return {
      isExternal,
      kind,
      volumeKey: volKey,
      volumeLabel: label,
      filesystem: fsName,
      busType: busDisplay,
      reason,
    };
  } catch (_) {
    return null;
  }
}

function execFileBounded(bin, args, timeoutMs = 1500) {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 512 * 1024, windowsHide: true }, (err, stdout) => {
      if (err) return resolve(null);
      resolve(String(stdout || ''));
    });
  });
}

function volumeKeySync(targetPath) {
  const existing = nearestExistingAncestorSync(targetPath);
  if (process.platform === 'win32') {
    return parseWindowsRoot(existing)?.volumeKey || 'default';
  }
  if (process.platform === 'linux') {
    try {
      const mounts = fs.readFileSync('/proc/self/mounts', 'utf8');
      const m = matchLinuxMount(mounts, existing);
      if (m) return m.mountPoint;
    } catch (_) {}
  }
  try {
    const st = fs.statSync(existing);
    if (st && st.dev !== undefined) return `dev:${st.dev}`;
  } catch (_) {}
  return 'default';
}

function deliveryLockKeySync(targetPath) {
  const existing = nearestExistingAncestorSync(targetPath);
  if (process.platform === 'win32') {
    return parseWindowsRoot(existing)?.volumeKey || 'default';
  }
  try {
    const st = fs.statSync(existing);
    if (st && st.dev !== undefined) return `dev:${st.dev}`;
  } catch (_) {}
  return volumeKeySync(existing);
}

async function cachedLookup(cacheKey, loader) {
  const now = Date.now();
  const hit = volumeCache.get(cacheKey);
  if (hit && hit.expiresAt > now) return hit.value;
  if (inflightByKey.has(cacheKey)) return inflightByKey.get(cacheKey);
  const promise = (async () => {
    try {
      const value = await loader();
      if (value && value._skipCache) {
        const { _skipCache, ...clean } = value;
        return clean;
      }
      if (volumeCache.size > 64) {
        const t = Date.now();
        for (const [k, v] of volumeCache) if (v.expiresAt <= t) volumeCache.delete(k);
      }
      volumeCache.set(cacheKey, { value, expiresAt: Date.now() + CACHE_TTL_MS });
      return value;
    } finally {
      inflightByKey.delete(cacheKey);
    }
  })();
  inflightByKey.set(cacheKey, promise);
  return promise;
}

async function inspectPlatform(existing) {
  if (process.platform === 'win32') {
    const parsedRoot = parseWindowsRoot(existing);
    if (!parsedRoot) return { isExternal: false, kind: 'internal', volumeKey: 'default', volumeLabel: '', filesystem: '', busType: '', reason: '' };
    if (parsedRoot.isUnc) {
      return {
        isExternal: true,
        kind: 'network',
        volumeKey: parsedRoot.volumeKey,
        volumeLabel: parsedRoot.volumeKey,
        filesystem: 'SMB/UNC',
        busType: 'Network',
        reason: '网络共享路径（UNC/SMB）',
      };
    }
    const letter = parsedRoot.driveLetter;
    if (!/^[A-Z]$/.test(letter)) {
      return { isExternal: false, kind: 'internal', volumeKey: parsedRoot.volumeKey, volumeLabel: '', filesystem: '', busType: '', reason: '' };
    }
    return cachedLookup(parsedRoot.volumeKey, async () => {
      const psScript = [
        `$l='${letter}';`,
        `$ld=Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='${letter}:'" -ErrorAction SilentlyContinue;`,
        `$vol=Get-Volume -DriveLetter $l -ErrorAction SilentlyContinue;`,
        `$disk=Get-Partition -DriveLetter $l -ErrorAction SilentlyContinue | Get-Disk -ErrorAction SilentlyContinue | Select-Object -First 1;`,
        `[PSCustomObject]@{DriveType=if($ld){[int]$ld.DriveType}else{0};VolumeName=if($ld){$ld.VolumeName}else{''};FileSystemLabel=if($vol){$vol.FileSystemLabel}else{''};FileSystem=if($vol){$vol.FileSystem}elseif($ld){$ld.FileSystem}else{''};BusType=if($disk){[string]$disk.BusType}else{''};FriendlyName=if($disk){$disk.FriendlyName}else{''}} | ConvertTo-Json -Compress`,
      ].join(' ');
      const out = await execFileBounded(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
        6000
      );
      return parseWindowsProbeJson(out, letter, parsedRoot.volumeKey) || {
        _skipCache: true,
        isExternal: false,
        kind: 'internal',
        volumeKey: parsedRoot.volumeKey,
        volumeLabel: `${letter}:`,
        filesystem: '',
        busType: '',
        reason: '',
      };
    });
  }

  if (process.platform === 'darwin') {
    const dfOut = await execFileBounded('/bin/df', ['-P', existing], 1200);
    let mountOn = '';
    if (dfOut) {
      const lines = dfOut.trim().split(/\r?\n/);
      if (lines.length >= 2) {
        const m = lines[lines.length - 1].match(/\s+(\/.*)$/);
        if (m) mountOn = m[1].trim();
      }
    }
    if (!mountOn) {
      mountOn = existing.startsWith('/Volumes/')
        ? '/Volumes/' + existing.slice('/Volumes/'.length).split('/')[0]
        : '/';
    }
    if (mountOn === '/' || mountOn.startsWith('/System/Volumes/')) {
      return {
        isExternal: false,
        kind: 'internal',
        volumeKey: mountOn,
        volumeLabel: '本机系统盘',
        filesystem: 'APFS',
        busType: 'Internal',
        reason: '',
      };
    }
    return cachedLookup(mountOn, async () => {
      const plist = await execFileBounded('/usr/sbin/diskutil', ['info', '-plist', mountOn], 1500);
      const parsed = parseMacDiskutilPlist(plist, mountOn);
      if (parsed) return parsed;
      const looksExternal = mountOn.startsWith('/Volumes/');
      const volName = path.posix.basename(mountOn) || mountOn;
      return {
        isExternal: looksExternal,
        kind: looksExternal ? 'removable' : 'internal',
        volumeKey: mountOn,
        volumeLabel: volName,
        filesystem: '',
        busType: '',
        reason: looksExternal ? '外置挂载卷（/Volumes）' : '',
      };
    });
  }

  if (process.platform === 'linux') {
    let mounts = '';
    try { mounts = await fsp.readFile('/proc/self/mounts', 'utf8'); } catch (_) { mounts = ''; }
    const entry = matchLinuxMount(mounts, existing);
    if (!entry) {
      return { isExternal: false, kind: 'internal', volumeKey: volumeKeySync(existing), volumeLabel: '', filesystem: '', busType: '', reason: '' };
    }
    return cachedLookup(entry.mountPoint, async () => {
      let resolvedSrc = entry.source;
      if (resolvedSrc.startsWith('/dev/')) {
        try { resolvedSrc = await fsp.realpath(resolvedSrc); } catch (_) {}
      }
      const base = linuxBaseBlockDevice(resolvedSrc);
      let rem = null;
      let link = null;
      if (base) {
        try { rem = await fsp.readFile(`/sys/block/${base}/removable`, 'utf8'); } catch (_) {}
        try { link = await fsp.readlink(`/sys/block/${base}`); } catch (_) {}
      }
      return classifyLinuxMount(entry, rem, link);
    });
  }

  return { isExternal: false, kind: 'internal', volumeKey: 'default', volumeLabel: '', filesystem: '', busType: '', reason: '' };
}

async function inspectStorageLocation(targetPath, compareTo = null) {
  const raw = String(targetPath || '').trim();
  if (!raw || raw.includes('\0')) {
    return {
      path: raw,
      isExternal: false,
      kind: 'unknown',
      volumeKey: '',
      volumeLabel: '',
      filesystem: '',
      busType: '',
      freeBytes: null,
      sameVolumeAs: null,
      reason: '',
    };
  }
  const existing = nearestExistingAncestorSync(raw);
  let freeBytes = null;
  try {
    const s = await fsp.statfs(existing);
    freeBytes = Number(s.bavail) * Number(s.bsize);
  } catch (_) {}

  const otherExisting = compareTo && String(compareTo).trim()
    ? nearestExistingAncestorSync(String(compareTo).trim())
    : null;
  const [info, otherInfo] = await Promise.all([
    inspectPlatform(existing),
    otherExisting ? inspectPlatform(otherExisting) : Promise.resolve(null),
  ]);
  let sameVolumeAs = null;
  if (otherExisting && otherInfo) {
    if (info.volumeKey && otherInfo.volumeKey) {
      sameVolumeAs = info.volumeKey.toLowerCase() === otherInfo.volumeKey.toLowerCase();
    } else {
      try {
        const [a, b] = await Promise.all([fsp.stat(existing), fsp.stat(otherExisting)]);
        sameVolumeAs = a.dev !== undefined && a.dev === b.dev;
      } catch (_) {
        sameVolumeAs = false;
      }
    }
  }
  return {
    path: raw,
    ...info,
    freeBytes,
    sameVolumeAs,
  };
}

module.exports = {
  inspectStorageLocation,
  volumeKeySync,
  deliveryLockKeySync,
  parseWindowsRoot,
  parseWindowsProbeJson,
  parseMacDiskutilPlist,
  matchLinuxMount,
  linuxBaseBlockDevice,
  classifyLinuxMount,
};
