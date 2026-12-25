import { formatCoachDollars, formatPublicPageDollars } from './time.js';

export function schedulePriceLabel(cents: number, capacity: number): string {
  const price = formatCoachDollars(cents);
  return capacity > 1 ? `${price} per person` : `${price} per session`;
}

export function publicPagePriceLabel(cents: number, capacity: number): string {
  const price = formatPublicPageDollars(cents);
  return capacity > 1 ? `${price} per person` : `${price} per session`;
}

/** The coach's people, whatever they coach: "1 client", "4 clients". */
export function clientsWord(n: number): string {
  return `${n} ${n === 1 ? 'client' : 'clients'}`;
}

export function spotsWord(n: number): string {
  return `${n} ${n === 1 ? 'spot' : 'spots'}`;
}

export function spotsBookedLabel(booked: number, capacity: number, holding = 0): string {
  let s = `${booked} of ${spotsWord(capacity)} booked`;
  if (holding > 0) s += ` · ${holding} holding`;
  return s;
}