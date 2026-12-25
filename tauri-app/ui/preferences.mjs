// No browser storage or account data. Legacy picker returns a narrow native projection only.
export const defaultPreferences = () => ({ theme:'system', defaultDownloadDirectory:null, verifyMd5Default:false, maxConcurrentFiles:5, showAdvancedDownloadOptions:false, loggingEnabled:false, stagingEnabled:false, stagingDir:null, dismissedStagingVolumes:[], previewChannelEnabled:false });
export function validPreferencesSnapshot(value) {
  const p = value?.preferences;
  return Number.isSafeInteger(value?.revision) && value.revision >= 0 && p && ['system','light','dark'].includes(p.theme) && (p.defaultDownloadDirectory === null || typeof p.defaultDownloadDirectory === 'string') && typeof p.verifyMd5Default === 'boolean' && (p.maxConcurrentFiles === undefined || (Number.isInteger(p.maxConcurrentFiles) && p.maxConcurrentFiles >= 1 && p.maxConcurrentFiles <= 32)) && (p.showAdvancedDownloadOptions === undefined || typeof p.showAdvancedDownloadOptions === 'boolean') && (p.loggingEnabled === undefined || typeof p.loggingEnabled === 'boolean') && (p.stagingEnabled === undefined || typeof p.stagingEnabled === 'boolean') && (p.stagingDir === undefined || p.stagingDir === null || typeof p.stagingDir === 'string') && (p.dismissedStagingVolumes === undefined || (Array.isArray(p.dismissedStagingVolumes) && p.dismissedStagingVolumes.every(v => typeof v === 'string'))) && (p.previewChannelEnabled === undefined || typeof p.previewChannelEnabled === 'boolean');
}
export function validLegacyPreferences(p) {
  if (!p || typeof p !== 'object' || Object.keys(p).sort().join(',') !== 'defaultDirectory,engines,verifyMd5') return false;
  return (p.defaultDirectory === null || (typeof p.defaultDirectory === 'string' && p.defaultDirectory.length > 0 && p.defaultDirectory.length <= 4096))
    && (p.verifyMd5 === null || typeof p.verifyMd5 === 'boolean') && Array.isArray(p.engines) && p.engines.length <= 5
    && p.engines.every(e => e && Object.keys(e).sort().join(',') === 'engine,protocol' && ['http','bio','ftp','sftp','ftps'].includes(e.protocol) && ['native','aria2','axel','curl','inherit'].includes(e.engine));
}
export function createPreferences({ invoke, render = () => {}, apply = () => {}, captureThemeInteraction = () => undefined }) {
  const state = { baseline:null, draft:defaultPreferences(), busy:false, error:'', message:'尚未读取设置', editRevision:0, legacyPreview:null };
  let initialApplied = false;
  const dirty = () => !!state.baseline && JSON.stringify(state.draft) !== JSON.stringify(state.baseline.preferences);
  return {
    state, dirty,
    edit(patch) { state.legacyPreview = null; state.draft = { ...state.draft, ...patch }; ++state.editRevision; state.message = '修改尚未保存'; render(); },
    async load() {
      if (state.busy) return;
      const editRevision = state.editRevision;
      const preserveDraft = dirty() || (!state.baseline && state.editRevision > 0);
      state.busy = true; state.error = ''; render();
      try {
        const result = await invoke('get_preferences');
        if (!validPreferencesSnapshot(result)) throw new Error('设置响应格式无效');
        state.baseline = structuredClone(result);
        if (!preserveDraft && editRevision === state.editRevision) state.draft = structuredClone(result.preferences);
        // Only initial startup applies download defaults; reload never changes a working draft.
        if (!initialApplied) { initialApplied = true; apply(result.preferences, 'load'); }
        state.message = editRevision === state.editRevision ? '设置已读取' : '设置已读取；保留正在编辑的输入';
      } catch (error) { state.error = String(error); state.message = ''; }
      finally { state.busy = false; render(); }
    },
    async chooseLegacy() {
      if (state.busy || !state.baseline || dirty()) return;
      state.busy = true; state.error = ''; state.legacyPreview = null; render();
      try {
        const result = await invoke('choose_legacy_settings');
        if (result === null) { state.message = '已取消读取；设置未改动'; return; }
        if (!validLegacyPreferences(result)) throw new Error('invalid');
        state.legacyPreview = structuredClone(result);
        state.message = '旧版设置已读取，请核对后显式应用；尚未保存';
      } catch (_) { state.error = '无法读取旧版设置，请选择受支持的 settings.json，确认目录存在后重试；设置未改动'; }
      finally { state.busy = false; render(); }
    },
    cancelLegacy() { if (!state.busy) { state.legacyPreview = null; state.message = '已取消导入；设置未改动'; render(); } },
    async applyLegacy() {
      if (state.busy || !state.baseline || !state.legacyPreview || dirty()) return;
      const p = state.legacyPreview;
      const editRevision = state.editRevision;
      const request = {expectedRevision:state.baseline.revision, preferences:{...state.baseline.preferences}};
      if (p.defaultDirectory !== null) request.preferences.defaultDownloadDirectory = p.defaultDirectory;
      if (p.verifyMd5 !== null) request.preferences.verifyMd5Default = p.verifyMd5;
      state.busy = true; state.error = ''; render();
      try {
        const result = await invoke('update_preferences', {request});
        if (!validPreferencesSnapshot(result)) throw new Error('invalid');
        state.baseline = structuredClone(result);
        if (editRevision === state.editRevision) state.draft = structuredClone(result.preferences);
        state.legacyPreview = null; ++state.editRevision;
        apply(result.preferences, 'legacy');
        state.message = '旧版下载偏好已应用并保存；外观保持当前，未导入账号或未完成任务';
      } catch (_) {
        state.legacyPreview = null;
        state.error = '未确认应用结果；请重新读取新设置后核对，不会自动重试';
      } finally { state.busy = false; render(); }
    },
    async save() {
      if (state.busy || !dirty()) return;
      const editRevision = state.editRevision;
      const themeInteraction = captureThemeInteraction();
      const request = { expectedRevision:state.baseline.revision, preferences:structuredClone(state.draft) };
      state.busy = true; state.error = ''; render();
      try {
        const result = await invoke('update_preferences', { request });
        if (!validPreferencesSnapshot(result)) throw new Error('设置保存响应无效；请重新读取确认');
        state.baseline = structuredClone(result);
        if (editRevision === state.editRevision) state.draft = structuredClone(result.preferences);
        apply(result.preferences, 'save', themeInteraction); state.message = '设置已保存';
      } catch (error) { state.error = String(error); state.message = '未确认保存；输入已保留，可重新读取设置后再保存'; }
      finally { state.busy = false; render(); }
    },
    async savePatch(patch) {
      if (state.busy || !state.baseline || !patch || typeof patch !== 'object') return false;
      const keys = Object.keys(patch);
      if (!keys.length) return false;
      const nextPrefs = { ...state.baseline.preferences, ...patch };
      const request = { expectedRevision: state.baseline.revision, preferences: nextPrefs };
      state.busy = true; state.error = ''; render();
      try {
        const result = await invoke('update_preferences', { request });
        if (!validPreferencesSnapshot(result)) throw new Error('设置保存响应无效；请重新读取确认');
        state.baseline = structuredClone(result);
        for (const k of keys) state.draft[k] = result.preferences[k];
        state.message = dirty() ? '开关已保存；其余修改尚未保存' : '设置已保存';
        return true;
      } catch (error) {
        for (const k of keys) state.draft[k] = state.baseline.preferences[k];
        state.error = String(error);
        state.message = '开关保存失败，已恢复原值';
        return false;
      } finally {
        state.busy = false;
        render();
      }
    },
    applyReset(snapshot) {
      if (!validPreferencesSnapshot(snapshot)) return;
      state.baseline = structuredClone(snapshot);
      state.draft = structuredClone(snapshot.preferences);
      state.legacyPreview = null;
      state.error = '';
      state.message = '已重置本地所有配置';
      ++state.editRevision;
      apply(snapshot.preferences, 'save');
      render();
    }
  };
}
export function createDownloadDefaults() {
  let directoryTouched = false, md5Touched = false;
  return {
    touchDirectory() { directoryTouched = true; }, touchMd5() { md5Touched = true; },
    apply(p, writeDirectory, writeMd5) { if (!directoryTouched) writeDirectory(p.defaultDownloadDirectory || ''); if (!md5Touched) writeMd5(p.verifyMd5Default); }
  };
}
