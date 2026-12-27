import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const fake = fs.mkdtempSync(path.join(os.tmpdir(), 'secret-requests-'));
process.on('exit', () => fs.rmSync(fake, { recursive: true, force: true }));
globalThis.window = { require: name => ({ fs, os: { homedir: () => fake }, path })[name] };
const api = await import('../src/env-prompt.js');
const detect = api.detectMissingEnvVars;
const first = 'FIXTURE_TOKEN', second = 'EXAMPLE_API_KEY';
const marker = `[[DEVTONIC_SECRETS: ${first}, ${second}, ${first}]]`;

test('explicit requests validate names, preserve order and ignore paths and values', () => {
  assert.deepEqual(detect(`Need access.\nDEVTONIC_SECRET_REQUEST: ${first}, ${second}`), [first, second]);
  assert.deepEqual(detect(`Need access.\n${marker}`), [first, second]);
  assert.deepEqual(detect(JSON.stringify({type: 'request_secrets', keys:[first, 'HOME', 'NODE_OPTIONS', 'bad=name', second], file:'/invalid'})), [first, second]);
  assert.deepEqual(detect(`[REQUEST_ENV: ${first}]`), [first]);
  assert.deepEqual(detect(`[[DEVTONIC_SECRETS: ${first}=ignore, bad, PATH, ../../other]]`), []);
  assert.deepEqual(detect('[[DEVTONIC_SECRETS: PROJECT_REGION]]'), ['PROJECT_REGION']);
});

test('common terminal errors, direct requests and lists are recognized in first-seen order', () => {
  for (const message of [
    `Missing required environment variable: ${first}`, `please provide your \`${first}\` to proceed`,
    `KeyError: '${first}'`, `Error: process.env.${first} is undefined`,
    `still missing **${first}** — try again`, `Environment variable not found: ${first}.`,
    `${first}: unbound variable`, `Please set the ${first} environment variable.`,
    `No ${first} configured`, `\x1b[31m${first}\x1b[0m is not set`,
    `Error: ${first} must be set`, `I need your ${first} to continue.`,
  ]) assert.deepEqual(detect(message), [first]);
  assert.deepEqual(detect(`Missing env vars: ${first}, ${second}\nMissing ${first}`), [first, second]);
  assert.deepEqual(detect(`Missing environment variables:\n- \`${first}\`\n- ${second}`), [first,second]);
  assert.deepEqual(detect(`Missing environment variable: PROJECT_REGION`), ['PROJECT_REGION']);
});

test('no prompts from examples, assignments, system names, code access, generic or negated prose', () => {
  for (const message of [
    `export ${first}=placeholder`, `os.environ['${first}']`, `process.env.${first}`,
    `401 Unauthorized with ${first}`, `You do not need to set ${first}.`,
    `If ${first} is missing, retry.`, `No missing ${first}`, `Example: Missing ${first}`,
    'Missing DEPENDENCY', 'Missing MODULE_NOT_FOUND', 'Missing NODE_ENV', 'Missing SSH_AUTH_SOCK',
    'Missing environment variable: LD_PRELOAD', 'Missing environment variable: HOME',
    `Missing ${first}=placeholder`, 'Missing environment variable: mixed_key',
    `\`\`\`sh\nMissing ${first}\n\`\`\``, `The syntax is ${marker}`, `KeyError: 'ROW_COUNT'`,
    `I updated ${first}.`, `missing service configuration`, `Missing ${first} has been resolved`,
  ]) assert.deepEqual(detect(message), []);
});

test('assistant-only protocol stays out of history and diagnostic events do not leak data', () => {
  const payload = 'sensitive-fixture';
  const clean = api.redactSecretText(`Ready\n${marker}\n${first}="${payload} value"\nBearer ${payload}`);
  assert.ok(clean.includes('Ready') && !clean.includes(payload) && !clean.includes('DEVTONIC_SECRETS'));
  assert.ok(!api.redactSecretText(JSON.stringify({type:'request_secrets',keys:[first],value:payload})).includes(payload));
  assert.ok(!api.redactSecretText(`[[DEVTONIC_SECRETS: ${first}=${payload}]]`).includes(payload));
  assert.equal(api.redactSecretText(`Done.\nDEVTONIC_SECRET_REQUEST: ${first}`), 'Done.');
});

test('tool errors are read from failure fields only (never successful file reads or tool arguments)', () => {
  const hints = `Missing ${first}`;
  const extract = api.eventSecretNames;
  assert.deepEqual(extract({type:'tool_use',input:{command:hints}}), []);
  assert.deepEqual(extract({type:'tool_result', name:'read_file', output:hints}), []);
  assert.deepEqual(extract({type:'tool_result', name:'terminal', output:{exit_code:0,output:hints}}), []);
  assert.deepEqual(extract({type:'tool_result', output: JSON.stringify({error:{message:hints}})}), [first]);
  assert.deepEqual(extract({type:'tool_result', name:'terminal', output:{exit_code:1,stderr:hints}}), [first]);
  assert.deepEqual(extract({type:'tool_result', is_error:true, output:hints}), [first]);
  assert.deepEqual(extract({type:'result',error:hints,text:`Need access.\n${marker}`}), [first,second]);
  assert.deepEqual(extract({type:'error',message:hints}), [first]);
  assert.deepEqual(extract({type:'missing_env',names:[first]}), [first]);
  assert.deepEqual(extract({event:'tool.failed',data:{preview:hints}}), [first]);
});

test('direct line protocol allows single identifiers; normal prose remains conservative', () => {
  assert.deepEqual(detect('DEVTONIC_SECRET_REQUEST: PASSPHRASE, REGION, PATH, HOME'), ['PASSPHRASE','REGION']);
  assert.deepEqual(detect(`I need you to add ${first} before we continue.`),[first]);
  assert.deepEqual(detect(`Please enter your \`${first}\` in the dialog.`),[first]);
  assert.deepEqual(detect(`Please provide ${first} and ${second}.`),[first,second]);
  assert.deepEqual(detect(`You don't need to provide ${first} anymore.`),[]);
  assert.deepEqual(detect(`No ${first} is needed.`),[]);
  assert.deepEqual(detect(`Example:\nDEVTONIC_SECRET_REQUEST: ${first}`),[]);
  assert.deepEqual(detect(`We fixed the error: ${first} is required.`),[]);
});

test('SSE final and failure fields are recognized without scanning previews from successful reads', () => {
  const text=`DEVTONIC_SECRET_REQUEST: ${first}`;
  assert.deepEqual(api.eventSecretNames({event:'assistant.final',data:{content:text}}),[first]);
  assert.deepEqual(api.eventSecretNames({event:'tool.failed',data:{output:`Missing ${first}`}}),[first]);
  assert.deepEqual(api.eventSecretNames({event:'tool.completed',data:{output:{exit_code:1,stderr:`Missing ${first}`}}}),[first]);
  assert.deepEqual(api.eventSecretNames({type:'tool_result',is_error:true,output:{type:'missing_env',keys:[first]}}),[first]);
  assert.deepEqual(api.eventSecretNames({event:'tool.completed',data:{preview:`Missing ${first}`}}),[]);
});

test('redact common assignment shapes, URL passwords, and multiline credentials even when names were not requested', () => {
  for (const sample of ['FIXTURE_KEY=hidden-fixture','"db_password": "hidden-fixture"',
    'API key: hidden-fixture', 'https://someone:hidden-fixture@example.test',
    'PRIVATE_KEY="first\nhidden-fixture\nlast"','DEVTONIC_SECRET_REQUEST: SOME_VAR=hidden-fixture']) {
    assert.ok(!api.redactSecretText(sample).includes('hidden-fixture'));
  }
  assert.equal(api.redactSecretText('A token:\n\nUseful prose.'),'A token:\n\nUseful prose.');
});

test('bridge SSE request contains names under data, never accepts supplied file or values', () => {
  const data = {names:[first,'HOME','a=b'],file:'/untrusted',values:{[first]:'ignored'}};
  assert.deepEqual(api.eventSecretNames({event:'devtonic_secret_request',data}),[first]);
  assert.deepEqual(api.eventSecretNames({type:'devtonic_secret_request',data}),[first]);
  assert.deepEqual(api.eventSecretNames({event:'assistant.completed',data:{content:`DEVTONIC_SECRET_REQUEST: ${first}`}}),[first]);
  assert.deepEqual(api.eventSecretNames({event:'assistant.delta',data:{delta:`DEVTONIC_SECRET_REQUEST: ${first}`}}),[]);
});
