import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { projectRoot, bus } from '../store.js';
import { hintFor, validEnvKey, parseSecretPaste } from '../env-prompt.js';
import { useSecretTarget, SecretTarget, OtherSources } from './SecretTarget.jsx';

// A turn can ask for names, never a destination, shell command or default
// value. Only a deliberate Save writes, and it never replays the turn.
export default function EnvPromptModal({ names = [], root = projectRoot, onClose, onSaved }) {
  const [origin] = useState(root);
  const requested = [...new Set(names.filter(validEnvKey))];
  const model = useSecretTarget(origin,requested);
  const dialog = useRef(null);
  useEffect(() => {
    const previous = document.activeElement;
    dialog.current?.focus();
    const off = bus.on('project', () => onClose?.());
    return () => { off(); previous?.focus(); };
  },[]);
  if (origin !== root || root !== projectRoot) return null;
  function keydown(e) {
    e.stopPropagation();
    if (e.key === 'Escape' && !model.saving) onClose?.();
    if (e.key !== 'Tab') return;
    const inputs = dialog.current.querySelectorAll('button:enabled, input:enabled, select:enabled');
    const first = inputs[0], last = inputs[inputs.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last?.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first?.focus(); }
  }
  return createPortal(<div className="modal-back secret-overlay" onKeyDown={keydown}>
    <div ref={dialog} tabIndex={-1} className="modal env-modal" role="dialog" aria-modal="true" aria-labelledby="secret-dialog-title">
      <div id="secret-dialog-title" className="modal-title">{requested.length ? 'Requested secrets' : 'Add secrets'}</div>
      <div className="env-modal-sub">{requested.length ? 'Check that you trust this request. ' : ''}
        Values are saved in the selected file, not sent in chat. Saving won’t rerun a task.</div>
      <SecretTarget model={model} />
      {!model.snapshot && requested.length > 0 && <div className="secret-requested">Requested: {requested.join(', ')}</div>}
      <PromptFields key={JSON.stringify([model.snapshot?.file,requested])} {...{model,requested,onClose,onSaved}} />
    </div>
  </div>, document.body);
}

function PromptFields({model,requested,onClose,onSaved}) {
  const {snapshot,saving,write,setError} = model;
  const [names,setNames] = useState(requested);
  const [newKey,setNewKey] = useState('');
  const [values,setValues] = useState({});
  const [reveal,setReveal] = useState(null);
  const [confirmed,setConfirmed] = useState(false);
  const filled = names.filter(key => Object.hasOwn(values,key) && values[key].trim());
  const replaces = filled.filter(key => snapshot?.rows.findLast(row => row.key === key)?.value.trim());
  const canAdd = validEnvKey(newKey) && !names.includes(newKey);
  function add() {
    if (!canAdd || saving) return;
    setNames([...names,newKey]); setNewKey('');
  }
  function update(next) {
    setConfirmed(false);
    setValues(old => ({...old,...next}));
    setError('');
  }
  function paste(e) {
    const text = e.clipboardData.getData('text');
    try {
      const matches = parseSecretPaste(text,names);
      if (matches == null) return;
      e.preventDefault();
      if (Object.keys(matches).length) update(matches);
      else setError('No matching names. Paste a single value or matching assignments.');
    } catch {
      e.preventDefault();
      setError('Check the pasted assignments. Use one line per name.');
    }
  }
  const disabled = !snapshot || saving || !filled.length || (replaces.length > 0 && !confirmed);
  async function save() {
    if (disabled) return;
    const result = await write(Object.fromEntries(filled.map(key => [key,values[key]])));
    if (!result) return;
    setValues({}); setReveal(null);
    onSaved?.(result);
  }
  return <>
    {snapshot && <div className="env-modal-rows">
      {names.map((name,i) => {
        const rows = snapshot.rows.filter(row => row.key === name);
        const last = rows.at(-1);
        return <div className="env-modal-row" key={name}>
          <label htmlFor={`secret-field-${i}`} className="env-modal-key">{name}
            <span className="env-modal-hint">{last ? `${last.value.trim() ? 'Set' : 'Empty'} · line ${last.line+1}${rows.length > 1 ? ' (last assignment)' : ''}` : hintFor(name)}</span>
          </label>
          <OtherSources model={model} name={name} />
          <div className="env-modal-input-wrap">
            <input id={`secret-field-${i}`} autoFocus={i === 0} type={name === reveal ? 'text' : 'password'} autoComplete="off"
              spellCheck={false} disabled={saving} value={Object.hasOwn(values,name) ? values[name] : ''}
              placeholder={last?.value.trim() ? 'Leave blank to keep' : 'Paste value'}
              onChange={e => update({[name]:e.target.value})} onPaste={paste} />
            <button className="tb-btn env-eye" disabled={saving} onClick={() => setReveal(name === reveal ? null : name)}>
              {name === reveal ? 'Hide' : 'Show'}
            </button>
          </div>
        </div>;
      })}
      <div className="env-modal-add">
        <input autoFocus={!names.length} aria-label="New variable name" placeholder="Variable name" disabled={saving} spellCheck={false}
          value={newKey} onChange={e => setNewKey(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') add(); }} />
        <button className="tb-btn" onClick={add} disabled={!canAdd || saving}>Add field</button>
      </div>
    </div>}
    {replaces.length > 0 && <label className="secret-confirm">
      <input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} disabled={saving} />
      Replace existing values for {replaces.join(', ')} in this file
    </label>}
    <div className="env-modal-actions">
      <button className="tb-btn" aria-label="Manage secrets" disabled={saving} onClick={() => { onClose?.(); bus.emit('open-tab',{id:'secrets'}); }}>Manage secrets</button>
      <button className="tb-btn" onClick={onClose} disabled={saving}>Cancel</button>
      <button className="send-btn" onClick={save} disabled={disabled}>{saving ? 'Saving…' : 'Save'}</button>
    </div>
    <div className="modal-hint">Paste matching NAME=VALUE lines to fill multiple fields. Switching files clears entered values.</div>
  </>;
}
