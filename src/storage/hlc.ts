/**
 * Hybrid logical clock stamps, which order changes made on several devices. A stamp is
 * `${milliseconds, 13 digits}-${counter, 4 hex digits}-${device id}`: the numeric parts have a
 * fixed width, so stamps compare correctly as plain strings. A device's own stamps always rise, also
 * when its clock is set back, and pass every stamp it has seen. `updatedAt`, `createdAt`, and
 * `revision` never order anything: device clocks are wrong, and two devices can both make revision 4.
 */
const HLC_PATTERN = /^(\d{13})-([0-9a-f]{4})-([a-z0-9]{1,32})$/;
const MAX_COUNTER = 0xffff;

export type HlcParts = { readonly ms: number; readonly counter: number; readonly deviceId: string };

export function parseHlc(value: string): HlcParts | undefined {
  if (!HLC_PATTERN.test(value)) return undefined;
  return { ms: Number(value.slice(0, 13)), counter: Number.parseInt(value.slice(14, 18), 16), deviceId: value.slice(19) };
}

/** A counter past its maximum carries into the next millisecond, which keeps the order strict. */
export function formatHlc(ms: number, counter: number, deviceId: string): string {
  if (counter > MAX_COUNTER) return formatHlc(ms + 1, 0, deviceId);
  return `${String(ms).padStart(13, "0")}-${counter.toString(16).padStart(4, "0")}-${deviceId}`;
}

/** The stamp of what was saved before changes were stamped. Any change made since comes after it. */
export function unknownTime(deviceId: string): string {
  return formatHlc(0, 0, deviceId);
}

/** The next stamp of this device, after `last`, the latest it has given or seen. */
export function nextHlc(last: string | undefined, nowMs: number, deviceId: string): string {
  const previous = last === undefined ? undefined : parseHlc(last);
  if (previous === undefined || nowMs > previous.ms) return formatHlc(Math.max(0, Math.trunc(nowMs)), 0, deviceId);
  return formatHlc(previous.ms, previous.counter + 1, deviceId);
}

export function laterHlc(a: string | undefined, b: string): string {
  return a === undefined || b > a ? b : a;
}
