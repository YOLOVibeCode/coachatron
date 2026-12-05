/** Words the invite block, the sign-up notices, the Payments card, the
 * invite texts and the landing page's "Bring a coach" section never use, as
 * whole words in any letter case. An invite is one coach telling another
 * about Coachatron: it is not a scheme with tiers, it pays nothing, and
 * nothing here is money a coach is owed. On Payments "credit" also already
 * means session credits. */
export const BANNED = [
  'balance',
  'withdraw',
  'earn',
  'commission',
  'bonus',
  'reward',
  'recruit',
  'rank',
  'level',
  'income',
  'referral',
  'downline',
  'upline',
  'tier',
  'payout',
  'credit',
  'credits',
];

export const BANNED_WORD = new RegExp(`\\b(?:${BANNED.join('|')})\\b`, 'i');
