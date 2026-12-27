import React, { useEffect, useState } from 'react';
import { bus, projectRoot } from '../store.js';
import { mask, validEnvKey, parseSecretPaste } from '../env-prompt.js';
import { SecretTarget, useSecretTarget, OtherSources } from './SecretTarget.jsx';
import { copyText } from '../platform/web.js';

export default function Secrets() {
  const [root,setRoot] = useState(projectRoot);
  useEffect(() => bus.on('project',setRoot),[]);
  return <Manager key={root} root={root} />;
}

function Manager({root}) {
  const model = useSecretTarget(root,[]);
  const {files,snapshot,select,saving,loading,rescan} = model;
  const [search,setSearch] = useState('');
  const [notice,setNotice] = useState('');
  const query = search.trim().toLowerCase();
  const matches = files.filter(f => !f.error && (f.label.toLowerCase().includes(query) ||
    f.keys.some(k => k.key.toLowerCase().includes(query))));
  useEffect(() => bus.on('env-updated', ({file}) => {
    if (root !== projectRoot) return;
    // Never redirect an in-progress edit to a different file, even if the
    // chat prompt just saved one. The snapshot check protects stale drafts.
    setNotice(`Saved from chat: ${file}. Rescan for changes.`);
  }),[root]);
  function saved({scope,file}) {
    setNotice(`Updated ${file}. Restart affected processes to pick up changes.`);
    if (scope === 'global') bus.emit('config-dirty',{reason:'Global secrets changed'});
    rescan();
  }
  return <div className="panel-body secret-manager">
    <div className="secrets-scroll">
      <div className="secret-heading"><strong>Secrets</strong><span>{files.filter(f => f.exists).length} files</span></div>
      <input type="search" className="secret-find" placeholder="Find a name or file across scopes" aria-label="Find a variable name or file"
        spellCheck={false} value={search} onChange={e => setSearch(e.target.value)} disabled={saving || loading} />
      {query && <div className="secret-results">
        {!matches.length && <div className="cfg-hint">No matching names or files.</div>}
        {matches.map(f => <button key={f.file} className="secret-match" disabled={saving || loading}
          onClick={() => { setSearch(''); select(f.file); }}>
          <strong>{f.label}</strong>
          <span>{[...new Set(f.keys.filter(k => k.key.toLowerCase().includes(query)).map(k => k.key))].join(', ') || (f.exists ? 'Open' : 'Create')}</span>
        </button>)}
      </div>}
      <SecretTarget model={model} />
      {notice && <div className="secret-notice" role="status">{notice}
        <button className="tb-btn" onClick={() => setNotice('')}>Dismiss</button>
      </div>}
      {snapshot && <Assignments key={snapshot.file} model={model} saved={saved} />}
      <div className="cfg-hint secret-help">Values are masked by default. Keep dotenv files out of version control. Template files, shell scripts and links are excluded.</div>
    </div>
  </div>;
}

function Assignments({model,saved}) {
  const {snapshot:{rows,file},write,saving,setError} = model;
  const [newKey,setKey] = useState('');
  const [newValue,setValue] = useState('');
  const [edit,setEdit] = useState(null);
  const [shown,setShown] = useState(null);
  const [copied,setCopied] = useState(null);
  const duplicate = rows.some(row => row.key === newKey);
  const canAdd = validEnvKey(newKey) && !duplicate && newValue.trim() && !edit && !saving;
  useEffect(() => {
    const hide = () => setShown(null);
    window.addEventListener('blur',hide);
    return () => window.removeEventListener('blur',hide);
  },[]);
  async function save(pairs,opts) {
    const result = await write(pairs,opts);
    if (result) saved(result);
  }
  function paste(e,key,change) {
    try {
      const parsed = parseSecretPaste(e.clipboardData.getData('text'),[key]);
      if (!parsed) return;
      e.preventDefault();
      if (Object.hasOwn(parsed,key)) change(parsed[key]);
      else setError('Paste a value or an assignment matching the selected name.');
    } catch {
      e.preventDefault(); setError('Use one single-line value.');
    }
  }
  async function copy(row) {
    if (await copyText(row.value)) {
      setCopied(row.line);
      setTimeout(() => setCopied(null),1500);
    } else setError('Clipboard unavailable.');
  }
  function begin(row,remove) {
    setShown(null);
    setEdit({line:row.line,remove,value:''});
  }
  return <>
    <div className="secret-heading"><strong>Variables</strong><span>{rows.length} assignments</span></div>
    {!rows.length && <p className="cfg-hint">No assignments here. Add one below or choose another file.</p>}
    {rows.map(({key,value,line},i) => {
      const active = edit?.line === line;
      const same = rows.filter(row => row.key === key);
      const shadowed = same.at(-1).line !== line;
      const update = value => setEdit({...edit,value});
      const submit = () => save({[key]:edit.value},{line,remove:edit.remove ? key : undefined});
      return <div className="secret-item" key={line}>
        <div className="secret-row">
          <span className="secret-key">{key}<small>Line {line+1}{same.length > 1 && (shadowed ? ` · shadowed by line ${same.at(-1).line+1}` : ' · last assignment')}</small></span>
          {active ? <>
            {edit.remove ? <span className="secret-delete">Remove line {line+1} from {file}?</span>
              : <input autoFocus type="password" className="secret-val" autoComplete="off" spellCheck={false}
                  aria-label={`Replacement for ${key}`} placeholder="New value" disabled={saving} value={edit.value}
                  onChange={e => update(e.target.value)} onPaste={e => paste(e,key,update)} onKeyDown={e => {
                    if (e.key === 'Escape') setEdit(null);
                    if (e.key === 'Enter' && edit.value.trim() && !saving) submit();
                  }} />}
            <button className="send-btn" onClick={submit} disabled={saving || (!edit.remove && !edit.value.trim())}>{edit.remove ? 'Remove' : 'Save'}</button>
            <button className="tb-btn" disabled={saving} onClick={() => setEdit(null)}>Cancel</button>
          </> : <>
            <button className="secret-val" aria-label={shown === line ? 'Hide value' : 'Reveal value'}
              onClick={() => setShown(shown === line ? null : line)} disabled={!!edit || !value || saving}>
              {!value ? '(empty)' : shown === line ? value : mask(value)}
            </button>
            <div className="secret-actions">
              <button className="tb-btn secret-edit" disabled={saving || !!edit} onClick={() => begin(rows[i],false)}>Edit</button>
              <button className="tb-btn" disabled={saving || !!edit || !value} onClick={() => copy(rows[i])}>{copied === line ? 'Copied' : 'Copy'}</button>
              <button className="tb-btn" disabled={saving || !!edit} onClick={() => begin(rows[i],true)}>Delete</button>
            </div>
          </>}
        </div>
        <OtherSources model={model} name={key} />
      </div>;
    })}
    <div className="secret-heading"><strong>Add a variable</strong></div>
    <div className="cfg-row secret-new">
      <input value={newKey} onChange={e => setKey(e.target.value)} aria-label="New variable name" spellCheck={false} disabled={!!edit || saving} placeholder="Variable name" />
      <input type="password" autoComplete="off" aria-label="New secret value" spellCheck={false} disabled={!!edit || saving}
        value={newValue} placeholder="Value" onPaste={e => paste(e,newKey,setValue)} onChange={e => setValue(e.target.value)} />
      <button className="send-btn" onClick={() => save({[newKey]:newValue})} disabled={!canAdd}>Add</button>
    </div>
    {duplicate && <div className="cfg-hint">Already in this file. Choose Edit on the intended line.</div>}
    {newKey && !validEnvKey(newKey) && <div className="cfg-hint">Use letters, digits and underscores. Do not start with a digit.</div>}
    {newKey && <OtherSources model={model} name={newKey} />}
  </>;
}
