import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeVolumeKey,
  isVolumeDismissed,
  shouldSuggestStaging,
  formatStorageFreeBytes,
  buildExternalDeviceSummary,
  stagingCandidateWarning,
  addDismissedVolume,
} from '../external-staging.mjs';
import { taskPhaseText } from '../error-detail.mjs';
import { defaultPreferences, validPreferencesSnapshot } from '../preferences.mjs';

test('shouldSuggestStaging triggers only for external volumes when staging is off and volume is not dismissed', () => {
  const ext = { isExternal: true, volumeKey: 'F:\\', volumeLabel: 'F: Elements', reason: 'USB 外置磁盘（exFAT）' };
  const internal = { isExternal: false, volumeKey: 'C:\\' };

  assert.equal(shouldSuggestStaging(ext, defaultPreferences()), true);
  assert.equal(shouldSuggestStaging(internal, defaultPreferences()), false);
  assert.equal(shouldSuggestStaging(ext, { ...defaultPreferences(), stagingEnabled: true }), false);
  assert.equal(
    shouldSuggestStaging(ext, { ...defaultPreferences(), dismissedStagingVolumes: ['f:\\'] }),
    false,
    'volume dismissal match must be case-insensitive'
  );
  assert.equal(
    shouldSuggestStaging(
      { ...ext, volumeKey: 'G:\\' },
      { ...defaultPreferences(), dismissedStagingVolumes: ['F:\\'] }
    ),
    true,
    'dismissing F:\\ must not silence G:\\'
  );
});

test('stagingCandidateWarning warns on same-volume, external staging dir, and low free space', () => {
  assert.match(stagingCandidateWarning({ sameVolumeAs: true, isExternal: false }), /同一磁盘/);
  assert.match(stagingCandidateWarning({ sameVolumeAs: false, isExternal: true }), /外置\/移动磁盘/);
  assert.match(stagingCandidateWarning({ sameVolumeAs: false, isExternal: false, freeBytes: 4 * 1024 ** 3 }), /剩余空间仅约/);
  assert.equal(stagingCandidateWarning({ sameVolumeAs: false, isExternal: false, freeBytes: 80 * 1024 ** 3 }), '');
});

test('addDismissedVolume deduplicates case-insensitively and caps at 64 entries', () => {
  let list = addDismissedVolume([], 'F:\\');
  list = addDismissedVolume(list, 'f:\\');
  assert.deepEqual(list, ['F:\\']);
  assert.equal(isVolumeDismissed(list, 'F:\\'), true);
  assert.equal(normalizeVolumeKey('  /Volumes/WD  '), '/volumes/wd');
  const summary = buildExternalDeviceSummary(
    { volumeLabel: 'F: Elements (WD Elements SE 2622)', reason: 'USB 外置磁盘（exFAT）', freeBytes: 2.5 * 1024 ** 4 },
    'F:\\data'
  );
  assert.match(summary.title, /WD Elements SE 2622/);
  assert.match(summary.detail, /2\.50 TB/);
  assert.equal(formatStorageFreeBytes(50 * 1024 ** 3), '50.0 GB');
});

test('staging transfer phases render during running and clear after completion', () => {
  assert.equal(taskPhaseText({ state: 'running', control: 'continue', transfer_phase: 'staging_waiting' }), '等待外置盘顺序搬运队列');
  assert.equal(taskPhaseText({ state: 'running', control: 'continue', transfer_phase: 'staging_copying' }), '正在顺序搬运至目标盘');
  assert.equal(taskPhaseText({ state: 'completed', control: 'continue', transfer_phase: 'staging_copying' }), '');
  assert.equal(validPreferencesSnapshot({ revision: 1, preferences: { ...defaultPreferences(), dismissedStagingVolumes: ['F:\\'] } }), true);
});
