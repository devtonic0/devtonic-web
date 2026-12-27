import React, { useCallback, useEffect, useRef, useState } from 'react';
import { projectRoot, bus, loadMissionAsync } from '../store.js';
import { readEnvSnapshot, scanEnvFiles, suggestEnvFile, saveEnvVars, deleteEnvVar } from '../env-prompt.js';
import './secrets.css';

// A file is identified by its absolute path, never by a tab index. Selecting a
// different file immediately invalidates pending reads and drops the old rows.
export function useSecretTarget(root, names) {
  const [state, set] = useState({ files:[], loading:true });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const generation = useRef(0);
  const locked = useRef(false);
  const requested = names.join(',');
  const load = useCallback(async (pick, cached) => {
    if (locked.current) return;
    const id = ++generation.current;
    const current = () => generation.current === id && root === projectRoot;
    setError('');
    set({files:cached || [], loading:true, target:cached?.find(f => f.file === pick)});
    let files = cached || [];
    try {
      if (!cached) {
        const mission = root ? await loadMissionAsync(root) : {};
        if (!current()) return;
        files = await scanEnvFiles(root, {mission});
      }
      if (!current()) return;
      const file = pick ?? suggestEnvFile(files,requested ? requested.split(',') : []);
      const target = files.find(f => f.file === file);
      if (!target || target.error) {
        set({files});
        if (pick) setError('This file is unavailable. Select a file before continuing.');
        return;
      }
      const snapshot = await readEnvSnapshot(file,{root});
      if (!current()) return;
      if (snapshot.exists !== target.exists) throw new Error('File changed.');
      set({files,target,snapshot});
    } catch {
      if (current()) {
        set({files});
        setError('Could not open this location. Check the directory, links and permissions, then rescan.');
      }
    }
  },[root,requested]);
  useEffect(() => {
    load();
    const off = bus.on('project', () => { generation.current++; });
    return () => { generation.current++; off(); };
  },[load]);

  async function write(pairs, {line, remove} = {}) {
    const {snapshot} = state;
    if (!snapshot || locked.current || projectRoot !== root) return;
    const id = generation.current;
    const current = () => generation.current === id && root === projectRoot;
    const options = {root, current, expected:snapshot, line};
    locked.current = true;
    setSaving(true); setError('');
    try {
      const result = remove
        ? await deleteEnvVar(remove,snapshot.file,options)
        : await saveEnvVars(pairs,snapshot.file,options);
      if (current()) return { names:result?.written ?? [remove], file:snapshot.file, scope:snapshot.scope };
    } catch {
      if (current()) setError('Not saved. The file may have changed or become inaccessible. Rescan and check the path before trying again.');
    } finally {
      locked.current = false;
      if (current()) setSaving(false);
    }
  }
  return { ...state, saving, error, setError, write, select:file => load(file,state.files), rescan:() => load(state.target?.file) };
}

export function SecretTarget({ model }) {
  const {files,target,select,rescan,saving,loading,error} = model;
  return <div className="secret-target">
    <div className="env-modal-target">
      <span className="env-modal-target-label">File</span>
      <select aria-label="Environment file" className="session-select" value={target?.file || ''} disabled={saving || loading}
        onChange={e => select(e.target.value)}>
        <option value="" disabled>{loading ? 'Scanning…' : 'Choose a file'}</option>
        {['Project','Create in project','Global'].map(group => {
          const options = files.filter(f => (f.scope === 'global' ? 'Global' : f.exists || f.error ? 'Project' : 'Create in project') === group);
          return options.length ? <optgroup key={group} label={group}>
            {options.map(f => <option key={f.file} value={f.file} disabled={f.error}>
              {f.label} · {f.error ? 'unavailable' : f.exists ? `${f.keys.length} entries` : 'create'}
            </option>)}
          </optgroup> : null;
        })}
      </select>
      <button type="button" className="tb-btn" onClick={rescan} disabled={saving || loading}>Rescan</button>
    </div>
    {target && <>
      <div className="secret-destination"><strong>{target.scope === 'global' ? 'Global · all projects' : 'Project'}</strong>
        <span>{target.exists ? 'Existing file' : 'New file on save'}</span></div>
      <div className="env-modal-target-path" dir="ltr">{target.file}</div>
      {target.scope === 'global'
        ? <div className="env-modal-warn">Shared with other Hermes projects. Use only for global credentials.</div>
        : !['.env.local','.env'].includes(target.rel)
          ? <div className="env-modal-warn">This file is for its app or mode. Devtonic does not load it into project-wide chat.</div>
          : <div className="cfg-hint">For CLI chat, inherited variables win, then root .env.local, then root .env. Other apps may load files differently.</div>}
    </>}
    {!loading && !target && !error && <div className="cfg-hint">Choose a destination explicitly. Global files are shared across projects.</div>}
    {error && <div role="alert" className="env-modal-error">{error}</div>}
  </div>;
}

export function OtherSources({ model, name }) {
  const others = model.files.filter(f => f.file !== model.target.file && f.keys.some(k => k.key === name));
  const inherited = Object.hasOwn(window.process?.env ?? {},name);
  if (!others.length && !inherited) return null;
  const local = model.target.scope === 'project' && model.target.rel === '.env' &&
    others.some(f => f.scope === 'project' && f.rel === '.env.local');
  return <div className="secret-elsewhere">
    {inherited ? 'Inherited value takes precedence in CLI chat. ' : local ? 'Shadowed by .env.local in CLI chat. ' : ''}
    {others.length > 0 && <>Also in: {others.map(f => f.label).join(', ')}.</>}
  </div>;
}
