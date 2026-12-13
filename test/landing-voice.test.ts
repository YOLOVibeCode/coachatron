import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { withServer } from './helpers/server.js';

/** The landing mic runs in the browser. These tests take the script the
 * page actually serves and drive it with a fake recognizer that fires
 * results the way Chrome does: interim results are revised many times
 * before one is final, and the results list grows for the whole session. */

type Listener = () => void;

interface FakeResult {
  isFinal: boolean;
  0: { transcript: string };
}

class FakeElement {
  value = '';
  hidden = false;
  textContent = '';
  attrs: Record<string, string> = {};
  listeners: Record<string, Listener[]> = {};
  addEventListener(type: string, fn: Listener) {
    (this.listeners[type] ??= []).push(fn);
  }
  setAttribute(name: string, value: string) {
    this.attrs[name] = value;
  }
  fire(type: string) {
    for (const fn of this.listeners[type] ?? []) fn();
  }
}

class FakeRecognition {
  static last: FakeRecognition;
  continuous = false;
  interimResults = false;
  results: FakeResult[] = [];
  stops = 0;
  onstart: Listener | null = null;
  onend: Listener | null = null;
  onerror: Listener | null = null;
  onresult: ((ev: { resultIndex: number; results: FakeResult[] }) => void) | null = null;
  constructor() {
    FakeRecognition.last = this;
  }
  start() {
    this.results = [];
    this.onstart?.();
  }
  stop() {
    this.stops += 1;
    this.onend?.();
  }
  /** Revises the last result in place, or adds a new one, then fires. */
  say(transcript: string, isFinal: boolean, revise: boolean) {
    const result: FakeResult = { isFinal, 0: { transcript } };
    const index = revise ? this.results.length - 1 : this.results.length;
    this.results[index] = result;
    this.onresult?.({ resultIndex: index, results: [...this.results] });
  }
}

async function voiceScript(): Promise<string> {
  let script = '';
  await withServer(async (base) => {
    const page = await (await fetch(`${base}/`)).text();
    const found = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].find((m) => m[1].includes('week-voice'));
    assert.ok(found, 'the landing page serves the mic script');
    script = found[1];
  });
  return script;
}

function mount(script: string, typed = '') {
  const els = { 'week-voice': new FakeElement(), week: new FakeElement(), 'week-voice-status': new FakeElement() };
  els.week.value = typed;
  const window = { SpeechRecognition: FakeRecognition };
  runInNewContext(script, { window, document: { getElementById: (id: keyof typeof els) => els[id] ?? null } });
  return { mic: els['week-voice'], box: els.week, rec: () => FakeRecognition.last };
}

test('a dictated phrase lands once, however many times Chrome revises it', async () => {
  const { mic, box, rec } = mount(await voiceScript());
  mic.fire('click');
  rec().say('Mondays', false, false);
  rec().say('Mondays and Wednesdays', false, true);
  rec().say('Mondays and Wednesdays at 4 pm', false, true);
  rec().say('Mondays and Wednesdays at 4 pm', true, true);
  rec().say('45 minutes', false, false);
  rec().say('45 minutes $15 per student', true, true);
  assert.equal(box.value, 'Mondays and Wednesdays at 4 pm 45 minutes $15 per student');
});

test('a final result that repeats the ones before it is not added again', async () => {
  const { mic, box, rec } = mount(await voiceScript());
  mic.fire('click');
  rec().say('Private math lessons', true, false);
  rec().say('Private math lessons on Saturdays at 10am', true, false);
  rec().say('on Saturdays at 10am', true, false);
  assert.equal(box.value, 'Private math lessons on Saturdays at 10am');
});

test('dictation adds to what is already in the box, and typing stops the mic so an edit is never overwritten', async () => {
  const { mic, box, rec } = mount(await voiceScript(), 'Math tutor.');
  mic.fire('click');
  rec().say('Saturdays at 10am', true, false);
  assert.equal(box.value, 'Math tutor. Saturdays at 10am');

  box.value = 'Math tutor. Saturdays at 11am';
  box.fire('input');
  assert.equal(rec().stops, 1, 'typing ends the listening session');
  rec().say('Saturdays at 10am', true, true);
  assert.equal(box.value, 'Math tutor. Saturdays at 11am', 'a late result after the edit changes nothing');

  mic.fire('click');
  rec().say('45 minutes, $25', true, false);
  assert.equal(box.value, 'Math tutor. Saturdays at 11am 45 minutes, $25', 'a new session builds on the edit');
});
