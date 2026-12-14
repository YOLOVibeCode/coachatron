import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './helpers/db.js';
import { withServer } from './helpers/server.js';
import { withRelay } from './helpers/relay.js';
import { seedCoachWithSession } from './helpers/fixtures.js';
import { createCoachSession } from '../src/domain/auth.js';
import { createPackage, createPlan } from '../src/domain/pricing.js';
import { POSTCARD_TOKENS_CSS } from '../src/lib/html.js';

function form(body: Record<string, string>, cookie: string) {
  return {
    method: 'POST' as const,
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
    body: new URLSearchParams(body),
    redirect: 'manual' as const,
  };
}

test('manual pack create rejects a duplicate with the same sessions and price but different name', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const seed = await seedCoachWithSession(db);
    await createPackage(db, seed.coach.id, '10-session pack', 10, 15000, null);
    const cookie = `cx_session=${await createCoachSession(db, seed.coach.id)}`;
    await withServer(async (base) => {
      const dup = await fetch(
        `${base}/app/pricing/pack`,
        form({ name: 'Another name', credits: '10', price_dollars: '150', expires_days: '' }, cookie),
      );
      assert.equal(dup.status, 422);
      assert.match(await dup.text(), /same number of sessions and price/);
      const n = await db.query<{ c: string }>(
        'select count(*)::text as c from package where coach_id = $1 and active',
        [seed.coach.id],
      );
      assert.equal(n.rows[0].c, '1');
    });
  });
});

test('exact duplicate pack prompts to add again, then allows a second row', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const seed = await seedCoachWithSession(db);
    await createPackage(db, seed.coach.id, '10-session pack', 10, 15000, null);
    const cookie = `cx_session=${await createCoachSession(db, seed.coach.id)}`;
    await withServer(async (base) => {
      const first = await fetch(
        `${base}/app/pricing/pack`,
        form({ name: '10-session pack', credits: '10', price_dollars: '150', expires_days: '' }, cookie),
      );
      assert.equal(first.status, 422);
      const body = await first.text();
      assert.match(body, /You already have a 10-session pack at \$150\. Add it again\?/);
      assert.match(body, /Add it again/);

      const second = await fetch(
        `${base}/app/pricing/pack`,
        form(
          {
            name: '10-session pack',
            credits: '10',
            price_dollars: '150',
            expires_days: '',
            confirm_duplicate: '1',
          },
          cookie,
        ),
      );
      assert.equal(second.status, 303);
      const plans = await db.query<{ c: string }>('select count(*)::text as c from plan where coach_id = $1 and active', [
        seed.coach.id,
      ]);
      assert.equal(plans.rows[0].c, '1', 'second identical never-expire pack is stored as a plan row');
    });
  });
});

test('the pricing page lists session packs with edit and delete chrome', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const seed = await seedCoachWithSession(db);
    await createPackage(db, seed.coach.id, '10-session pack', 10, 15000, 60);
    const cookie = `cx_session=${await createCoachSession(db, seed.coach.id)}`;
    await withServer(async (base) => {
      const html = await (await fetch(`${base}/app/pricing`, { headers: { cookie } })).text();
      assert.match(html, /<h1>Pricing<\/h1>/);
      assert.match(html, /<h2>Session packs<\/h2>/);
      assert.match(html, /Pay once, book them one at a time/);
      assert.doesNotMatch(html, /Pricing & credits/);
      assert.doesNotMatch(html, /Session packages/);
      assert.doesNotMatch(html, /One-time packs/);
      assert.doesNotMatch(html, /<h1>Pricing<\/h1>\s*<p class="muted">Session credits are sessions/);
      assert.match(html, /10 sessions/);
      assert.match(html, /\$150/);
      assert.match(html, /\$15 per session/);
      assert.doesNotMatch(html, /\$15\.00 per session/);
      assert.match(html, /Credits expire after 60 days/);
      assert.match(html, /coach-pack-pill/);
      assert.match(html, /summary class="action ghost">Edit</);
      assert.match(html, /summary class="action ghost pack-delete-trigger">Delete</);
      assert.match(html, /Delete 10-session pack\? Clients who already bought it keep their remaining credits\./);
      assert.match(html, /type-delete-confirm/);
      assert.match(html, /class="danger">Delete</);
      assert.match(html, />Keep it</);
      assert.doesNotMatch(html, /\+ New one-time pack/);
      assert.doesNotMatch(html, /pricing-create/);
      assert.match(html, /<details class="type-create">/);
      assert.match(html, /\+ New session pack/);
      assert.doesNotMatch(html, /<details class="type-create" open/);
      assert.match(html, />Pack name</);
      assert.match(html, />Price</);
      assert.doesNotMatch(html, /Price \(in dollars, charged once\)/);
      assert.match(html, /pricing-price-field/);
      assert.match(html, /data-drop-in-cents/);
      assert.match(html, /pricing-pack-save/);
      assert.match(html, />Never</);
      assert.match(html, />30 days</);
      assert.match(html, /inputmode="numeric"/);
      assert.match(html, /inputmode="decimal"/);
      assert.match(html, /pricing-per-session/);
      assert.match(html, /compared with booking one at a time/);
      assert.match(html, /action ghost" href="\/app\/pricing">Cancel/);
    });
  });
});

test('pack card: summary block, then Edit and Delete as one pair of actions', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const seed = await seedCoachWithSession(db);
    await createPackage(db, seed.coach.id, '10-session pack', 10, 15000, 60);
    await createPlan(db, seed.coach.id, 'Four pack', 12000, 4);
    const cookie = `cx_session=${await createCoachSession(db, seed.coach.id)}`;
    await withServer(async (base) => {
      const html = await (await fetch(`${base}/app/pricing`, { headers: { cookie } })).text();
      const body = html.replace(/<style>[\s\S]*?<\/style>/, '');
      const cards = body.split('<div class="card pack-card">').slice(1);
      assert.equal(cards.length, 2, 'both packs render as pack cards');
      for (const card of cards) {
        assert.match(card, /^\s*<div class="pack-summary">\s*<strong>/, 'name and details sit in the summary block');
        assert.match(
          card,
          /<div class="btn-row pack-card-actions">\s*<details class="type-edit pack-edit">[\s\S]*?<\/details>\s*<details class="pack-delete">\s*<summary class="action ghost pack-delete-trigger">Delete<\/summary>\s*<div class="type-delete-confirm">/,
          'Edit and Delete are siblings in one actions row, the confirm inside Delete',
        );
        assert.doesNotMatch(card, /type-card-footer|type-card-actions/);
      }
      const planEdit = cards.find((c) => c.includes('/app/pricing/plan/'))!;
      assert.match(planEdit, /<span class="pricing-price-field">/, 'never-expire pack edit uses the New pack price field');
      assert.match(planEdit, /<div class="btn-row pricing-form-actions">/);
      assert.doesNotMatch(planEdit, /in dollars, charged once/);
    });
  });
});

test('pack card styles: aligned delete confirm, full-width edit, summary hidden while editing, even policy values', async () => {
  const css = POSTCARD_TOKENS_CSS;
  assert.match(css, /\.pack-card-actions > details \{ flex: 1 1 calc\(50% - 4px\); min-width: 0; \}/, 'Edit and Delete share the row evenly');
  assert.match(css, /\.pack-card-actions > details\[open\] \{ flex-basis: 100%; \}/, 'an open Edit or Delete spans the card');
  assert.match(
    css,
    /\.pack-card-actions > details\[open\] > summary,\s*\.pack-card-actions:has\(> details\[open\]\) > details:not\(\[open\]\) \{ display: none; \}/,
    'only the open form or confirm shows',
  );
  assert.match(css, /\.pack-card:has\(details\.pack-edit\[open\]\) > \.pack-summary \{ display: none; \}/);
  assert.match(css, /summary\.pack-delete-trigger \{ color: var\(--alert\); border-color: var\(--alert\); \}/);
  assert.match(css, /details\.type-create\[open\] \+ \.pack-card,\s*details\.type-create\[open\] \+ p\.muted \{ margin-top: 20px; \}/);
  assert.match(css, /\.card\.policy \.row > span:last-child \{ text-align: right; \}/);
});

test('a pack edit that comes back with errors shows only the form', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const seed = await seedCoachWithSession(db);
    const pkgId = await createPackage(db, seed.coach.id, 'Old pack', 5, 10000, 60);
    const cookie = `cx_session=${await createCoachSession(db, seed.coach.id)}`;
    await withServer(async (base) => {
      const bad = await fetch(
        `${base}/app/pricing/package/${pkgId}/edit`,
        form({ name: 'Old pack', credits: '0', price_dollars: '100', expires_days: '60' }, cookie),
      );
      assert.equal(bad.status, 422);
      const body = (await bad.text()).replace(/<style>[\s\S]*?<\/style>/, '');
      const card = body.split('<div class="card pack-card">')[1] ?? '';
      assert.match(card, /^<form class="pricing-offer-form"/);
      assert.doesNotMatch(card.split('</form>')[0], /pack-summary|coach-pack-pill|<strong>Old pack<\/strong>/);
    });
  });
});

test('pack card shows save when cheaper per session than drop-in', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const seed = await seedCoachWithSession(db, { priceCents: 1000 });
    await createPackage(db, seed.coach.id, '10-session pack', 10, 8000, null);
    const cookie = `cx_session=${await createCoachSession(db, seed.coach.id)}`;
    await withServer(async (base) => {
      const html = await (await fetch(`${base}/app/pricing`, { headers: { cookie } })).text();
      assert.match(html, /coach-pack-save/);
      assert.match(html, /Save \$2/);
    });
  });
});

test('pack card warns when more expensive per session than drop-in', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const seed = await seedCoachWithSession(db, { priceCents: 1000 });
    await createPlan(db, seed.coach.id, '4-session pack', 12000, 4);
    const cookie = `cx_session=${await createCoachSession(db, seed.coach.id)}`;
    await withServer(async (base) => {
      const html = await (await fetch(`${base}/app/pricing`, { headers: { cookie } })).text();
      assert.match(html, /This costs more per session than booking one at a time/);
    });
  });
});

test('edit package updates the row and retire leaves credits unchanged', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const seed = await seedCoachWithSession(db);
    const pkgId = await createPackage(db, seed.coach.id, 'Old pack', 5, 10000, null);
    const credit = await db.query<{ id: number }>(
      `insert into credit (coach_id, contact_phone, package_id, remaining, source)
       values ($1, '+15550009991', $2, 3, 'package:${pkgId}') returning id`,
      [seed.coach.id, pkgId],
    );
    const cookie = `cx_session=${await createCoachSession(db, seed.coach.id)}`;
    await withServer(async (base) => {
      const edited = await fetch(
        `${base}/app/pricing/package/${pkgId}/edit`,
        form({ name: 'Five pack', credits: '5', price_dollars: '120', expires_days: '30' }, cookie),
      );
      assert.equal(edited.status, 303);
      const row = await db.query<{ name: string; price_cents: number; expires_days: number }>(
        'select name, price_cents, expires_days from package where id = $1',
        [pkgId],
      );
      assert.deepEqual(row.rows[0], { name: 'Five pack', price_cents: 12000, expires_days: 30 });

      const removed = await fetch(`${base}/app/pricing/package/${pkgId}/delete`, form({}, cookie));
      assert.equal(removed.status, 303);
      const active = await db.query<{ active: boolean }>('select active from package where id = $1', [pkgId]);
      assert.equal(active.rows[0].active, false);
      const rem = await db.query<{ remaining: number }>('select remaining from credit where id = $1', [credit.rows[0].id]);
      assert.equal(rem.rows[0].remaining, 3);
    });
  });
});