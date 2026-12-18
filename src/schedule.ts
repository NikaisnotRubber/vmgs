export function dueSlot(now: Date): string | null {
  const local = new Date(now.getTime() + 8 * 60 * 60 * 1000).toISOString();
  const time = local.slice(11, 16);
  const slot = time >= '12:30' ? '12:30' : time >= '07:30' ? '07:30' : null;
  return slot ? local.slice(0, 10) + 'T' + slot + ':00+08:00' : null;
}
