import type { Request, Response, Router } from 'express';
import { getDb } from '../db/client.js';
import {
  coachHeader,
  html,
  page,
  raw,
  SESSION_CREDITS_EXPLANATION,
  type CoachAccountInfo,
  type SafeHtml,
} from '../lib/html.js';
import { minDropInPriceCents, packSavingsCents, perSessionCents } from '../domain/publicCoachPage.js';
import { formatCoachDollars } from '../lib/time.js';
import { dollarsToCents, LIMITS, rowId, wholeNumber } from '../lib/input.js';
import {
  createPackage,
  createPlan,
  findActivePackageDuplicate,
  findActivePlanDuplicate,
  findExactPackTriple,
  findOrActivePackDuplicate,
  formatPerSessionDollars,
  getPackageById,
  getPackagesForCoach,
  getPlanById,
  getPlansForCoach,
  retirePackage,
  retirePlan,
  updatePackage,
  updatePlan,
  type PackageRow,
  type PlanRow,
} from '../domain/pricing.js';
import {
  getBookingPolicy,
  MAX_CANCEL_WINDOW_HOURS,
  MAX_CHILDREN_PER_BOOKING,
  parseBookingPolicy,
  setBookingPolicy,
  type BookingPolicy,
} from '../domain/policy.js';
import { cancelGivesField } from './cancelRefund.js';
import {
  getClientContactChannel,
  parseClientContactChannel,
  setClientContactChannel,
  type ClientContactChannel,
} from '../domain/clientContact.js';

const CONTACT_CHANNEL_OPTIONS: Array<[ClientContactChannel, string]> = [
  ['coachatron', 'Coachatron message (we text or email you)'],
  ['email', 'My email'],
  ['phone', 'My text number'],
];

const PACKAGE_EXPIRY_PRESETS = [
  { value: '', label: 'Never' },
  { value: '30', label: '30 days' },
  { value: '60', label: '60 days' },
  { value: '90', label: '90 days' },
] as const;

const DUPLICATE_OR_MSG = 'You already have an active pack with this name or the same number of sessions and price.';

function duplicateTriplePrompt(name: string, priceCents: number): string {
  return `You already have a ${name} at ${formatCoachDollars(priceCents)}. Add it again?`;
}

function wantsDuplicateConfirm(body: Record<string, unknown>): boolean {
  return bodyField(body, 'confirm_duplicate') === '1';
}

const PRICING_PER_SESSION_SCRIPT = raw(`<script>(function(){
  function formatDollars(cents){
    if(cents%100===0)return '$'+(cents/100);
    return '$'+(cents/100).toFixed(2);
  }
  function bindForm(form){
    if(!form||form.dataset.perSessionBound)return;
    form.dataset.perSessionBound='1';
    var credits=form.querySelector('[name="credits"],[name="credits_per_month"]');
    var price=form.querySelector('[name="price_dollars"]');
    var out=form.querySelector('.pricing-per-session');
    var saveOut=form.querySelector('.pricing-pack-save');
    if(!credits||!price||!out)return;
    var dropIn=parseInt(form.getAttribute('data-drop-in-cents')||'',10);
    function update(){
      var n=parseFloat(credits.value),d=parseFloat(price.value);
      if(!n||!d||n<1){
        out.textContent='';
        if(saveOut)saveOut.textContent='';
        return;
      }
      var priceCents=Math.round(d*100);
      var perCents=Math.floor(priceCents/n);
      out.textContent=formatDollars(perCents)+' per session';
      if(saveOut){
        if(!isNaN(dropIn)&&dropIn>0&&perCents<dropIn){
          saveOut.textContent='Save '+formatDollars(dropIn-perCents)+' compared with booking one at a time';
        } else {
          saveOut.textContent='';
        }
      }
    }
    credits.addEventListener('input',update);
    price.addEventListener('input',update);
    update();
  }
  document.querySelectorAll('form.pricing-offer-form').forEach(bindForm);
})();</script>`);

function bodyField(body: unknown, key: string): string {
  if (body === null || typeof body !== 'object') return '';
  const v = (body as Record<string, unknown>)[key];
  return v === undefined || v === null ? '' : String(v);
}

type OfferFieldErrors = {
  name?: string;
  credits?: string;
  price_dollars?: string;
  expires_days?: string;
  _form?: string;
};

type PackageFormValues = {
  name?: string;
  credits?: number;
  priceDollars?: string;
  expiresDays?: string;
};

type PlanFormValues = {
  name?: string;
  creditsPerMonth?: number;
  priceDollars?: string;
};

export type PricingViewState = {
  policySaved?: boolean;
  policyError?: string;
  openPolicyEdit?: boolean;
  openCreatePack?: boolean;
  openEditPackageId?: number;
  openEditPlanId?: number;
  packCreate?: { values: PackageFormValues; errors: OfferFieldErrors; duplicateConfirm?: boolean };
  packageEdit?: { typeId: number; values: PackageFormValues; errors: OfferFieldErrors };
  planEdit?: { typeId: number; values: PlanFormValues; errors: OfferFieldErrors };
};

function fieldErr(errors: OfferFieldErrors | undefined, key: keyof OfferFieldErrors): SafeHtml {
  const msg = errors?.[key];
  return msg ? html`<p class="error">${msg}</p>` : raw('');
}

function parsePackageExpires(raw: string): { expiresDays?: number; error?: string } {
  const v = raw.trim().toLowerCase();
  if (v === '' || v === 'never') return { expiresDays: undefined };
  if (!/^\d+$/.test(v)) return { error: 'Choose when credits expire, or Never.' };
  const n = wholeNumber(v, LIMITS.expiresDays);
  if (n === null) {
    return { error: `If credits expire, use ${LIMITS.expiresDays.min}–${LIMITS.expiresDays.max} days or a preset.` };
  }
  return { expiresDays: n };
}

function packageExpiryLabel(expiresDays: number | null): string {
  return expiresDays ? `Credits expire after ${expiresDays} days` : 'Credits never expire';
}

function packageExpirySelectValue(expiresDays: number | null | undefined): string {
  if (expiresDays == null) return '';
  const preset = PACKAGE_EXPIRY_PRESETS.find((p) => p.value === String(expiresDays));
  return preset ? preset.value : String(expiresDays);
}

function readPackageBody(body: Record<string, unknown>): {
  fields: { name: string; credits: number; priceCents: number; expiresDays: number | null } | null;
  values: PackageFormValues;
  errors: OfferFieldErrors;
} {
  const errors: OfferFieldErrors = {};
  const name = bodyField(body, 'name').trim();
  const creditsRaw = bodyField(body, 'credits');
  const priceRaw = bodyField(body, 'price_dollars');
  const expiresRaw = bodyField(body, 'expires_days');
  const values: PackageFormValues = {
    name,
    priceDollars: priceRaw,
    expiresDays: expiresRaw,
  };
  if (!name) errors.name = 'Enter a pack name.';
  const credits = wholeNumber(creditsRaw, LIMITS.credits);
  if (credits === null) {
    errors.credits = `Use ${LIMITS.credits.min}–${LIMITS.credits.max} sessions.`;
  } else values.credits = credits;
  const priceCents = dollarsToCents(priceRaw, LIMITS.priceCents);
  if (priceCents === null) {
    errors.price_dollars = `Enter a price from ${formatCoachDollars(LIMITS.priceCents.min)} to ${formatCoachDollars(LIMITS.priceCents.max)}.`;
  }
  const exp = parsePackageExpires(expiresRaw);
  if (exp.error) errors.expires_days = exp.error;
  if (Object.keys(errors).length > 0) return { fields: null, values, errors };
  return {
    fields: {
      name,
      credits: credits!,
      priceCents: priceCents!,
      expiresDays: exp.expiresDays ?? null,
    },
    values,
    errors,
  };
}

function readPlanBody(body: Record<string, unknown>): {
  fields: { name: string; creditsPerMonth: number; priceCents: number } | null;
  values: PlanFormValues;
  errors: OfferFieldErrors;
} {
  const errors: OfferFieldErrors = {};
  const name = bodyField(body, 'name').trim();
  const creditsRaw = bodyField(body, 'credits_per_month');
  const priceRaw = bodyField(body, 'price_dollars');
  const values: PlanFormValues = { name, priceDollars: priceRaw };
  if (!name) errors.name = 'Enter a pack name.';
  const creditsPerMonth = wholeNumber(creditsRaw, LIMITS.credits);
  if (creditsPerMonth === null) {
    errors.credits = `Use ${LIMITS.credits.min}–${LIMITS.credits.max} sessions.`;
  } else values.creditsPerMonth = creditsPerMonth;
  const priceCents = dollarsToCents(priceRaw, LIMITS.priceCents);
  if (priceCents === null) {
    errors.price_dollars = `Enter a price from ${formatCoachDollars(LIMITS.priceCents.min)} to ${formatCoachDollars(LIMITS.priceCents.max)}.`;
  }
  if (Object.keys(errors).length > 0) return { fields: null, values, errors };
  return {
    fields: { name, creditsPerMonth: creditsPerMonth!, priceCents: priceCents! },
    values,
    errors,
  };
}

function renderPackDeleteFooter(packName: string, deleteAction: string): SafeHtml {
  return html`<div class="type-card-footer">
    <details class="type-delete">
      <summary class="type-delete-trigger">Delete</summary>
      <div class="type-delete-confirm">
        <p class="muted">Delete ${packName}? Clients who already bought it keep their remaining credits.</p>
        <div class="btn-row">
          <form method="post" action="${deleteAction}">
            <button type="submit" class="danger">Delete</button>
          </form>
          <a class="action ghost" href="/app/pricing">Keep it</a>
        </div>
      </div>
    </details>
  </div>`;
}

function renderPackageForm(
  action: string,
  submitLabel: string,
  idPrefix: string,
  dropInCents: number | null,
  values?: PackageFormValues,
  errors?: OfferFieldErrors,
  cancelHref = '/app/pricing',
  duplicateConfirm = false,
) {
  const expVal = packageExpirySelectValue(
    values?.expiresDays === '' || values?.expiresDays === undefined
      ? null
      : values.expiresDays
        ? Number(values.expiresDays)
        : null,
  );
  const customExpiry =
    expVal && !PACKAGE_EXPIRY_PRESETS.some((p) => p.value === expVal)
      ? html`<option value="${expVal}" selected>${expVal} days</option>`
      : raw('');
  const dropInAttr = dropInCents != null && dropInCents > 0 ? String(dropInCents) : '';
  return html`<form class="pricing-offer-form" method="post" action="${action}" data-drop-in-cents="${dropInAttr}">
    ${duplicateConfirm ? html`<input type="hidden" name="confirm_duplicate" value="1" />` : raw('')}
    <label for="${idPrefix}name">Pack name</label>
    <input id="${idPrefix}name" name="name" required placeholder="e.g. 10-session pack" value="${values?.name ?? ''}" />
    ${fieldErr(errors, 'name')}
    <label for="${idPrefix}credits">Number of sessions</label>
    <input id="${idPrefix}credits" name="credits" type="number" inputmode="numeric" min="${LIMITS.credits.min}" max="${LIMITS.credits.max}" required placeholder="e.g. 10" value="${values?.credits ?? ''}" />
    ${fieldErr(errors, 'credits')}
    <label for="${idPrefix}price_dollars">Price</label>
    <span class="pricing-price-field">
      <span class="pricing-price-prefix" aria-hidden="true">$</span>
      <input id="${idPrefix}price_dollars" name="price_dollars" type="number" inputmode="decimal" min="${(LIMITS.priceCents.min / 100).toFixed(2)}" max="${LIMITS.priceCents.max / 100}" step="0.01" required placeholder="150" value="${values?.priceDollars ?? ''}" />
    </span>
    ${fieldErr(errors, 'price_dollars')}
    <p class="muted pricing-per-session" aria-live="polite"></p>
    <p class="muted pricing-pack-save" aria-live="polite"></p>
    <label for="${idPrefix}expires_days">Credits expire</label>
    <select id="${idPrefix}expires_days" name="expires_days">
      ${PACKAGE_EXPIRY_PRESETS.map(
        (p) =>
          p.value === expVal
            ? html`<option value="${p.value}" selected>${p.label}</option>`
            : html`<option value="${p.value}">${p.label}</option>`,
      )}
      ${customExpiry}
    </select>
    <p class="muted">${SESSION_CREDITS_EXPLANATION}</p>
    ${fieldErr(errors, 'expires_days')}
    ${fieldErr(errors, '_form')}
    <div class="btn-row pricing-form-actions">
      <button type="submit">${submitLabel}</button>
      <a class="action ghost" href="${cancelHref}">Cancel</a>
    </div>
  </form>`;
}

function renderPackCreateForm(
  dropInCents: number | null,
  values?: PackageFormValues,
  errors?: OfferFieldErrors,
  duplicateConfirm = false,
): SafeHtml {
  return renderPackageForm(
    '/app/pricing/pack',
    duplicateConfirm ? 'Add it again' : 'Save pack',
    'pack-create-',
    dropInCents,
    values,
    errors,
    '/app/pricing',
    duplicateConfirm,
  );
}

function renderPlanForm(
  action: string,
  submitLabel: string,
  idPrefix: string,
  values?: PlanFormValues,
  errors?: OfferFieldErrors,
  cancelHref = '/app/pricing',
) {
  return html`<form class="pricing-offer-form" method="post" action="${action}">
    <label for="${idPrefix}name">Pack name</label>
    <input id="${idPrefix}name" name="name" required placeholder="e.g. 4-session pack" value="${values?.name ?? ''}" />
    ${fieldErr(errors, 'name')}
    <label for="${idPrefix}credits">Number of sessions</label>
    <input id="${idPrefix}credits" name="credits_per_month" type="number" inputmode="numeric" min="${LIMITS.credits.min}" max="${LIMITS.credits.max}" required placeholder="e.g. 4" value="${values?.creditsPerMonth ?? ''}" />
    ${fieldErr(errors, 'credits')}
    <label for="${idPrefix}price_dollars">Price (in dollars, charged once)</label>
    <input id="${idPrefix}price_dollars" name="price_dollars" type="number" inputmode="decimal" min="${(LIMITS.priceCents.min / 100).toFixed(2)}" max="${LIMITS.priceCents.max / 100}" step="0.01" required placeholder="e.g. 120" value="${values?.priceDollars ?? ''}" />
    ${fieldErr(errors, 'price_dollars')}
    <p class="muted pricing-per-session" aria-live="polite"></p>
    ${fieldErr(errors, '_form')}
    <div class="btn-row">
      <button type="submit">${submitLabel}</button>
      <a class="action ghost" href="${cancelHref}">Cancel</a>
    </div>
  </form>`;
}

function coachPackPriceNote(
  credits: number,
  priceCents: number,
  dropInCents: number | null,
): SafeHtml {
  if (dropInCents === null) return raw('');
  const per = perSessionCents(priceCents, credits);
  const savings = packSavingsCents(per, dropInCents);
  if (savings !== null && savings > 0) {
    return html`<span class="coach-pack-save">Save ${formatCoachDollars(savings)}</span>`;
  }
  if (per > dropInCents) {
    return html`<p class="muted">This costs more per session than booking one at a time.</p>`;
  }
  return raw('');
}

function renderPackCard(
  dropInCents: number | null,
  state: PricingViewState,
  item:
    | { kind: 'package'; row: PackageRow }
    | { kind: 'plan'; row: PlanRow },
): SafeHtml {
  if (item.kind === 'package') {
    const p = item.row;
    const editing = state.openEditPackageId === p.id;
    const editValues: PackageFormValues =
      editing && state.packageEdit?.typeId === p.id
        ? state.packageEdit.values
        : {
            name: p.name,
            credits: p.credits,
            priceDollars: String(p.price_cents / 100),
            expiresDays: packageExpirySelectValue(p.expires_days),
          };
    const editErrors = editing && state.packageEdit ? state.packageEdit.errors : undefined;
    const sessions = `${p.credits} ${p.credits === 1 ? 'session' : 'sessions'}`;
    const per = formatPerSessionDollars(p.credits, p.price_cents);
    const editForm = renderPackageForm(
      `/app/pricing/package/${p.id}/edit`,
      'Save changes',
      `pkg-edit-${p.id}-`,
      dropInCents,
      editValues,
      editErrors,
    );
    if (editing) {
      return html`<div class="card">
        <strong>${p.name}</strong>
        ${editForm}
      </div>`;
    }
    return html`<div class="card">
      <strong>${p.name}</strong>
      <div class="meta"><span>${sessions} · ${formatCoachDollars(p.price_cents)}</span></div>
      <div class="meta"><span>${per} per session</span></div>
      <span class="coach-pack-pill">${packageExpiryLabel(p.expires_days)}</span>
      ${coachPackPriceNote(p.credits, p.price_cents, dropInCents)}
      <div class="btn-row type-card-actions">
        <details class="type-edit">
          <summary class="action ghost">Edit</summary>
          ${editForm}
        </details>
      </div>
      ${renderPackDeleteFooter(p.name, `/app/pricing/package/${p.id}/delete`)}
    </div>`;
  }

  const p = item.row;
  const editing = state.openEditPlanId === p.id;
  const editValues: PlanFormValues =
    editing && state.planEdit?.typeId === p.id
      ? state.planEdit.values
      : {
          name: p.name,
          creditsPerMonth: p.credits_per_month,
          priceDollars: String(p.price_cents / 100),
        };
  const editErrors = editing && state.planEdit ? state.planEdit.errors : undefined;
  const sessions = `${p.credits_per_month} ${p.credits_per_month === 1 ? 'session' : 'sessions'}`;
  const per = formatPerSessionDollars(p.credits_per_month, p.price_cents);
  const editForm = renderPlanForm(`/app/pricing/plan/${p.id}/edit`, 'Save changes', `plan-edit-${p.id}-`, editValues, editErrors);
  if (editing) {
    return html`<div class="card">
      <strong>${p.name}</strong>
      ${editForm}
    </div>`;
  }
  return html`<div class="card">
    <strong>${p.name}</strong>
    <div class="meta"><span>${sessions} · ${formatCoachDollars(p.price_cents)}</span></div>
    <div class="meta"><span>${per} per session</span></div>
    <span class="coach-pack-pill">Credits never expire</span>
    ${coachPackPriceNote(p.credits_per_month, p.price_cents, dropInCents)}
    <div class="btn-row type-card-actions">
      <details class="type-edit">
        <summary class="action ghost">Edit</summary>
        ${editForm}
      </details>
    </div>
    ${renderPackDeleteFooter(p.name, `/app/pricing/plan/${p.id}/delete`)}
  </div>`;
}

function renderPolicySection(policy: BookingPolicy, contactChannel: ClientContactChannel, state: PricingViewState): SafeHtml {
  const hours = policy.cancelWindowHours;
  const window =
    hours === 0 ? 'up to the start' : `more than ${hours} ${hours === 1 ? 'hour' : 'hours'} before a session`;
  const children = policy.childrenPerBooking;
  const late =
    hours === 0
      ? ''
      : ` If they cancel inside ${hours} ${hours === 1 ? 'hour' : 'hours'}, it counts as a no-show (you can still give the credit back on the session screen).`;
  const inTimePaid =
    policy.cancelGives === 'refund'
      ? 'A paid drop-in is refunded to their card.'
      : 'A paid drop-in becomes a session credit.';
  const editing = state.openPolicyEdit || Boolean(state.policyError);
  return html`<h2 id="policy">Booking policy</h2>
    ${state.policySaved ? html`<p class="card" style="border-color:var(--ok)"><strong>Policy saved.</strong></p>` : raw('')}
    <div class="card policy">
      <ul>
        <li><strong>If a child does not show up:</strong> the session credit or payment for that booking is used. You can give it back from the session screen.</li>
        <li><strong>If a client cancels in time:</strong> they must cancel ${window}. Their session credit comes back. ${inTimePaid}${late}</li>
        <li><strong>Children per booking:</strong> a client can book up to ${children} ${children === 1 ? 'child' : 'children'} at once. Each child takes a spot and uses one credit or one drop-in payment.</li>
        <li><strong>Refunds to a card:</strong> you can refund a whole payment from Payments or a session's screen.</li>
      </ul>
      <details class="policy-edit"${editing ? raw(' open') : raw('')}>
        <summary class="action ghost">Edit policy</summary>
        <form method="post" action="/app/pricing/policy">
          <label for="cancel_window_hours">Hours before a session (cancellation window)</label>
          <input id="cancel_window_hours" name="cancel_window_hours" type="number" inputmode="numeric" min="0" max="${MAX_CANCEL_WINDOW_HOURS}" required value="${hours}" />
          <label for="children_per_booking">Children per booking</label>
          <input id="children_per_booking" name="children_per_booking" type="number" inputmode="numeric" min="1" max="${MAX_CHILDREN_PER_BOOKING}" required value="${children}" />
          ${cancelGivesField(policy)}
          <label for="client_contact_channel">How clients reach you with a question</label>
          <select id="client_contact_channel" name="client_contact_channel">
            ${CONTACT_CHANNEL_OPTIONS.map(([value, label]) =>
              value === contactChannel
                ? html`<option value="${value}" selected>${label}</option>`
                : html`<option value="${value}">${label}</option>`,
            )}
          </select>
          <p class="muted">Your email and phone stay private until a client sends a message.</p>
          <div class="btn-row">
            <button type="submit">Save policy</button>
            <a class="action ghost" href="/app/pricing#policy">Cancel</a>
          </div>
        </form>
        ${state.policyError ? html`<p class="error">${state.policyError}</p>` : raw('')}
      </details>
    </div>`;
}

async function renderPricingPage(coach: CoachAccountInfo, coachId: number, state: PricingViewState = {}): Promise<string> {
  const db = getDb();
  const packagesList = await getPackagesForCoach(db, coachId);
  const plansList = await getPlansForCoach(db, coachId);
  const policy = await getBookingPolicy(db, coachId);
  const contactChannel = await getClientContactChannel(db, coachId);
  const dropInCents = await minDropInPriceCents(db, coachId);

  const combined = [
    ...packagesList.map((row) => ({ kind: 'package' as const, row, name: row.name, id: row.id })),
    ...plansList.map((row) => ({ kind: 'plan' as const, row, name: row.name, id: row.id })),
  ].sort((a, b) => a.name.localeCompare(b.name, 'en') || a.id - b.id);

  const packCards = combined.map((item) => renderPackCard(dropInCents, state, item));

  const packageCreateBlock = html`<details class="type-create"${state.openCreatePack ? raw(' open') : raw('')}>
    <summary>+ New session pack</summary>
    ${renderPackCreateForm(dropInCents, state.packCreate?.values, state.packCreate?.errors, state.packCreate?.duplicateConfirm)}
  </details>`;

  return page(
    'Pricing',
    html`${coachHeader('pricing', coach)}
      <h1>Pricing</h1>
      <h2>Session packs</h2>
      <p class="muted">Pay once, book them one at a time.</p>
      ${packageCreateBlock}
      ${combined.length === 0 ? html`<p class="muted">No packs yet.</p>` : packCards}
      ${renderPolicySection(policy, contactChannel, state)}
      ${PRICING_PER_SESSION_SCRIPT}`,
  );
}

async function createPackFromBody(
  db: ReturnType<typeof getDb>,
  coachId: number,
  body: Record<string, unknown>,
  res: Response,
  allowExactDuplicate: boolean,
): Promise<boolean> {
  const read = readPackageBody(body);
  if (!read.fields) {
    await sendPricing(res, coachId, 422, {
      openCreatePack: true,
      packCreate: { values: read.values, errors: read.errors },
    });
    return false;
  }
  const { name, credits, priceCents, expiresDays } = read.fields;
  const neverExpires = expiresDays == null;

  if (!allowExactDuplicate) {
    const exact = await findExactPackTriple(db, coachId, { name, credits, priceCents });
    if (exact) {
      await sendPricing(res, coachId, 422, {
        openCreatePack: true,
        packCreate: {
          values: read.values,
          errors: { _form: duplicateTriplePrompt(exact.name, exact.priceCents) },
          duplicateConfirm: true,
        },
      });
      return false;
    }
  }

  if (!allowExactDuplicate) {
    const dup = await findOrActivePackDuplicate(db, coachId, { name, credits, priceCents });
    if (dup) {
      await sendPricing(res, coachId, 422, {
        openCreatePack: true,
        packCreate: { values: read.values, errors: { _form: DUPLICATE_OR_MSG } },
      });
      return false;
    }
  }

  if (neverExpires) {
    await createPlan(db, coachId, name, priceCents, credits);
  } else {
    await createPackage(db, coachId, name, credits, priceCents, expiresDays ?? undefined);
  }
  return true;
}

async function sendPricing(res: Response, coachId: number, status: number, state: PricingViewState = {}): Promise<void> {
  const coach = res.locals.coach as CoachAccountInfo;
  res.status(status).send(await renderPricingPage(coach, coachId, state));
}

export function registerPricingRoutes(router: Router, requireAuth: (req: Request, res: Response, next: () => void) => void): void {
  router.get('/app/pricing', requireAuth, async (req, res) => {
    const coachId = res.locals.coachId as number;
    const state: PricingViewState = {};
    if (req.query.policy === 'saved') state.policySaved = true;
    if (req.query.edit_policy === '1') state.openPolicyEdit = true;
    await sendPricing(res, coachId, 200, state);
  });

  router.post('/app/pricing/policy', requireAuth, async (req, res) => {
    const db = getDb();
    const coachId = res.locals.coachId as number;
    const parsed = parseBookingPolicy(
      bodyField(req.body, 'cancel_window_hours'),
      bodyField(req.body, 'children_per_booking'),
      bodyField(req.body, 'cancel_gives'),
    );
    const channelRaw = bodyField(req.body, 'client_contact_channel');
    let channel = parseClientContactChannel(channelRaw);
    if (!channel && channelRaw === '') {
      channel = await getClientContactChannel(db, coachId);
    }
    if (!parsed || !channel) {
      await sendPricing(res, coachId, 422, {
        openPolicyEdit: true,
        policyError: `Use a window of 0 to ${MAX_CANCEL_WINDOW_HOURS} hours and 1 to ${MAX_CHILDREN_PER_BOOKING} children.`,
      });
      return;
    }
    await setBookingPolicy(db, coachId, parsed);
    await setClientContactChannel(db, coachId, channel);
    res.redirect(303, '/app/pricing?policy=saved#policy');
  });

  router.post('/app/pricing/pack', requireAuth, async (req, res) => {
    const coachId = res.locals.coachId as number;
    const db = getDb();
    const body = req.body as Record<string, unknown>;
    const ok = await createPackFromBody(db, coachId, body, res, wantsDuplicateConfirm(body));
    if (ok) res.redirect(303, '/app/pricing');
  });

  router.post('/app/pricing/package', requireAuth, async (req, res) => {
    const coachId = res.locals.coachId as number;
    const db = getDb();
    const body = req.body as Record<string, unknown>;
    const read = readPackageBody(body);
    if (!read.fields) {
      await sendPricing(res, coachId, 422, { openCreatePack: true, packCreate: read });
      return;
    }
    const confirmed = wantsDuplicateConfirm(body);
    if (!confirmed) {
      const exact = await findExactPackTriple(db, coachId, {
        name: read.fields.name,
        credits: read.fields.credits,
        priceCents: read.fields.priceCents,
      });
      if (exact) {
        await sendPricing(res, coachId, 422, {
          openCreatePack: true,
          packCreate: {
            values: read.values,
            errors: { _form: duplicateTriplePrompt(exact.name, exact.priceCents) },
            duplicateConfirm: true,
          },
        });
        return;
      }
    }
    if (!confirmed) {
      const dup = await findActivePackageDuplicate(db, coachId, {
        name: read.fields.name,
        credits: read.fields.credits,
        priceCents: read.fields.priceCents,
      });
      if (dup !== null) {
        await sendPricing(res, coachId, 422, {
          openCreatePack: true,
          packCreate: { values: read.values, errors: { _form: DUPLICATE_OR_MSG } },
        });
        return;
      }
    }
    await createPackage(db, coachId, read.fields.name, read.fields.credits, read.fields.priceCents, read.fields.expiresDays ?? undefined);
    res.redirect(303, '/app/pricing');
  });

  router.post('/app/pricing/plan', requireAuth, async (req, res) => {
    const coachId = res.locals.coachId as number;
    const db = getDb();
    const body = req.body as Record<string, unknown>;
    const read = readPlanBody(body);
    if (!read.fields) {
      await sendPricing(res, coachId, 422, { openCreatePack: true, packCreate: { values: { name: read.values.name, credits: read.values.creditsPerMonth, priceDollars: read.values.priceDollars, expiresDays: '' }, errors: read.errors } });
      return;
    }
    const confirmed = wantsDuplicateConfirm(body);
    if (!confirmed) {
      const exact = await findExactPackTriple(db, coachId, {
        name: read.fields.name,
        credits: read.fields.creditsPerMonth,
        priceCents: read.fields.priceCents,
      });
      if (exact) {
        await sendPricing(res, coachId, 422, {
          openCreatePack: true,
          packCreate: {
            values: {
              name: read.values.name,
              credits: read.values.creditsPerMonth,
              priceDollars: read.values.priceDollars,
              expiresDays: '',
            },
            errors: { _form: duplicateTriplePrompt(exact.name, exact.priceCents) },
            duplicateConfirm: true,
          },
        });
        return;
      }
    }
    if (!confirmed) {
      const dup = await findActivePlanDuplicate(db, coachId, {
        name: read.fields.name,
        creditsPerMonth: read.fields.creditsPerMonth,
        priceCents: read.fields.priceCents,
      });
      if (dup !== null) {
        await sendPricing(res, coachId, 422, {
          openCreatePack: true,
          packCreate: {
            values: {
              name: read.values.name,
              credits: read.values.creditsPerMonth,
              priceDollars: read.values.priceDollars,
              expiresDays: '',
            },
            errors: { _form: DUPLICATE_OR_MSG },
          },
        });
        return;
      }
    }
    await createPlan(db, coachId, read.fields.name, read.fields.priceCents, read.fields.creditsPerMonth);
    res.redirect(303, '/app/pricing');
  });

  router.post('/app/pricing/package/:id/edit', requireAuth, async (req, res) => {
    const coachId = res.locals.coachId as number;
    const packageId = rowId(req.params.id);
    if (!packageId) {
      res.status(404).send('Not found');
      return;
    }
    const db = getDb();
    const existing = await getPackageById(db, coachId, packageId);
    if (!existing) {
      res.status(404).send('Not found');
      return;
    }
    const read = readPackageBody(req.body as Record<string, unknown>);
    if (!read.fields) {
      await sendPricing(res, coachId, 422, {
        openEditPackageId: packageId,
        packageEdit: { typeId: packageId, values: read.values, errors: read.errors },
      });
      return;
    }
    const dup = await findActivePackageDuplicate(db, coachId, {
      name: read.fields.name,
      credits: read.fields.credits,
      priceCents: read.fields.priceCents,
      excludeId: packageId,
    });
    if (dup !== null) {
      await sendPricing(res, coachId, 422, {
        openEditPackageId: packageId,
        packageEdit: { typeId: packageId, values: read.values, errors: { _form: DUPLICATE_OR_MSG } },
      });
      return;
    }
    await updatePackage(db, coachId, packageId, read.fields.name, read.fields.credits, read.fields.priceCents, read.fields.expiresDays);
    res.redirect(303, '/app/pricing');
  });

  router.post('/app/pricing/plan/:id/edit', requireAuth, async (req, res) => {
    const coachId = res.locals.coachId as number;
    const planId = rowId(req.params.id);
    if (!planId) {
      res.status(404).send('Not found');
      return;
    }
    const db = getDb();
    const existing = await getPlanById(db, coachId, planId);
    if (!existing) {
      res.status(404).send('Not found');
      return;
    }
    const read = readPlanBody(req.body as Record<string, unknown>);
    if (!read.fields) {
      await sendPricing(res, coachId, 422, {
        openEditPlanId: planId,
        planEdit: { typeId: planId, values: read.values, errors: read.errors },
      });
      return;
    }
    const dup = await findActivePlanDuplicate(db, coachId, {
      name: read.fields.name,
      creditsPerMonth: read.fields.creditsPerMonth,
      priceCents: read.fields.priceCents,
      excludeId: planId,
    });
    if (dup !== null) {
      await sendPricing(res, coachId, 422, {
        openEditPlanId: planId,
        planEdit: { typeId: planId, values: read.values, errors: { _form: DUPLICATE_OR_MSG } },
      });
      return;
    }
    await updatePlan(db, coachId, planId, read.fields.name, read.fields.priceCents, read.fields.creditsPerMonth);
    res.redirect(303, '/app/pricing');
  });

  router.post('/app/pricing/package/:id/delete', requireAuth, async (req, res) => {
    const coachId = res.locals.coachId as number;
    const packageId = rowId(req.params.id);
    if (!packageId || !(await retirePackage(getDb(), coachId, packageId))) {
      res.status(404).send('Not found');
      return;
    }
    res.redirect(303, '/app/pricing');
  });

  router.post('/app/pricing/plan/:id/delete', requireAuth, async (req, res) => {
    const coachId = res.locals.coachId as number;
    const planId = rowId(req.params.id);
    if (!planId || !(await retirePlan(getDb(), coachId, planId))) {
      res.status(404).send('Not found');
      return;
    }
    res.redirect(303, '/app/pricing');
  });
}