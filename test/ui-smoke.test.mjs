// UI smoke test: boot the bridge against the built UI, load it in headless
// Chrome, open every panel and assert it renders with no console errors,
// uncaught exceptions or failed requests.
//
// Needs `npm run build` first (serves dist/) and a local Chrome/Chromium
// (auto-detected; override with DEVTONIC_CHROME). Without Chrome the test is
// skipped locally but fails in CI, so the check can't silently disappear.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { findChrome, launchChrome, waitFor } from "./helpers/cdp.mjs";

const PORT = 4791, TOKEN = "smoketoken";
const DIST_INDEX = path.resolve("dist", "index.html");
const chrome = findChrome();
const skip = !fs.existsSync(DIST_INDEX)
  ? "dist/ not built (run npm run build)"
  : !chrome && !process.env.CI ? "no Chrome/Chromium found (set DEVTONIC_CHROME)" : false;

// Include every panel, including those only available through the finder.
const PANELS = [
  'Hermes', 'Agents', 'Tasks', 'Schedules', 'Workers', 'Usage', 'Servers', 'Processes', 'Map', 'Browser',
  'Architecture', 'Features', 'Progress', 'Terminal', 'Git', 'Git diff', 'Database', 'Flow',
  'Notes', 'Code', 'Config', 'Secrets', 'Workspace', 'Settings', 'Help',
];

// Isolated HOME with a tiny project so panels have something to read and the
// user's real settings/mission files are never touched.
function fixtureHome({ setupDone = true } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "devtonic-smoke-"));
  const proj = path.join(home, "demo-project");
  fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(proj, "devtonic.config.json"), JSON.stringify({
    notes: '# Demo\n<script>throw Error("unsafe notes")</script> <img src=x onerror=alert(1)> [bad](javascript:alert(1))', todos: [{ id: "t1", text: "ship", done: false }],
    phases: [{ id: "p1", name: "Build", status: "active" }],
    features: [{ name: "Smoke", desc: "renders", status: "live", stack: ["node"] }],
  }, null, 2));
  fs.writeFileSync(path.join(proj, "README.md"), "# demo\n");
  fs.writeFileSync(path.join(home, ".hermes-mission-control.json"), JSON.stringify({
    setupDone, lastProject: proj, recentProjects: [proj],
    usageRates: { [JSON.stringify(['openai-codex', 'gpt-demo-900k'])]: { input: 2000000 } },
  }));
  return home;
}

async function bootServer(home, extraEnv = {}) {
  const env = { PATH: process.env.PATH, TMPDIR: os.tmpdir(), HOME: home, USERPROFILE: home,
    DEVTONIC_AGENT_API: '0', DEVTONIC_HERMES: path.join(home, 'no-such-agent'), DEVTONIC_PORT: String(PORT), DEVTONIC_TOKEN: TOKEN, ...extraEnv };
  const p = spawn(process.execPath, ["server/index.mjs"], { env, stdio: ["ignore", "pipe", "pipe"] });
  await new Promise((res, rej) => {
    p.stdout.on("data", d => String(d).includes("running") && res());
    p.on("error", rej);
    setTimeout(() => rej(new Error("bridge boot timeout")), 8000).unref();
  });
  return p;
}

// Errors that come from the headless environment rather than the app.
const IGNORED = [/favicon\.ico/i, /WebGL/i, /GPU stall/i, /GroupMarkerNotSet/i];
const ignorable = text => IGNORED.some(re => re.test(text));

test("ui smoke: every panel renders without console errors", { skip, timeout: 120000 }, async () => {
  assert.ok(chrome, "CI needs Chrome/Chromium for the UI smoke test (set DEVTONIC_CHROME)");
  const home = fixtureHome();
  const logs = path.join(home, '.hermes', 'logs');
  fs.mkdirSync(logs, { recursive:true });
  const stamp = new Date(Date.now() - 1000).toISOString();
  fs.writeFileSync(path.join(logs, 'agent.log'), [
    `${stamp} INFO agent.turn_usage: API call #1: model=gpt-demo provider=openai in=1000000 out=0`,
    `${stamp} INFO agent.turn_usage: API call #2: model=gpt-demo-900k provider=openai-codex in=2000000 out=0`,
  ].join('\n'));
  const srv = await bootServer(home);
  const browser = await launchChrome(chrome);
  const errors = [];
  try {
    const { send, on, evaluate } = browser;
    on("Runtime.exceptionThrown", p => {
      const d = p.exceptionDetails;
      errors.push(`exception: ${d.exception?.description ?? d.text}`);
    });
    on("Runtime.consoleAPICalled", p => {
      if (p.type !== "error" && p.type !== "assert") return;
      errors.push(`console.${p.type}: ${p.args.map(a => a.value ?? a.description ?? "").join(" ")}`);
    });
    on("Log.entryAdded", ({ entry }) => {
      if (entry.level === "error") errors.push(`log(${entry.source}): ${entry.text} ${entry.url ?? ""}`.trim());
    });
    await send("Runtime.enable");
    await send("Log.enable");
    await send("Page.enable");
    await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/?token=${TOKEN}` });

    await waitFor(() => evaluate(`!!document.querySelector(".rail") && document.querySelectorAll(".dock-tab").length > 0`),
      { label: "app shell", timeout: 20000 });
    assert.match(await evaluate(`document.querySelector(".project-switch")?.textContent ?? ""`), /demo-project/,
      "project from the fixture settings is open");

    assert.deepEqual(await evaluate(`[...document.querySelectorAll('.dock-tab .panel-label')].map(t => t.textContent)`),
      ['Hermes', 'Code', 'Terminal', 'Git']);
    for (const title of PANELS) {
      await evaluate(`document.querySelector('.rail .find').click()`);
      await waitFor(() => evaluate(`!!document.querySelector('.finder[open] [role=option]')`), { label: 'panel finder' });
      const opened = await evaluate(`(() => {
        const item = [...document.querySelectorAll('.matches button')].find(t => t.textContent.trim() === ${JSON.stringify(title)});
        item?.click(); return !!item;
      })()`);
      assert.ok(opened, `finder offers ${title}`);
      await waitFor(() => evaluate(`(() => {
        const tab = [...document.querySelectorAll('.dock-tab-active .panel-label')].find(t => t.textContent === ${JSON.stringify(title)});
        const pane = tab?.closest('.dock-panel')?.querySelector('.dock-tabpane-active');
        return !!pane?.querySelector('.panel-body') && pane.getBoundingClientRect().height > 0;
      })()`), { label: `panel "${title}" to render` });
      if (title === 'Usage') {
        const js = evaluate;
        const until = (expr, label) => waitFor(() => js(expr), { label });
        const click = selector => js(`document.querySelector(${JSON.stringify(selector)}).click()`);
        await until(`document.querySelectorAll('.du-model').length === 2`, 'usage from the isolated profile');
        const spend = `[...document.querySelectorAll('.du-metrics span')].find(el => el.textContent === 'Cost · USD')?.nextElementSibling.textContent`;
        const equivalent = `document.querySelector('.du-equivalent b').textContent`;
        const setManual = value => js(`(() => {
          const model = [...document.querySelectorAll('.du-model')].find(el => el.querySelector('strong').textContent === 'gpt-demo');
          model.querySelector('details').open = true;
          model.querySelector('input[name=input]').value = ${JSON.stringify(value)};
          model.querySelector('form').requestSubmit();
        })()`);
        const reopenUsage = async () => {
          await click('.dock-tab:has([aria-controls$="-panel-usage"]) .dock-tab-close-btn');
          await until(`!document.querySelector('.dt-usage')`, 'Usage closed');
          await click('[data-panel=usage]');
          await until(`document.querySelectorAll('.du-model').length === 2`, 'Usage reopened');
          assert.equal(await js(`document.querySelector('.du-find').disabled`), false, 'closed lookup no longer owns the button');
        };
        await js(`(() => {
          const original = window.fetch;
          const price = input => Response.json({ openai:{ models:{ 'gpt-demo':{ cost:{ input, output:10 } } } } });
          const replies = [price(2), new Response(null, { status:503 }),
            new Promise(resolve => { window.finishOldLookup = () => resolve(price(9)); }), price(4)];
          window.fetch = async (url, init) => {
            if (url !== 'https://models.dev/api.json') return original(url, init);
            const response = replies.shift();
            if (!replies.length) window.fetch = original;
            return response;
          };
        })()`);
        assert.equal(await js(equivalent), '—', 'stale token count cannot become a price');
        assert.ok(await js(`!!document.querySelector('.du-invalid-rate')`));
        await click('.du-find');
        await until(`${spend} === '≈$2.00'`, 'list price spend');
        assert.equal(await js(equivalent), '≈$4.00');
        await click('.du-reset');
        await until(`!document.querySelector('.du-invalid-rate') && !document.querySelector('.du-model input[name=input]').value`, 'clear stale override');
        await setManual('2000000');
        assert.ok(await js(`document.querySelector('.du-model details[open] input[name=input]').validity.rangeOverflow`));
        assert.equal(await js(spend), '≈$2.00', 'reject a new token count');
        await setManual('3');
        await until(`${spend} === '≈$3.00'`, 'manual price wins');
        await click('.du-find');
        await until(`document.querySelector('.dt-usage [role=alert]')?.textContent.includes('Previous rates kept')`, 'lookup failure');
        assert.equal(await js(spend), '≈$3.00');
        assert.equal(await js(equivalent), '≈$4.00');
        await setManual('');
        await until(`${spend} === '≈$2.00'`, 'blank restores the retained list price');
        await click('.du-find');
        await until(`!!document.querySelector('.du-find:disabled')`, 'slow lookup pending');
        await reopenUsage();
        await click('.du-find');
        await until(`${spend} === '≈$4.00'`, 'new lookup after reopening');
        await js(`window.finishOldLookup()`);
        await reopenUsage(); // Read saved prices, not just the current component's state.
        assert.equal(await js(`!!document.querySelector('.du-invalid-rate, .du-reset')`), false, 'reset survives reopening');
        assert.equal(await js(spend), '≈$4.00');
        assert.equal(await js(equivalent), '≈$8.00');
      }
      if (title === 'Notes') {
        await waitFor(() => evaluate(`!!document.querySelector('.notes-edit')`), { label: 'notes loaded' });
        await evaluate(`document.querySelector('.notes-toolbar button:last-child').click()`);
        await waitFor(() => evaluate(`document.querySelector('.notes-preview h1')?.textContent==='Demo'`), { label: 'markdown preview' });
        assert.equal(await evaluate(`document.querySelectorAll('.notes-preview :is(script,img,a[href])').length`), 0);
      }
    }

    // Let polling panels (Schedules, Usage, Workers, worker-report poller) tick.
    await new Promise(r => setTimeout(r, 4500));
    const real = errors.filter(e => !ignorable(e));
    assert.deepEqual(real, [], `console errors:\n${real.join("\n")}`);
  } finally {
    await browser.close();
    srv.kill();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// First-run onboarding: with no usable agent the wizard shows install steps;
// skipping it leaves a non-blocking banner that can reopen the wizard.
// DEVTONIC_HERMES at a nonexistent path makes "agent missing" deterministic
// regardless of what is installed on the machine.
test("ui smoke: first-run onboarding when the agent is missing", { skip, timeout: 60000 }, async () => {
  assert.ok(chrome, "CI needs Chrome/Chromium for the UI smoke test (set DEVTONIC_CHROME)");
  const home = fixtureHome({ setupDone: false });
  const srv = await bootServer(home, { DEVTONIC_HERMES: path.join(home, "no-such-agent") });
  const browser = await launchChrome(chrome);
  const errors = [];
  try {
    const { send, on, evaluate } = browser;
    on("Runtime.exceptionThrown", p => errors.push(`exception: ${p.exceptionDetails.exception?.description ?? p.exceptionDetails.text}`));
    on("Runtime.consoleAPICalled", p => {
      if (p.type === "error") errors.push(`console.error: ${p.args.map(a => a.value ?? a.description ?? "").join(" ")}`);
    });
    await send("Runtime.enable");
    await send("Page.enable");
    await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/?token=${TOKEN}` });

    const wizardText = () => evaluate(`document.querySelector("[data-testid=setup-wizard]")?.textContent ?? ""`);
    await waitFor(wizardText, { label: "setup wizard", timeout: 20000 });
    const text = await wizardText();
    assert.match(text, /DEVTONIC_HERMES points at a missing binary/);
    assert.match(text, /install\.(sh|ps1)/, "manual install command is shown");
    assert.match(text, /hermes model/);
    assert.equal(await evaluate(`document.querySelectorAll(".setup-steps li").length > 2`), true);

    const click = label => evaluate(`(() => {
      const b = [...document.querySelectorAll("button")].find(b => b.textContent.trim().startsWith(${JSON.stringify(label)}));
      if (!b) return false; b.click(); return true;
    })()`);
    assert.ok(await click("skip for now"));
    await waitFor(() => evaluate(`!document.querySelector("[data-testid=setup-wizard]") && !!document.querySelector("[data-testid=agent-banner]")`),
      { label: "agent banner after skip" });
    assert.ok(await click("install instructions"));
    await waitFor(() => evaluate(`!!document.querySelector("[data-testid=setup-wizard]")`), { label: "wizard reopened from banner" });

    const real = errors.filter(e => !ignorable(e));
    assert.deepEqual(real, [], `console errors:\n${real.join("\n")}`);
  } finally {
    await browser.close();
    srv.kill();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// The real bridge, rc-dock pointer events and a local, deterministic Hermes.
test('workspace: move a running turn, restore drafts, route worker after reload and sanitize Markdown', { skip, timeout: 90000 }, async t => {
  const home = fixtureHome();
  const root = path.join(home, 'demo-project');
  const other = path.join(home, 'another-project');
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other,'devtonic.config.json'), '{}');
  const settings = path.join(home, '.hermes-mission-control.json');
  fs.writeFileSync(settings,JSON.stringify({setupDone:true,lastProject:root,recentProjects:[root,other],
    chatSessionsByProject:{[root]:['Original','Other'],[other]:['Original']}}));
  const git = (...args) => execFileSync('git', ['-C',root,'-c','user.name=Test','-c','user.email=test@example.org',...args]);
  git('init','-q');
  fs.writeFileSync(path.join(root,'color.js'),'original\n');
  const source = '#!/usr/bin/env python3\ngreeting_label = "Hello"\nvalue = ';
  fs.writeFileSync(path.join(root,'example'),source);
  git('add','color.js','example'); git('commit','-qm','fixture');
  const worker = path.join(home,'.hermes','fix-workers','QA-JOB');
  fs.mkdirSync(worker,{recursive:true});
  const cli = path.join(home,'hermes');
  fs.writeFileSync(cli,`#!/usr/bin/env node
const fs = require('fs');
const args=process.argv.slice(2), dir=${JSON.stringify(worker)};
const emit = event => console.log(JSON.stringify(event));
if (!args.includes('stream-json') || process.env.DEVTONIC_TOKEN || process.cwd()!==${JSON.stringify(root)}) process.exit(1);
if (!args.includes('--create-if-missing')) {
  emit({type:'result',exit_code:1,error:"No session found matching '"+args.at(-1)+"'."});
  process.exit(1);
}
const prompt = process.argv[process.argv.indexOf('-q')+1];
const token = prompt.endsWith('Add inline validation to the signup form') ? 'queue-test-wait'
  : prompt.endsWith('Check the form on mobile') ? 'queue-test-later'
  : prompt.endsWith('Check keyboard navigation first') ? 'queue-test-first'
  : prompt.match(/queue-test-[a-z]+$/)?.[0];
if (token) {
  fs.appendFileSync(dir+'/turns',token+'\\n');
  if (token.endsWith('wait')) {
    process.on('SIGINT', () => setTimeout(() => {
      fs.appendFileSync(dir+'/turns','stopped\\n'); process.exit(130);
    },250));
    const publish = (todos, revision) => {
      const tool_call_id = 'plan'+revision;
      emit({type:'tool_use',name:'todo_list',tool_call_id,input:{todos,merge:false}});
      emit({type:'tool_result',name:'todo_list',tool_call_id,output:JSON.stringify({todos,revision})});
    };
    const steps = [
      {id:'a',status:'completed',content:'Trace form submission'},
      {id:'b',status:'in_progress',content:'Update input validation'},
      {id:'c',status:'pending',content:'Run regression tests'},
    ];
    if (prompt.includes('todo_list') && prompt.includes('merge:false')) fs.writeFileSync(dir+'/has-guidance','ok');
    publish(steps,1);
    const advance = setInterval(() => {
      if (!fs.existsSync(dir+'/advance')) return;
      clearInterval(advance);
      fs.unlinkSync(dir+'/advance');
      publish([steps[0],{...steps[1],status:'completed'},{...steps[2],status:'in_progress'}],2);
    }, 50);
    emit({type:'tool_use',name:'read_file',tool_call_id:'queue',input:{path:'src/Form.jsx'}});
    setTimeout(()=>process.exit(1),20000);
  } else {
    emit({type:'result',exit_code:0,text:'Finished '+token});
  }
  return;
}
fs.writeFileSync(dir+'/worker.pid',String(process.ppid));
fs.writeFileSync(dir+'/started','123');
fs.writeFileSync(dir+'/state','running');
emit({type:'text',text:'I’ll update the theme.'});
emit({type:'tool_use',name:'patch',tool_call_id:'color',input:{path:'color.js'}});
fs.writeFileSync('color.js','blueFixtureLine\\n');
emit({type:'tool_result',name:'patch',tool_call_id:'color',output:'{"success":true}'});
emit({type:'tool_use',name:'terminal',tool_call_id:'call',input:{command:'dispatch-fix.sh QA-JOB . private.md'}});
emit({type:'tool_result',name:'terminal',tool_call_id:'call',output:JSON.stringify({exit_code:0,output:'DISPATCHED QA-JOB pid='+process.ppid+' state='+dir})});
console.error('private diagnostic');
emit({type:'text', text:'private delta'});
const timer = setInterval(() => {
  if (!fs.existsSync(dir+'/finish')) return;
  clearInterval(timer);
  const text = 'Ready – café [Details](https://example.org/fixture) <img src=x onerror=alert(1)> [bad](javascript:alert(1))';
  const data=Buffer.from(JSON.stringify({type:'result',exit_code:0,text})+'\\n');
  const split=data.indexOf(Buffer.from('é'))+1;
  process.stdout.write(data.subarray(0,split));
  setTimeout(()=>process.stdout.write(data.subarray(split)),50);
  setTimeout(()=>process.exit(0),15000);
},50);
setTimeout(()=>process.exit(1),30000).unref();
`,{mode:0o700});
  const srv=await bootServer(home,{DEVTONIC_HERMES:cli});
  t.after(() => {srv.kill();fs.rmSync(home,{recursive:true,force:true});});
  const browser=await launchChrome(chrome,{width:1440,height:900});
  t.after(browser.close);
  const { send, on, evaluate:js }=browser;
  const errors=[];
  on('Runtime.exceptionThrown',p => errors.push(p.exceptionDetails.exception?.description ?? p.exceptionDetails.text));
  on('Runtime.consoleAPICalled',p => {if (p.type==='error') errors.push(p.args.map(a=>a.value ?? a.description).join(' '));});
  await send('Runtime.enable'); await send('Page.enable');
  const wait = ms => new Promise(resolve=>setTimeout(resolve,ms));
  const until = (expr,label,timeout=6000)=>waitFor(()=>js(expr),{label,timeout,interval:80});
  const select = selector => `document.querySelector(${JSON.stringify(selector)})`;
  const click = async selector => { await js(`${select(selector)}.click()`); await wait(100); };
  const shot = async name => {
    if (!process.env.DEVTONIC_TEST_IMAGES) return;
    const { data } = await send('Page.captureScreenshot', { format:'png' });
    fs.writeFileSync(path.join(process.env.DEVTONIC_TEST_IMAGES, `${name}.png`), Buffer.from(data, 'base64'));
  };
  const find = async (name, project=false) => {
    if (project) await click('.project-switch');
    else await send('Input.dispatchKeyEvent',{type:'keyDown',key:'k',code:'KeyK',modifiers:2});
    await until(`document.activeElement.matches('.finder input')`,'finder autofocus');
    await send('Input.insertText',{text:name}); await wait(60);
    await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
    await wait(250);
  };
  const choose = async value => {
    await js(`(() => { const s=document.querySelector('.session-select');s.value=${JSON.stringify(value)};s.dispatchEvent(new Event('change',{bubbles:true})); })()`);
    await wait(120);
  };
  const point = (selector,x=.5,y=.5)=>js(`(() => {const r=${select(selector)}.getBoundingClientRect();return {x:r.x+r.width*${x},y:r.y+r.height*${y}}})()`);
  const tab = name => `.workbench .dock-tab:has([aria-controls$="-panel-${name}"])`;
  const pane = name => `.dock-panel:has(#${name})`;
  const drag = async (from,to,x,y,cancel=false) => {
    const a=await point(from),b=await point(to,x,y);
    const mouse = (type,pt,buttons)=>send('Input.dispatchMouseEvent',{type,...pt,buttons,button:'left',clickCount:1});
    await mouse('mousePressed',a,1);
    for (let i=1;i<=18;i++) {
      await mouse('mouseMoved',{x:a.x+(b.x-a.x)*i/18,y:a.y+(b.y-a.y)*i/18},1);
      await wait(20);
    }
    await until(`document.querySelector('.dock-drop-indicator')?.getBoundingClientRect().width>0`,'visible drop preview');
    if (cancel) await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
    await mouse('mouseReleased',b,0);
    await wait(250);
  };
  const groups = ()=>js(`Array.from(document.querySelectorAll('.workbench .dock-panel:not(.dock-mbox-hide .dock-panel)'),p=>Array.from(p.querySelectorAll('.dock-tab .panel-label'),e=>e.textContent).join(','))`);
  const chat = `document.querySelector('.chat-scroll').innerText`;
  const draft = ()=>js(`document.querySelector('.chat-input').value`);
  const type = async text=>{await js(`document.querySelector('.chat-input').focus()`);await send('Input.insertText',{text});};
  const load = async first => {
    if (first) await send('Page.navigate',{url:`http://127.0.0.1:${PORT}/?token=${TOKEN}`});
    else await send('Page.reload');
    await wait(350);
    await until(`!!document.querySelector('.composer textarea') && !document.querySelector('#devtonic-splash')`,'workspace loaded');
    assert.equal(await js(`location.search`),'');
  };
  await load(true);
  const split=['Hermes','Code,Terminal,Git'];
  assert.deepEqual(await groups(),split);
  const sidebar = () => js(`Array.from(document.querySelectorAll('.rail nav [aria-expanded]'), b =>
    [b.getAttribute('aria-label'), b.getAttribute('aria-expanded'), document.getElementById(b.getAttribute('aria-controls')).hidden])`);
  assert.deepEqual(await sidebar(), [['Workspace','true',false], ['Project','false',true]], 'fresh sidebar groups');
  await shot('sidebar');
  assert.ok(await js(`!!document.querySelector('#sidebar-Workspace .module-drag:has([data-panel=tasks]) + .module-drag [data-panel=workers]')`));
  await click('.identity button');
  await click('[aria-controls=sidebar-Workspace]');
  assert.deepEqual(await js(`['.rail.compact [aria-controls=sidebar-Workspace]', '[data-panel=chat]', '.chat-input']
    .map(s => !!document.querySelector(s).offsetWidth)`), [true, false, true], 'compact toggle hides links, not chat');
  await click('[aria-controls=sidebar-Project]');
  assert.deepEqual(await sidebar(), [['Workspace','false',true], ['Project','true',false]]);
  await click('[aria-controls=sidebar-Workspace]');
  await click('.identity button');
  assert.equal(await js(`!!document.querySelector('.term-input')`),false);
  await click('.editor-start button');
  assert.ok(await js(`document.activeElement.matches('.tree-search input')`));
  await type('Start the test worker'); await click('.composer .send-btn');
  await until(`${chat}.includes('QA-JOB')`,'confirmed dispatch before final result');
  await until(`document.querySelector('.activity-body')?.textContent.includes('update the theme')`, 'live commentary');
  await until(`document.querySelector('.live-patch')?.textContent.includes('blueFixtureLine')`, 'live edit preview');
  await click('[data-panel=tasks]');
  await until(`!!document.querySelector('.agent-worker') && !!document.querySelector('.agent-turn .scanning')`, 'turn and worker without a plan');
  assert.equal(await js(`!!document.querySelector('.agents-panel [role=progressbar]')`), false);
  assert.doesNotMatch(await js(`document.querySelector('.agents-panel').innerText`), /blueFixtureLine|dispatch-fix|private.md/);
  await click(`${tab('tasks')} .dock-tab-close-btn`);
  assert.equal(await js(`getComputedStyle(document.querySelector('.worker-link')).opacity`), '1');
  assert.ok(await js(`document.querySelector('.project-switch').disabled && document.querySelector('.session-select').disabled`));
  await type('Keep this draft');
  await drag(tab('chat'),pane('code'),.52,.52);
  assert.deepEqual(await groups(),['Code,Terminal,Git,Hermes']);
  assert.equal(await draft(),'Keep this draft');
  assert.ok(await js(`!!document.querySelector('.stop-turn')`));
  await click('[data-panel=code]');
  fs.writeFileSync(path.join(worker,'finish'),'');
  await until(`!document.querySelector('.stop-turn')`,'reply before process closes');
  await click('[data-panel=chat]');
  assert.match(await js(chat),/Ready – café/);
  assert.doesNotMatch(await js(chat),/private|DISPATCHED|tool_result/);
  assert.equal(await js(`document.querySelectorAll('.msg img, .msg [onerror], .msg a[href^="javascript:"]').length`),0);
  assert.deepEqual(await js(`(() => {const a=document.querySelector('.msg.hermes a');return [a.href,a.target,a.rel]})()`),['https://example.org/fixture','_blank','noopener noreferrer']);
  await click('[title="Undo layout change"]'); assert.deepEqual(await groups(),split);
  await drag(tab('terminal'),tab('code'),.25,.5);
  assert.deepEqual(await groups(),['Hermes','Terminal,Code,Git']);
  await drag('[data-panel=notes]',pane('code'),.5,.93);
  assert.deepEqual(await groups(),['Hermes','Terminal,Code,Git','Notes']);
  await drag('[data-panel=notes]',pane('chat'),.5,.5,true);
  assert.deepEqual(await groups(),['Hermes','Terminal,Code,Git','Notes']);
  await drag('[data-panel=notes]',pane('chat'),.5,.5);
  const moved=['Hermes,Notes','Terminal,Code,Git'];
  assert.deepEqual(await groups(),moved);
  await click('[data-panel=chat]'); await click('[title="New chat"]');
  assert.equal(await draft(),''); await choose('Original'); assert.equal(await draft(),'Keep this draft');
  await find('another-project',true);
  assert.equal(await draft(),'');await type('different draft');
  assert.equal(await js(`!!document.querySelector('[data-panel=tasks] .agent-indicator')`),false);
  await find('demo-project',true);assert.equal(await draft(),'Keep this draft');
  await choose('Other'); await load(false);
  assert.deepEqual(await groups(),moved);
  assert.deepEqual(await sidebar(), [['Workspace','true',false], ['Project','true',false]], 'saved group choices survive reload');
  assert.doesNotMatch(await js(chat),/QA-JOB/);
  const identity = {fix_id:'QA-JOB',started_at:123,workdir:root};
  fs.writeFileSync(path.join(worker,'tasks.json'),JSON.stringify({...identity,
    todos:[{id:'layout',content:'Check panel layout',status:'in_progress'}]}));
  fs.writeFileSync(path.join(root,'job.js'),'workerFixtureLine\n');
  fs.writeFileSync(path.join(root,'job2.js'),'secondWorkerFile\n' + 'line\n'.repeat(350));

  await click('[data-panel=tasks]');
  await until(`document.querySelector('.agent-worker')?.textContent.includes('QA-JOB')`, 'project worker in Agents');
  await click('.agent-worker');
  await click(`${tab('tasks')} .dock-tab-close-btn`);
  await until(`document.querySelector('.worker-detail .live-patch')?.textContent.includes('secondWorkerFile')`, 'live worker changes');
  await until(`document.querySelector('.worker-detail [data-worker-checklist]')?.textContent.includes('Check panel layout')`, 'live worker checklist');
  await click('[data-panel=plan]');
  await until(`document.querySelector('#plan [data-worker-checklist]')?.innerText.includes('Check panel layout')`, 'project worker checklist in Tasks');
  assert.doesNotMatch(await js(`document.querySelector('.prompt-tasks').textContent`), /Check panel layout/);
  await click(`${tab('plan')} .dock-tab-close-btn`);
  await click(`${tab('workers')} .dock-tab-close-btn`);
  git('add','job.js','job2.js'); git('commit','-qm','worker');
  fs.writeFileSync(path.join(worker,'state'),'done rc=0');
  // Only the new renderer should consume the report: checklists stay in memory.
  await load(false);
  fs.writeFileSync(path.join(worker,'report.json'),JSON.stringify({...identity,rc:0,ok:true,summary:'Worker checks passed.',duration_s:9,
    todos:[{id:'layout',content:'Verified panel layout',status:'completed'}]}));
  await waitFor(()=>fs.readFileSync(settings,'utf8').includes('Worker checks passed.'),{label:'background delivery'});
  assert.doesNotMatch(await js(chat),/Worker checks passed/);
  await choose('Original');
  assert.equal((await js(chat)).match(/Worker checks passed/g)?.length,1);
  // Simulate delayed layout inside an existing message, without a new React render.
  const bubble = `document.querySelector('.worker-message.finished .bubble')`;
  const atEnd = `((el) => el.scrollHeight > el.clientHeight && el.scrollHeight - el.clientHeight - el.scrollTop < 2)(document.querySelector('.chat-scroll'))`;
  await js(`${bubble}.style.minHeight = '1600px'`);
  await until(atEnd, 'follow a growing worker message');
  await js(`document.querySelector('.chat-scroll').scrollTop = 0`);
  await until(`!!document.querySelector('[data-action=chat-latest]')?.offsetWidth`, 'pause on scrollback');
  await js(`${bubble}.style.minHeight = '2100px'; new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))`);
  assert.equal(await js(`document.querySelector('.chat-scroll').scrollTop`), 0, 'preserve scrollback');
  // Reading the worker result must survive a late diff above the viewport.
  const earlier = `document.querySelector('.worker-message.started .bubble')`;
  const relativeTop = `${bubble}.querySelector('p').getBoundingClientRect().top - document.querySelector('.chat-scroll').getBoundingClientRect().top`;
  const painted = `new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))`;
  await js(`document.querySelector('.chat-scroll').scrollTop += (${relativeTop}) - 12; ${painted}`);
  const beforeTop = await js(relativeTop);
  assert.ok(Math.abs(beforeTop - 12) < 2, 'the result is at the top of the viewport');
  await js(`${earlier}.style.minHeight = '650px'; ${painted}`);
  assert.ok(Math.abs(await js(relativeTop) - beforeTop) < 2, 'keep the visible paragraph in place after earlier content grows');
  await js(`${earlier}.style.removeProperty('min-height'); ${painted}`);
  await click('[data-action=chat-latest]');
  await until(atEnd, 'return to latest');
  await js(`${bubble}.style.removeProperty('min-height')`);
  await drag(`${pane('chat')} .pane-grip`,pane('code'),.93,.5);
  assert.deepEqual(await groups(),[...moved].reverse());
  await click('[title="Undo layout change"]');
  await click(`${pane('chat')} [title="Maximize pane"]`);
  await until(`!!document.querySelector('.dock-mbox-show [title="Restore pane"]')`,'chat maximized');
  await find('Code');
  await until(`!document.querySelector('.dock-mbox-show')`,'navigation restores pane');
  assert.ok(await js(`(() => { const r=document.querySelector('#code.dock-tabpane-active').getBoundingClientRect(); return r.width>0 && r.left>=0 && r.right<=innerWidth; })()`));
  await find('Reset workspace'); assert.deepEqual(await groups(),['Hermes','Code,Terminal,Git,Notes']);
  await click('[title="Undo layout change"]'); assert.deepEqual(await groups(),moved);
  await click('.worker-link');
  await until(`document.querySelector('.worker-detail-head b')?.innerText==='QA-JOB'`,'worker details');
  await until(`!!document.querySelector('.worker-detail-head .worker-badge.ok')`, 'finished worker status');
  await until(`document.querySelector('.worker-detail [data-worker-checklist]')?.innerText.includes('Verified panel layout')`, 'final worker checklist');
  await click('[title="Switch to light theme"]'); await click('[title="Collapse sidebar"]');
  await load(false);
  assert.ok(await js(`document.documentElement.dataset.theme==='light' && !!document.querySelector('.rail.compact')`));
  await drag(tab('notes'),pane('code'),.5,.16,true);
  assert.deepEqual(await groups(), ['Hermes,Notes','Terminal,Code,Git,Workers']);
  assert.equal(await js(`document.querySelectorAll('.dock-fbox .dock-panel').length`),0);
  await until(`!!document.querySelector('.worker-message.finished .open-review')`, 'worker diff in chat');
  assert.equal(await js(`document.querySelector('.msg.hermes .activity-head').getAttribute('aria-expanded')`),'false');
  await click('.msg.hermes .activity-head');
  assert.ok(await js(`document.querySelector('.msg.hermes .activity-body').innerText.includes('update the theme')`));
  await click('.msg.hermes .activity-head');
  assert.equal(await js(`document.querySelector('.msg.hermes .diff-toggle').getAttribute('aria-expanded')`),'false');
  await click('.msg.hermes .diff-toggle');
  await until(`document.querySelector('.msg.hermes .diff-list')?.innerText.includes('color.js')`, 'expand file summary');
  await click('.msg.hermes .open-review');
  await until(`document.querySelector('#review.dock-tabpane-active')?.innerText.includes('blueFixtureLine')`, 'restore exact foreground hunks');
  assert.doesNotMatch(await js(`document.querySelector('#review').innerText`), /workerFixtureLine/);
  await click('.worker-message.finished .open-review');
  await until(`document.querySelector('#review')?.innerText.includes('workerFixtureLine')`, 'review the worker commit');
  assert.equal(await js(`document.querySelectorAll('#review .review-file').length`),2);
  await click('#review .review-file:last-child');
  await until(`document.querySelector('#review .review-patch')?.textContent.includes('secondWorkerFile')`,'select second file');
  await click('#review .review-patch .patch-more');
  assert.ok(await js(`document.querySelectorAll('#review .review-patch .added').length === 351`));
  assert.equal(await js(`document.querySelectorAll('#review').length`),1);
  assert.doesNotMatch(fs.readFileSync(settings,'utf8'),/blueFixtureLine|secondWorkerFile/);
  await click('.worker-message.finished .worker-link');
  await until(`!!document.querySelector('.worker-report .open-review')`, 'reselect the finished worker after reload');
  await click('.worker-report .open-review');
  await until(`document.querySelector('#review.dock-tabpane-active')?.innerText.includes('workerFixtureLine')`, 'open from Workers detail');

  await click('[data-panel=chat]');
  await click('[title="New chat"]');
  const turns = () => fs.readFileSync(path.join(worker,'turns'),'utf8').trim().split('\n');
  const queueType = async text => {
    await js(`document.querySelector('.chat-input').focus()`);
    await send('Input.insertText',{text});
    await until(`document.querySelector('.chat-input').value === ${JSON.stringify(text)}`, 'new draft');
  };
  const holdTurn = async () => {
    await queueType('Add inline validation to the signup form'); await click('.composer .send-btn');
    await until(`document.querySelector('.activity-body')?.textContent.includes('Read')`, 'waiting turn');
  };
  await holdTurn();
  await queueType('Check the form on mobile');
  await js(`document.querySelector('.chat-input').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))`);
  await until(`document.querySelector('.queue-row')?.textContent.includes('Check the form on mobile')`, 'queued via Enter');
  await queueType('queue-test-drop'); await click('.queue-add');
  await click('.queue-row:last-child button');
  assert.deepEqual(turns(), ['queue-test-wait']);
  await queueType('Check keyboard navigation first');
  await click('[data-panel=tasks]');
  await until(`document.querySelector('.agent-turn')?.innerText.includes('Update input validation')`, 'open live plan mid-run');
  const agents = () => js(`document.querySelector('.agents-panel').innerText`);
  assert.match(await agents(), /Add inline validation to the signup form/);
  assert.match(await agents(), /1 of 3/);
  assert.match(await agents(), /Check the form on mobile/);
  assert.doesNotMatch(await agents(), /Check keyboard navigation first|queue-test-drop|QA-JOB/);
  assert.equal(await js(`document.querySelector('.agents-panel [role=progressbar]').getAttribute('aria-valuenow')`),'1');
  assert.ok(await js(`['.agent-steps .in_progress svg','.agent-steps .pending svg','.agent-dots i'].every(selector =>
    document.querySelector('.agents-panel').querySelector(selector).getAnimations().length > 0) || matchMedia('(prefers-reduced-motion: reduce)').matches`));
  await until(`document.querySelector('.agent-turn .agent-elapsed')?.textContent !== '00:00'`, 'live elapsed clock');
  await shot('agents-web');
  assert.equal(await js(`document.querySelector('[data-panel=tasks]').getAttribute('aria-label')`),'Agents');
  assert.equal(await js(`document.querySelector('[data-panel=plan]')?.getAttribute('aria-label')`),'Tasks');
  assert.ok(fs.existsSync(path.join(worker,'has-guidance')), 'request a new plan for this prompt');
  await click('.agent-open-tasks');
  await until(`document.querySelector('.prompt-tasks')?.innerText.includes('Update input validation')`, 'only the current checklist');
  const taskText = () => js(`document.querySelector('.prompt-tasks').innerText`);
  assert.doesNotMatch(await taskText(), /Check the form on mobile|Check keyboard navigation first|QA-JOB|Read src|ship it/);
  assert.deepEqual(await js(`[...document.querySelectorAll('.prompt-tasks li')].map(el=>el.className)`), ['completed','in_progress','pending']);
  await shot('prompt-tasks');
  fs.writeFileSync(path.join(worker,'advance'),'1');
  await until(`document.querySelector('.prompt-tasks [role=progressbar]')?.getAttribute('aria-valuenow')==='2'`, 'advance live plan');
  assert.equal(await js(`document.querySelectorAll('.prompt-tasks li.completed').length`), 2);
  assert.ok(await js(`getComputedStyle(document.querySelector('.prompt-tasks li:nth-child(2) svg')).animationName.includes('agent-complete') || matchMedia('(prefers-reduced-motion: reduce)').matches`));
  await click(`${tab('plan')} .dock-tab-close-btn`);
  await click('[data-panel=tasks]');
  await click('.agent-chat');
  await click('.queue-interrupt');
  await queueType('unsent draft');
  await until(`document.querySelector('.chat-scroll').innerText.includes('Finished queue-test-later')`, 'interrupt then drain');
  assert.deepEqual(turns(), ['queue-test-wait','stopped','queue-test-first','queue-test-later']);
  assert.equal(await js(`document.querySelector('.chat-input').value`),'unsent draft');
  await click('[title="New chat"]');
  await holdTurn();
  await queueType('queue-test-resumed'); await click('.queue-add'); await click('.stop-turn');
  await until(`!!document.querySelector('.queue-resume:enabled')`, 'manual stop holds remaining queue');
  assert.equal(turns().at(-1),'stopped');
  await click('[data-panel=tasks]');
  assert.match(await agents(), /Paused/);
  assert.equal(await js(`document.querySelector('.agent-queue').getAnimations({subtree:true}).length`),0);
  assert.match(await agents(), /queue-test-resumed/);
  assert.doesNotMatch(await agents(), /Update input validation/);
  await click('.agent-chat');
  await click('.queue-resume');
  await until(`document.querySelector('.chat-scroll').innerText.includes('Finished queue-test-resumed')`, 'resume after manual stop');
  assert.equal(turns().at(-1),'queue-test-resumed');
  await click('[data-panel=tasks]');
  await until(`document.querySelector('.agents-panel')?.innerText.includes('No agents running')`, 'finished runs leave Agents');
  assert.equal(await js(`!!document.querySelector('[data-panel=tasks] .agent-indicator')`),false);
  await click('[data-panel=plan]');
  await until(`document.querySelector('.prompt-tasks')?.innerText.includes('No active tasks')`, 'finished plan cleared');
  assert.doesNotMatch(await taskText(), /Update input validation|Run regression tests|queue-test-resumed/);
  await click(`${tab('plan')} .dock-tab-close-btn`);
  await click('[data-panel=tasks]');
  await click('.agent-schedules');
  await until(`!!document.querySelector(${JSON.stringify(tab('schedules'))})`, 'schedules still available');
  await click(`${tab('schedules')} .dock-tab-close-btn`);
  await click(`${tab('tasks')} .dock-tab-close-btn`);
  await click('[data-panel=chat]');

  await click('[data-panel=code]');
  await js(`[...document.querySelectorAll('#code .ft-item')].find(el => el.textContent.trim() === 'example').click()`);
  await until(`document.querySelector('.code-language')?.textContent.includes('Python') && !!document.querySelector('.cm-lint-marker-error') && !!document.querySelector('.code-problems:enabled')`, 'extensionless Python syntax error');
  await click('.code-problems');
  // A point error can put the selection directly on the line's element.
  await until(`document.activeElement.matches('.cm-content') && document.querySelector('#code .cm-activeLine')?.textContent === 'value = ' && document.querySelector('.cm-tooltip-lint')?.innerText.includes('Line 3')`, 'jump to the broken line');
  await send('Input.insertText',{text:'greet'});
  await until(`document.querySelector('.cm-tooltip-autocomplete [aria-selected=true] .cm-completionLabel')?.textContent === 'greeting_label' && getComputedStyle(document.querySelector('[aria-selected=true] .cm-completion-tab')).visibility === 'visible'`, 'local Tab prediction');
  await shot('local-prediction');
  await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
  await send('Input.dispatchKeyEvent',{type:'keyUp',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
  await until(`document.querySelector('.cm-content')?.textContent.endsWith('value = greeting_label') && !document.querySelector('.cm-lint-marker-error')`, 'Tab completes and the error clears');
  // A dark highlighter on a light canvas makes strings almost invisible.
  const stringColor = () => js(`getComputedStyle([...document.querySelectorAll('#code .cm-line span')].find(el => el.textContent.includes('Hello'))).color`);
  const light = await stringColor();
  await click('[title="Switch to dark theme"]');
  assert.notEqual(await stringColor(), light, 'syntax colors follow the workspace theme');
  await click('[title="Switch to light theme"]');
  assert.equal(await stringColor(), light);
  assert.ok(await js(`!!document.querySelector('#code .dirty-dot')`), 'theme switch preserves unsaved edits');
  await send('Input.dispatchKeyEvent',{type:'keyDown',key:'s',code:'KeyS',modifiers:2,windowsVirtualKeyCode:83});
  await until(`!document.querySelector('#code .dirty-dot')`, 'save editor change');
  assert.equal(fs.readFileSync(path.join(root,'example'),'utf8'),source+'greeting_label');

  await find('another-project',true);
  await until(`!document.querySelector('#review')?.innerText.includes('workerFixtureLine')`, 'clear the previous project review');
  assert.doesNotMatch(await js(`document.querySelector('.chat-scroll').innerText`),/workerFixtureLine|QA-JOB/);
  assert.deepEqual(errors,[]);
});

// Exercise the web-specific path after the desktop workspace port. No live
// gateway, keys or third-party services: the only listener is on loopback.
test('workspace: resume an API session, approve one step, and handle a names-only request', { skip, timeout: 45000 }, async t => {
  const home = fixtureHome();
  const session = { id: 'saved', title: 'Saved conversation', message_count: 1 };
  const key = 'fixture-agent-key';
  const submitted = [], approvals = [];
  let complete, stops = 0;
  const gateway = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const reply = data => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(data)); };
    if (url.pathname === '/health') return reply({ version: 'test' });
    if (req.headers.authorization !== `Bearer ${key}`) { res.writeHead(401); return res.end(); }
    if (url.pathname === '/v1/capabilities') return reply({ features: { session_chat_streaming: true } });
    if (url.pathname === '/api/sessions') return reply({ data: [session] });
    if (url.pathname === '/api/sessions/saved') return reply(session);
    if (url.pathname === '/api/sessions/saved/messages') return reply({ data: [
      { role: 'assistant', content: 'Earlier answer\nAPI_KEY=fake-old-value' },
      { role: 'tool', content: 'private tool input' },
    ] });
    let body = '';
    for await (const chunk of req) body += chunk;
    if (url.pathname === '/api/sessions/saved/chat/stream') {
      submitted.push(JSON.parse(body));
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const emit = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      if (submitted.length > 1) {
        const { message } = submitted.at(-1);
        emit('run.started', { run_id: 'run' + submitted.length });
        if (message === 'Wait here') {
          complete = () => { emit('run.cancelled', {}); emit('done', {}); res.end(); };
          return;
        }
        if (message === 'Disconnect') { res.end(); return; }
        emit('assistant.completed', { content: 'Answer: ' + message });
        emit('run.completed', {}); emit('done', {}); res.end(); return;
      }
      emit('run.started', { run_id: 'run1' });
      emit('assistant.commentary', { text: 'Verifying the local setup.' });
      emit('tool.progress', { tool_name: '_thinking', delta: 'private-hidden-event' });
      emit('assistant.delta', { channel:'analysis', delta:'private-hidden-event' });
      emit('assistant.delta', { delta: 'Checking…' });
      emit('approval.request', { request_id: 'approve1', command: 'echo private-approval-command', choices: ['once', 'deny'] });
      complete = () => {
        emit('approval.responded', {});
        emit('tool.started', { tool_name: 'terminal', preview: 'private tool input' });
        emit('tool.completed', { tool_name: 'terminal', preview: 'private tool output' });
        emit('devtonic_secret_request', { names: ['QA_FIXTURE_KEY', 'HOME'] });
        emit('assistant.completed', { content: 'All done.\nAPI_KEY=fake-new-value' });
        emit('run.completed', {});
        emit('done', {});
        res.end();
      };
      return;
    }
    if (url.pathname === '/v1/runs/run2/stop') { stops++; return reply({ status:'stopping' }); }
    if (url.pathname === '/v1/runs/run1/approval') {
      approvals.push(JSON.parse(body)); reply({ ok: true }); complete(); return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));
  t.after(() => { gateway.closeAllConnections(); gateway.close(); });
  const srv = await bootServer(home, { DEVTONIC_AGENT_API: '1', DEVTONIC_AGENT_KEY: key,
    DEVTONIC_AGENT_URL: `http://127.0.0.1:${gateway.address().port}` });
  t.after(() => { srv.kill(); fs.rmSync(home, { recursive: true, force: true }); });
  const browser = await launchChrome(chrome);
  t.after(browser.close);
  const { send, on, evaluate: js } = browser;
  const errors = [];
  on('Runtime.exceptionThrown', p => errors.push(p.exceptionDetails.exception?.description ?? p.exceptionDetails.text));
  await send('Runtime.enable'); await send('Page.enable');
  await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/?token=${TOKEN}` });
  const until = (expr, label) => waitFor(() => js(expr), { label, timeout: 6500 });
  await until(`!!document.querySelector('.chat-transport.api')`, 'API transport');
  await js(`(() => { const s=document.querySelector('.session-select'); s.value='__resume__'; s.dispatchEvent(new Event('change',{bubbles:true})); })()`);
  await until(`document.querySelector('.as-main')?.innerText.includes('Saved conversation')`, 'remote session');
  await js(`document.querySelector('.as-main').click()`);
  await until(`document.querySelector('.chat-scroll').innerText.includes('Earlier answer')`, 'resumed transcript');
  await js(`document.querySelector('.chat-input').focus()`);
  await send('Input.insertText', { text: 'Run fixture' });
  await until(`!!document.querySelector('.composer .send-btn:enabled')`, 'ready');
  await js(`document.querySelector('.composer .send-btn').click()`);
  await until(`!!document.querySelector('.approval-actions button')`, 'approval');
  assert.match(await js(`document.querySelector('.streaming').innerText`), /Checking/);
  assert.match(await js(`document.querySelector('.approval-cmd').innerText`), /private-approval-command/);
  assert.match(await js(`document.querySelector('.activity-body').textContent`), /Verifying the local setup/);
  assert.doesNotMatch(await js(`document.querySelector('.chat-scroll').textContent`),/private-hidden-event/);
  const submitPrompt = async (text, priority = false) => {
    await js(`document.querySelector('.chat-input').focus()`);
    await send('Input.insertText', {text});
    await send('Input.dispatchKeyEvent', { type:'keyDown', key:'Enter', code:'Enter', windowsVirtualKeyCode:13, modifiers:priority ? 2 : 0 });
    await send('Input.dispatchKeyEvent', { type:'keyUp', key:'Enter', code:'Enter', windowsVirtualKeyCode:13 });
    await until(`!document.querySelector('.chat-input').value`, 'queued draft cleared');
  };
  await submitPrompt('Wait here');
  await until(`!!document.querySelector('.queue-row')`, 'queued during approval');
  await send('Emulation.setEmulatedMedia',{features:[{ name:'prefers-reduced-motion',value:'reduce' }]});
  await js(`document.querySelector('[data-panel=tasks]').click()`);
  await until(`document.querySelector('.agents-panel')?.innerText.includes('Needs approval')`, 'approval in Agents');
  assert.doesNotMatch(await js(`document.querySelector('.agents-panel').innerText`), /private-approval-command|private-hidden-event|%/);
  assert.equal(await js(`document.querySelector('.agents-panel').getAnimations({subtree:true}).length`),0);
  await js(`document.querySelector('.agent-chat').click()`);
  await send('Emulation.setEmulatedMedia',{features:[]});
  await js(`document.querySelector('.approval-actions button').click()`);
  await until(`document.querySelector('.chat-scroll').innerText.includes('All done.')`, 'completed stream');
  await until(`document.querySelector('.env-modal')?.innerText.includes('QA_FIXTURE_KEY')`, 'names-only request');
  assert.doesNotMatch(await js(`document.querySelector('.env-modal').innerText`), /\bHOME\b/);
  assert.deepEqual(approvals, [{ choice: 'once', request_id: 'approve1' }]);
  assert.deepEqual(submitted.map(s => s.message), ['Run fixture']);
  const saved = () => fs.readFileSync(path.join(home, '.hermes-mission-control.json'), 'utf8');
  await waitFor(() => saved().includes('All done.'), { label: 'saved reply' });
  assert.doesNotMatch(saved(), /fake-old-value|fake-new-value|private tool|private-approval-command|fixture-agent-key|smoketoken/);
  assert.doesNotMatch(saved(), /Wait here/);
  await js(`Array.from(document.querySelectorAll('.env-modal button')).find(b => b.innerText === 'Cancel').click()`);
  await until(`!!document.querySelector('.queue-resume:enabled')`, 'secret request pauses follow-ups');
  await js(`document.querySelector('.queue-resume').click()`);
  await waitFor(() => submitted.length === 2, { label:'second SSE request' });
  await submitPrompt('Later'); await submitPrompt('Priority', true);
  await waitFor(() => stops === 1, { label:'stop correct API run' });
  assert.deepEqual(submitted.map(s => s.message), ['Run fixture','Wait here']);
  complete();
  await until(`document.querySelector('.chat-scroll').innerText.includes('Answer: Later')`, 'drain after run.cancelled');
  assert.deepEqual(submitted.map(s => s.message), ['Run fixture','Wait here','Priority','Later']);
  assert.equal(stops, 1);
  assert.deepEqual(errors, []);
});
