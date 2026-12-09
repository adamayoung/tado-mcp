import { z } from 'zod';
import type { CacheKind } from '../tado/cache.js';
import { TadoError } from '../tado/errors.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** A calendar date input, in the home's time zone. */
export const dateInput = (description: string) =>
  z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD.')
    .describe(description);

/** Today's date (YYYY-MM-DD) in a time zone. */
export function todayIn(timeZone: string, now: number = Date.now()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

/** Days from `from` to `to` (both YYYY-MM-DD); negative when `to` is earlier. */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
}

/** `date` plus `days` days. */
export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** Checks a YYYY-MM-DD is a real date and not in the future for the home. */
export function checkDate(date: string, today: string): void {
  const parsed = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new TadoError('invalid', `${date} is not a valid date. Use YYYY-MM-DD.`);
  }
  if (date > today) {
    throw new TadoError('invalid', `${date} is in the future for this home (today is ${today}).`);
  }
}

/** Days up to yesterday still change (late readings); older ones are final and cache for long. */
export function reportKind(lastDate: string, today: string): CacheKind {
  return daysBetween(lastDate, today) >= 2 ? 'dayReportPast' : 'dayReportRecent';
}

/** Local wall-clock time (HH:MM, 24-hour) of an instant in a time zone. */
export function localTime(instant: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(instant);
  const hour = parts.find((part) => part.type === 'hour')?.value ?? '00';
  const minute = parts.find((part) => part.type === 'minute')?.value ?? '00';
  return `${hour}:${minute}`;
}
