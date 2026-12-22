import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { freshDb } from './helpers/db.js';
import { withServer } from './helpers/server.js';
import { withRelay } from './helpers/relay.js';
import { createCoach, createCoachSession } from '../src/domain/auth.js';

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
  say(transcript: string, isFinal: boolean, revise: boolean) {
    const result: FakeResult = { isFinal, 0: { transcript } };
    const index = revise ? this.results.length - 1 : this.results.length;
    this.results[index] = result;
    this.onresult?.({ resultIndex: index, results: [...this.results] });
  }
}

async function voiceScript(): Promise<string> {
  let script = '';
  await withRelay(async () => {
    const db = await freshDb();
    const coach = await createCoach(db, { phone: '+15550007771', name: 'Dana', email: '', tz: 'America/Chicago' });
    const cookie = `cx_session=${await createCoachSession(db, coach.id)}`;
    await withServer(async (base) => {
      const page = await (await fetch(`${base}/app/schedule`, { headers: { cookie } })).text();
      const found = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].find((m) => m[1].includes('setup-voice'));
      assert.ok(found, 'the schedule setup page serves the mic script');
      script = found[1];
    });
  });
  return script;
}

function mount(script: string, typed = '') {
  const els = {
    'setup-voice': new FakeElement(),
    'setup-text': new FakeElement(),
    'setup-voice-status': new FakeElement(),
  };
  els['setup-text'].value = typed;
  const window = { SpeechRecognition: FakeRecognition };
  runInNewContext(script, { window, document: { getElementById: (id: keyof typeof els) => els[id] ?? null } });
  return { mic: els['setup-voice'], box: els['setup-text'], rec: () => FakeRecognition.last };
}

test('schedule setup dictation lands once after Chrome revises interim results', async () => {
  const { mic, box, rec } = mount(await voiceScript());
  mic.fire('click');
  rec().say('Mondays', false, false);
  rec().say('Mondays and Wednesdays', false, true);
  rec().say('Mondays and Wednesdays at 4 pm', true, true);
  assert.equal(box.value, 'Mondays and Wednesdays at 4 pm');
});

test('schedule setup typing stops the mic so a late result does not overwrite an edit', async () => {
  const { mic, box, rec } = mount(await voiceScript(), 'Math tutor.');
  mic.fire('click');
  rec().say('Saturdays at 10am', true, false);
  assert.equal(box.value, 'Math tutor. Saturdays at 10am');

  box.value = 'Math tutor. Saturdays at 11am';
  box.fire('input');
  assert.equal(rec().stops, 1);
  rec().say('Saturdays at 10am', true, true);
  assert.equal(box.value, 'Math tutor. Saturdays at 11am');
});