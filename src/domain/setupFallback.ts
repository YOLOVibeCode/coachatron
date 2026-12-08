/** A plain-text reading of a described week, for when the setup model fails
 * or reads nothing. It fills the same shape as SETUP_JSON_SCHEMA, so
 * validateSetupPlan, the preview, and Publish treat it like the model's
 * output: nothing is guessed (a missing price or headcount stays null and
 * becomes a question) and nothing is written until the coach taps Publish. */

const DAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const DAY_ABBREVIATIONS: Record<string, string> = {
  mon: 'monday',
  tue: 'tuesday',
  tues: 'tuesday',
  wed: 'wednesday',
  weds: 'wednesday',
  thu: 'thursday',
  thur: 'thursday',
  thurs: 'thursday',
  fri: 'friday',
};
const DAY = String.raw`(sunday|monday|tuesday|wednesday|thursday|friday|saturday)s?`;

const NUMBER_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, fifteen: 15, twenty: 20, thirty: 30, forty: 40, 'forty-five': 45, fifty: 50, sixty: 60,
};

const PEOPLE = String.raw`(?:students?|kids?|athletes?|players?|people|swimmers?|learners?|children|clients?|keepers?|campers?|members?)`;
const FILLER = /^(?:(?:and|also|then|so|plus|i|we|my|our|a|an|the|run|runs|do|have|offer|teach|coach|hold|host|got|there(?:'s| is)|it(?:'s| is))\s+)+/i;
const TRAILING = /(?:[\s,:;\-–]+|\b(?:available|from|on|every|at|between|is|are|runs?|held|each|for)\b)+$/i;

export interface RawSetup {
  coach_timezone: null;
  session_types: Array<{
    key: string;
    name: string;
    duration_min: number | null;
    capacity: number | null;
    price_cents: number | null;
    backup_pay_cents: number | null;
  }>;
  weekly: Array<{ type_key: string; weekday: number; time_local: string; location: null }>;
  packages: Array<{ name: string; credits: number; price_cents: number; expires_days: null }>;
  plans: Array<{ name: string; price_cents: number; credits_per_month: number }>;
}

interface Draft {
  name: string | null;
  days: number[];
  times: string[];
  duration: number | null;
  capacity: number | null;
  price: number | null;
  backup: number | null;
}

function normalize(text: string): string {
  return text
    .replace(/\b([ap])\.\s*m\b\.?/gi, '$1m')
    .replace(/\bnoon\b/gi, '12pm')
    .replace(/\b(forty-five|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty|sixty)\b/gi, (w) =>
      String(NUMBER_WORDS[w.toLowerCase()]),
    )
    .replace(/\b(\d{1,2}) (15|30|45)\b(?!\s*(?:min|mins|minutes|students?|kids?))/gi, '$1:$2')
    .replace(/\b(mon|tues?|weds?|thu|thurs?|fri)\b\.?/gi, (w) => DAY_ABBREVIATIONS[w.replace('.', '').toLowerCase()]);
}

function sentences(text: string): string[] {
  return text
    .split(/(?<=[.!?;])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function cents(amount: string): number {
  return Math.round(Number(amount) * 100);
}

function daysIn(s: string): number[] {
  const lower = s.toLowerCase();
  if (/\b(every ?day|daily|7 days a week)\b/.test(lower)) return [0, 1, 2, 3, 4, 5, 6];
  const out = new Set<number>();
  if (/\bweekdays?\b/.test(lower)) [1, 2, 3, 4, 5].forEach((d) => out.add(d));
  if (/\bweekends?\b/.test(lower)) [0, 6].forEach((d) => out.add(d));
  const range = new RegExp(String.raw`\b${DAY}\s*(?:to|through|thru|until|till|-|–)\s*${DAY}`, 'i').exec(lower);
  if (range) {
    const from = DAY_NAMES.indexOf(range[1]);
    const to = DAY_NAMES.indexOf(range[2]);
    for (let d = from; ; d = (d + 1) % 7) {
      out.add(d);
      if (d === to) break;
    }
  }
  for (const m of lower.matchAll(new RegExp(String.raw`\b${DAY}\b`, 'g'))) out.add(DAY_NAMES.indexOf(m[1]));
  return [...out].sort((a, b) => a - b);
}

function clock(hour: number, minute: number, meridiem: string | undefined, morning: boolean): string | null {
  if (hour > 23 || minute > 59) return null;
  let h = hour;
  const m = meridiem?.toLowerCase();
  if (m === 'pm' && h < 12) h += 12;
  else if (m === 'am' && h === 12) h = 0;
  else if (!m && h >= 1 && h <= 11 && !morning) h += 12;
  return `${String(h).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

/** Start times only: "between 5pm and 8pm" or "5pm to 8pm" is a window that
 * starts at 5pm, not two sessions. */
function timesIn(s: string): string[] {
  const morning = /\bmorning\b/i.test(s);
  const out: string[] = [];
  let prev: { start: number; end: number } | null = null;
  for (const m of s.matchAll(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/gi)) {
    const start = m.index ?? 0;
    const gap = prev ? s.slice(prev.end, start) : '';
    const windowEnd =
      prev !== null &&
      (/^\s*(?:to|until|till|-|–)\s*$/i.test(gap) || (/^\s*and\s*$/i.test(gap) && /\bbetween\s*$/i.test(s.slice(0, prev.start))));
    prev = { start, end: start + m[0].length };
    if (windowEnd) continue;
    const t = clock(Number(m[1]), Number(m[2] ?? 0), m[3], morning);
    if (t) out.push(t);
  }
  if (out.length === 0) {
    const one = String.raw`\d{1,2}(?::\d{2})?`;
    const bare = new RegExp(
      String.raw`(?:\bat|\b${DAY})\s+(${one}(?:(?:\s*,\s*|\s+and\s+|\s+)${one})*)(?![\d:]|\s*(?:min|mins|minutes|hours?|%|students?|kids?))`,
      'gi',
    );
    for (const m of s.matchAll(bare)) {
      const list = m[m.length - 1] ?? '';
      for (const part of list.split(/\s*,\s*|\s+and\s+|\s+/)) {
        const [h, mm] = part.split(':');
        const t = clock(Number(h), Number(mm ?? 0), undefined, morning);
        if (t) out.push(t);
      }
    }
  }
  return [...new Set(out)];
}

function durationIn(s: string): number | null {
  const lower = s.toLowerCase();
  if (/\b(?:an?|1)\s+hour\s+and\s+(?:a\s+)?half\b|\b1\.5\s*hours?\b/.test(lower)) return 90;
  if (/\bhalf\s+(?:an\s+)?hour\b/.test(lower)) return 30;
  const minutes = /\b(\d{2,3})[\s-]*(?:min|mins|minutes?)\b/.exec(lower);
  if (minutes) return Number(minutes[1]);
  const hours = /\b(\d(?:\.\d)?)[\s-]*(?:hours?|hrs?)\b/.exec(lower);
  if (hours) return Math.round(Number(hours[1]) * 60);
  if (/\b(?:an?|one)\s+hour\b/.test(lower) && !/\bper\s+hour\b/.test(lower)) return 60;
  return null;
}

function capacityIn(s: string): number | null {
  const lower = s.toLowerCase();
  const upTo = new RegExp(String.raw`\b(?:up to|max(?:imum)?(?: of)?|at most)\s+(\d{1,3})`).exec(lower);
  if (upTo) return Number(upTo[1]);
  const people = new RegExp(String.raw`(?<![$\d.]\s?)\b(\d{1,3})\s+(?:(?!per\b|each\b|an?\b)[a-z-]+\s+)?${PEOPLE}\b`).exec(lower);
  if (people) return Number(people[1]);
  if (/\b(?:1[- ]on[- ]1|private|one[- ]on[- ]one)\b/.test(lower)) return 1;
  return null;
}

function priceIn(s: string): number | null {
  const m = /\$\s*(\d{1,5}(?:\.\d{1,2})?)|\b(\d{1,5}(?:\.\d{1,2})?)\s*(?:dollars|bucks|usd)\b/i.exec(s);
  return m ? cents(m[1] ?? m[2]) : null;
}

/** A pack and the words that said it, so the rest of the sentence can still
 * describe a session ("$10 each, or $85 for a 10-session package"). */
function packageIn(s: string): { credits: number; price_cents: number; said: string } | null {
  const amount = String.raw`(\d{1,5}(?:\.\d{1,2})?)`;
  const pack = String.raw`(?:pack|package|bundle|punch ?card)`;
  const after = new RegExp(String.raw`\b(\d{1,3})[\s-]*(?:[a-z]+[\s-]+)?${pack}\b[^$\d]*\$?\s*${amount}`, 'i').exec(s);
  if (after) return { credits: Number(after[1]), price_cents: cents(after[2]), said: after[0] };
  const of = new RegExp(String.raw`\b${pack}\s+of\s+(\d{1,3})\b[^$\d]*\$?\s*${amount}`, 'i').exec(s);
  if (of) return { credits: Number(of[1]), price_cents: cents(of[2]), said: of[0] };
  const before = new RegExp(String.raw`\$\s*${amount}\s+(?:for|per)\s+(?:an?\s+)?(\d{1,3})[\s-]*(?:[a-z]+[\s-]+)?${pack}\b`, 'i').exec(s);
  if (before) return { credits: Number(before[2]), price_cents: cents(before[1]), said: before[0] };
  return null;
}

function planIn(s: string): { credits: number; price_cents: number } | null {
  if (!/\b(?:monthly|a month|per month|membership)\b/i.test(s)) return null;
  const price = priceIn(s);
  const credits = /\b(\d{1,2})\s+(?:lessons?|sessions?|classes|visits?)\b/i.exec(s);
  return price !== null && credits ? { credits: Number(credits[1]), price_cents: price } : null;
}

function nameIn(s: string): string | null {
  const firstSignal = s.search(new RegExp(String.raw`\b${DAY}\b|\bevery\b|\bweekdays?\b|\bweekends?\b|\bdaily\b|\bat\s+\d|\d|\$`, 'i'));
  let lead = (firstSignal === -1 ? s : s.slice(0, firstSignal)).replace(/[.!?]+$/, '');
  lead = lead.replace(FILLER, '');
  for (let i = 0; i < 3; i += 1) lead = lead.replace(TRAILING, '').replace(FILLER, '');
  lead = lead.trim();
  if (lead.length < 3 || lead.length > 40 || !/[a-z]/i.test(lead) || lead.split(/\s+/).length > 6) return null;
  return lead[0].toUpperCase() + lead.slice(1);
}

function emptyDraft(): Draft {
  return { name: null, days: [], times: [], duration: null, capacity: null, price: null, backup: null };
}

/** Reads days, start times, length, headcount, price, packs, and monthly
 * packs out of natural speech. Sentences with no detail are left out. */
export function parseSetupText(text: string): RawSetup {
  const drafts: Draft[] = [];
  const packages: RawSetup['packages'] = [];
  const plans: RawSetup['plans'] = [];

  for (const sentence of sentences(normalize(text))) {
    let s = sentence;
    const pack = packageIn(s);
    if (pack) {
      packages.push({ name: `${pack.credits}-session pack`, credits: pack.credits, price_cents: pack.price_cents, expires_days: null });
      s = s.replace(pack.said, ' ');
    }
    const plan = planIn(s);
    if (plan) {
      plans.push({ name: 'Monthly plan', credits_per_month: plan.credits, price_cents: plan.price_cents });
      continue;
    }
    const current = drafts.at(-1);
    if (/\bbackup\b/i.test(s)) {
      const pay = priceIn(s);
      if (current && pay !== null) current.backup = pay;
      continue;
    }
    const days = daysIn(s);
    const times = timesIn(s);
    const duration = durationIn(s);
    const capacity = capacityIn(s);
    const price = priceIn(s);
    if (days.length === 0 && times.length === 0 && duration === null && capacity === null && price === null) continue;

    const startsNew = !current || ((days.length > 0 || times.length > 0) && current.days.length > 0 && current.times.length > 0);
    if (startsNew && days.length === 0 && times.length === 0) continue;
    const d = startsNew ? emptyDraft() : current!;
    if (startsNew) {
      d.name = nameIn(s);
      drafts.push(d);
    }
    if (days.length > 0 && d.days.length === 0) d.days = days;
    if (times.length > 0 && d.times.length === 0) d.times = times;
    d.duration ??= duration;
    d.capacity ??= capacity;
    d.price ??= price;
  }

  const used = new Set<string>();
  const out: RawSetup = { coach_timezone: null, session_types: [], weekly: [], packages, plans };
  drafts.forEach((d, i) => {
    let name = d.name ?? (d.capacity === 1 ? 'Private lesson' : 'Group session');
    for (let n = 2; used.has(name.toLowerCase()); n += 1) name = `${d.name ?? (d.capacity === 1 ? 'Private lesson' : 'Group session')} ${n}`;
    used.add(name.toLowerCase());
    const key = `t${i + 1}`;
    out.session_types.push({
      key,
      name,
      duration_min: d.duration,
      capacity: d.capacity,
      price_cents: d.price,
      backup_pay_cents: d.backup,
    });
    for (const weekday of d.days) {
      for (const time of d.times) out.weekly.push({ type_key: key, weekday, time_local: time, location: null });
    }
  });
  return out;
}

/** What a described week leaves out, in the coach's words, so a failed read
 * can say what to add instead of only "try again". */
export function missingSetupDetails(text: string): string[] {
  const all = sentences(normalize(text));
  const missing: string[] = [];
  if (!all.some((s) => daysIn(s).length > 0)) missing.push('which days');
  if (!all.some((s) => timesIn(s).length > 0)) missing.push('a start time with am or pm');
  if (!all.some((s) => durationIn(s) !== null)) missing.push('how long a session runs');
  if (!all.some((s) => priceIn(s) !== null)) missing.push('the price');
  return missing;
}
