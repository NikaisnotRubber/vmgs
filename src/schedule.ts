export const DEFAULT_SCHEDULE_TIMEZONE = 'Asia/Taipei';
export const DEFAULT_SCHEDULE_CRONS = ['30 7 * * *', '30 12 * * *'] as const;

type CronField = ReadonlySet<number>;

export interface CronSpec {
  readonly expression: string;
  readonly minutes: CronField;
  readonly hours: CronField;
  readonly daysOfMonth: CronField;
  readonly months: CronField;
  readonly daysOfWeek: CronField;
  readonly dayOfMonthWildcard: boolean;
  readonly dayOfWeekWildcard: boolean;
}

export interface CollectionSchedule {
  readonly timezone: string;
  readonly crons: readonly string[];
  readonly specs: readonly CronSpec[];
  dueSlot(now: Date): string | null;
}

function parseField(raw: string, min: number, max: number, label: string, normalize?: (v: number) => number): CronField {
  const result = new Set<number>();
  const parts = raw.split(',');
  if (!parts.length) throw new Error(`無效的 Cron ${label} 欄位：${raw}`);
  for (const part of parts) {
    if (!part) throw new Error(`無效的 Cron ${label} 欄位：${raw}`);
    const stepParts = part.split('/');
    if (stepParts.length > 2) throw new Error(`無效的 Cron ${label} 步進語法：${part}`);
    const [rangePart, stepRaw] = stepParts;
    let step = 1;
    if (stepRaw !== undefined) {
      if (!/^\d+$/.test(stepRaw)) throw new Error(`無效的 Cron ${label} 步進值：${stepRaw}`);
      step = Number(stepRaw);
      if (step < 1 || step > max) throw new Error(`無效的 Cron ${label} 步進值：${stepRaw}`);
    }
    let start: number;
    let end: number;
    if (rangePart === '*') {
      start = min;
      end = max;
    } else if (rangePart.includes('-')) {
      const bounds = rangePart.split('-');
      if (bounds.length !== 2 || !/^\d+$/.test(bounds[0]) || !/^\d+$/.test(bounds[1])) {
        throw new Error(`無效的 Cron ${label} 區間：${rangePart}`);
      }
      start = Number(bounds[0]);
      end = Number(bounds[1]);
      if (start < min || end > max || start > end) {
        throw new Error(`Cron ${label} 區間超出範圍（${min}-${max}）：${rangePart}`);
      }
    } else {
      if (!/^\d+$/.test(rangePart)) throw new Error(`無效的 Cron ${label} 數值：${rangePart}`);
      start = Number(rangePart);
      if (start < min || start > max) {
        throw new Error(`Cron ${label} 數值超出範圍（${min}-${max}）：${rangePart}`);
      }
      end = stepRaw !== undefined ? max : start;
    }
    for (let value = start; value <= end; value += step) {
      result.add(normalize ? normalize(value) : value);
    }
  }
  if (!result.size) throw new Error(`無效的 Cron ${label} 欄位：${raw}`);
  return result;
}

export function parseCron(expression: string): CronSpec {
  const trimmed = expression.trim();
  const fields = trimmed.split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(`Cron 表達式須為標準 5 欄（分 時 日 月 週）：${expression}`);
  }
  const [minRaw, hourRaw, domRaw, monthRaw, dowRaw] = fields;
  return {
    expression: trimmed,
    minutes: parseField(minRaw, 0, 59, '分鐘'),
    hours: parseField(hourRaw, 0, 23, '小時'),
    daysOfMonth: parseField(domRaw, 1, 31, '日'),
    months: parseField(monthRaw, 1, 12, '月'),
    daysOfWeek: parseField(dowRaw, 0, 7, '星期', v => (v === 7 ? 0 : v)),
    dayOfMonthWildcard: domRaw === '*',
    dayOfWeekWildcard: dowRaw === '*',
  };
}

export function validateTimeZone(timeZone: string): string {
  const trimmed = timeZone.trim();
  if (!trimmed) throw new Error('排程時區不可為空');
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed });
  } catch {
    throw new Error(`無效的排程時區：${trimmed}`);
  }
  return trimmed;
}

interface LocalDateParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  dayOfWeek: number;
  offset: string;
}

const weekdayMap: Record<string, number> = {
  Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
};

function formatOffset(raw: string): string {
  if (raw === 'GMT' || raw === 'UTC') return '+00:00';
  const match = raw.match(/^(?:GMT|UTC)([+-])(\d{1,2})(?::?(\d{2}))?$/);
  if (!match) return '+00:00';
  return `${match[1]}${match[2].padStart(2, '0')}:${(match[3] ?? '00').padStart(2, '0')}`;
}

function createPartsReader(timeZone: string) {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
    hourCycle: 'h23',
    timeZoneName: 'shortOffset',
  });
  return (date: Date): LocalDateParts => {
    const map = new Map(formatter.formatToParts(date).map(part => [part.type, part.value]));
    const hour = Number(map.get('hour') ?? '0');
    return {
      year: Number(map.get('year') ?? '0'),
      month: Number(map.get('month') ?? '1'),
      day: Number(map.get('day') ?? '1'),
      hour: hour === 24 ? 0 : hour,
      minute: Number(map.get('minute') ?? '0'),
      dayOfWeek: weekdayMap[map.get('weekday') ?? 'Sun'] ?? 0,
      offset: formatOffset(map.get('timeZoneName') ?? 'GMT'),
    };
  };
}

function matchesDate(spec: CronSpec, month: number, day: number, dayOfWeek: number): boolean {
  if (!spec.months.has(month)) return false;
  const domMatch = spec.daysOfMonth.has(day);
  const dowMatch = spec.daysOfWeek.has(dayOfWeek);
  if (spec.dayOfMonthWildcard && spec.dayOfWeekWildcard) return true;
  if (spec.dayOfMonthWildcard) return dowMatch;
  if (spec.dayOfWeekWildcard) return domMatch;
  return domMatch || dowMatch;
}

function parseOffsetMinutes(offset: string): number {
  const match = /^([+-])(\d{2}):(\d{2})$/.exec(offset);
  if (!match) return 0;
  const sign = match[1] === '-' ? -1 : 1;
  return sign * (Number(match[2]) * 60 + Number(match[3]));
}

function slotOffsetAt(
  readParts: (date: Date) => LocalDateParts,
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  fallbackOffset: string,
): string {
  // 以 fallbackOffset 推估 slot 對應的 UTC 時刻，再反讀該時刻在目標時區的實際偏移（最多收斂兩次以處理夏令時間切換）。
  const wallUtcMs = Date.UTC(year, month - 1, day, hour, minute, 0);
  let guess = fallbackOffset;
  for (let i = 0; i < 2; i++) {
    const candidate = new Date(wallUtcMs - parseOffsetMinutes(guess) * 60_000);
    const actual = readParts(candidate).offset;
    if (actual === guess) return actual;
    guess = actual;
  }
  return guess;
}

export function createSchedule(config?: {
  crons?: readonly string[];
  timezone?: string;
}): CollectionSchedule {
  const timezone = validateTimeZone(config?.timezone ?? DEFAULT_SCHEDULE_TIMEZONE);
  const rawCrons = config?.crons ?? DEFAULT_SCHEDULE_CRONS;
  const specs = rawCrons.map(parseCron);
  const crons = specs.map(spec => spec.expression);
  const readParts = createPartsReader(timezone);

  return {
    timezone,
    crons,
    specs,
    dueSlot(now: Date): string | null {
      if (!specs.length) return null;
      const local = readParts(now);
      const todaySpecs = specs.filter(spec => matchesDate(spec, local.month, local.day, local.dayOfWeek));
      if (!todaySpecs.length) return null;

      let latestMinuteOfDay = -1;
      const nowMinuteOfDay = local.hour * 60 + local.minute;
      for (const spec of todaySpecs) {
        for (let m = nowMinuteOfDay; m > latestMinuteOfDay; m--) {
          if (spec.hours.has(Math.floor(m / 60)) && spec.minutes.has(m % 60)) {
            latestMinuteOfDay = m;
            break;
          }
        }
      }
      if (latestMinuteOfDay < 0) return null;
      const slotHourNum = Math.floor(latestMinuteOfDay / 60);
      const slotMinuteNum = latestMinuteOfDay % 60;
      const offset = slotOffsetAt(readParts, local.year, local.month, local.day, slotHourNum, slotMinuteNum, local.offset);
      const slotHour = String(slotHourNum).padStart(2, '0');
      const slotMinute = String(slotMinuteNum).padStart(2, '0');
      const yyyy = String(local.year).padStart(4, '0');
      const mm = String(local.month).padStart(2, '0');
      const dd = String(local.day).padStart(2, '0');
      return `${yyyy}-${mm}-${dd}T${slotHour}:${slotMinute}:00${offset}`;
    },
  };
}

const defaultSchedule = createSchedule();

export function dueSlot(now: Date): string | null {
  return defaultSchedule.dueSlot(now);
}
