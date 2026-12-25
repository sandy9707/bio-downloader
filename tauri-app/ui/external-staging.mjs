// External/removable disk detection & staging prompt policy (pure logic + modal coordinator).
// Never uses browser storage; volume dismissals live in persisted host Preferences.

export function normalizeVolumeKey(key) {
  return String(key || '').trim().toLowerCase();
}

export function isVolumeDismissed(dismissedVolumes, volumeKey) {
  const norm = normalizeVolumeKey(volumeKey);
  if (!norm || !Array.isArray(dismissedVolumes)) return false;
  return dismissedVolumes.some(v => normalizeVolumeKey(v) === norm);
}

export function shouldSuggestStaging(inspection, prefs) {
  if (!inspection || inspection.isExternal !== true) return false;
  if (prefs?.stagingEnabled === true) return false;
  if (isVolumeDismissed(prefs?.dismissedStagingVolumes, inspection.volumeKey)) return false;
  return true;
}

export function formatStorageFreeBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n >= 1024 ** 4) return `${(n / (1024 ** 4)).toFixed(2)} TB`;
  if (n >= 1024 ** 3) return `${(n / (1024 ** 3)).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${(n / (1024 ** 2)).toFixed(0)} MB`;
  return `${Math.round(n)} B`;
}

export function buildExternalDeviceSummary(inspection, targetPath) {
  const label = inspection?.volumeLabel || inspection?.volumeKey || targetPath || '外置存储';
  const tags = [];
  if (inspection?.reason) tags.push(inspection.reason);
  else if (inspection?.busType) tags.push(`${inspection.busType} 外置存储`);
  const freeText = formatStorageFreeBytes(inspection?.freeBytes);
  if (freeText) tags.push(`剩余空间约 ${freeText}`);
  return {
    title: label,
    detail: tags.join(' · ') || '已检测到外置/可移动存储设备',
    path: targetPath || inspection?.path || '',
  };
}

export function stagingCandidateWarning(candidateInspection) {
  if (!candidateInspection) return '';
  if (candidateInspection.sameVolumeAs === true) {
    return '提醒：所选中转目录与目标下载目录位于同一磁盘，无法起到跨盘缓冲提速作用，建议改选本机内置 SSD/硬盘目录。';
  }
  if (candidateInspection.isExternal === true) {
    return '提醒：所选中转目录本身也位于外置/移动磁盘，建议改选本机内置硬盘或 SSD 目录。';
  }
  const free = Number(candidateInspection.freeBytes);
  if (Number.isFinite(free) && free > 0 && free < 10 * 1024 ** 3) {
    return `提醒：所选中转目录剩余空间仅约 ${formatStorageFreeBytes(free)}，下载大体积测序数据时可能空间不足。`;
  }
  return '';
}

export function addDismissedVolume(existing, volumeKey) {
  const clean = String(volumeKey || '').trim();
  if (!clean) return Array.isArray(existing) ? [...existing] : [];
  const list = Array.isArray(existing) ? [...existing] : [];
  if (!isVolumeDismissed(list, clean)) list.push(clean);
  return list.slice(-64);
}
