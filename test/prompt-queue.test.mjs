import test from 'node:test';
import assert from 'node:assert/strict';
import { createPromptQueue } from '../src/prompt-queue.mjs';

const chat = '/project::main';
function running() {
  const q = createPromptQueue();
  q.add(chat, 'one');
  const first = q.take(chat);
  q.add(chat, 'two');
  return { q, first };
}

test('only one prompt runs, in order; removal never changes the active turn', () => {
  const { q, first } = running();
  assert.equal(q.add(chat, '   '), false);
  q.add(chat, 'drop');
  q.add(chat, ' three ');
  q.remove(chat, q.view(chat).items[1].id);
  assert.equal(q.take(chat), null);
  q.finish(first, 'success');
  const next = q.take(chat);
  assert.equal(next.text, 'two');
  q.finish(first, 'error'); // late close after a reply
  assert.equal(q.take(chat), null);
  q.finish(next, 'success');
  assert.equal(q.take(chat).text, 'three');
});

test('interrupt requests cancellation once and waits before running ahead of earlier follow-ups', () => {
  const { q, first } = running();
  assert.equal(q.add(chat, 'urgent', true), 'interrupt');
  assert.equal(q.add(chat, 'duplicate', true), false);
  assert.equal(q.take(chat), null);
  q.finish(first, 'stopped');
  const urgent = q.take(chat);
  assert.equal(urgent.text, 'urgent');
  q.finish(urgent, 'success');
  assert.equal(q.take(chat).text, 'two');
});

test('manual Stop pauses even if a final answer arrives, and Resume is scoped', () => {
  const { q, first } = running();
  assert.equal(q.stop(), true);
  assert.equal(q.stop(), false);
  q.finish(first, 'success');
  q.resume('other');
  assert.equal(q.view(chat).paused, true);
  assert.equal(q.take(chat), null);
  q.resume(chat);
  assert.equal(q.take(chat).text, 'two');
});

test('errors and unconfirmed cancellations never trigger automatic retry', () => {
  for (const result of ['error', undefined, 'blocked']) {
    const { q, first } = running();
    q.add(chat, 'urgent', true);
    q.finish(first, result);
    assert.equal(q.take(chat), null);
    assert.equal(q.view(chat).paused, true);
    assert.deepEqual(q.view(chat).items.map(m => m.text), ['urgent', 'two']);
  }
});

test('switching project or conversation cannot deliver a previous queue in the new scope', () => {
  const { q, first } = running();
  q.pause(chat);
  q.finish(first, 'success');
  assert.equal(q.take('/other::main'), null);
  q.add('/project::other', 'another');
  const other = q.take('/project::other');
  assert.equal(other.text, 'another');
  q.finish(other, 'success');
  assert.equal(q.take(chat), null);
  q.remove(chat, q.view(chat).items[0].id);
  q.add(chat, 'fresh');
  assert.equal(q.take(chat).text, 'fresh');
});

test('Agents can see only the active prompt and stop state for this chat', () => {
  const { q, first } = running();
  assert.equal(q.view(chat).active, first);
  assert.ok(Number.isFinite(first.startedAt));
  q.stop();
  assert.equal(q.view(chat).stopping, true);
  assert.equal(q.view('/other::main').active, null);
  assert.equal(q.view('/other::main').stopping, false);
  q.finish(first, 'stopped');
  assert.equal(q.view(chat).active, null);
});
