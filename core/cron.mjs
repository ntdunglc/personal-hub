// Zero-dependency 5-field cron parser, timezone evaluator, and topic matcher.

const DOW_NAMES = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
const MON_NAMES = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

function parseField(field, min, max, nameMap = null) {
  const out = new Set();
  const raw = String(field || '').trim().toLowerCase();
  if (!raw) throw new Error('Empty cron field');

  for (const part of raw.split(',')) {
    if (!part) throw new Error(`Empty segment in cron field "${field}"`);
    const slashParts = part.split('/');
    if (slashParts.length > 2) {
      throw new Error(`Invalid cron step syntax "${part}"`);
    }
    const [rangePart, stepPart] = slashParts;
    if (!rangePart) throw new Error(`Missing range before "/" in "${part}"`);
    let step = 1;
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart)) {
        throw new Error(`Invalid cron step "${part}"`);
      }
      step = Number(stepPart);
      if (!Number.isInteger(step) || step <= 0) {
        throw new Error(`Invalid cron step "${part}"`);
      }
    }

    let start, end;
    if (rangePart === '*') {
      start = min;
      end = max;
    } else if (rangePart.includes('-')) {
      const dashParts = rangePart.split('-');
      if (dashParts.length !== 2 || !dashParts[0] || !dashParts[1]) {
        throw new Error(`Invalid cron range "${part}"`);
      }
      start = parseValue(dashParts[0], min, max, nameMap);
      end = parseValue(dashParts[1], min, max, nameMap);
    } else {
      start = parseValue(rangePart, min, max, nameMap);
      end = stepPart !== undefined ? max : start;
    }

    if (start > end) throw new Error(`Invalid cron range "${part}"`);
    for (let v = start; v <= end; v += step) {
      // Normalize Sunday 7 -> 0 when parsing day-of-week
      out.add(max === 7 && v === 7 ? 0 : v);
    }
  }
  return out;
}

function parseValue(token, min, max, nameMap) {
  const t = String(token || '').trim().toLowerCase();
  if (!t) throw new Error('Empty cron value');
  if (nameMap && Object.prototype.hasOwnProperty.call(nameMap, t)) {
    return nameMap[t];
  }
  if (!/^\d+$/.test(t)) {
    throw new Error(`Invalid cron value "${token}"`);
  }
  const n = Number(t);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`Cron value "${token}" out of bounds [${min}, ${max}]`);
  }
  return n;
}

export function parseCron(expr) {
  const cleaned = String(expr || '').trim().replace(/\s+/g, ' ');
  const parts = cleaned.split(' ');
  if (parts.length !== 5) {
    throw new Error(`Expected 5-field cron expression, got "${expr}"`);
  }
  return {
    raw: cleaned,
    minute: parseField(parts[0], 0, 59),
    hour: parseField(parts[1], 0, 23),
    dom: parseField(parts[2], 1, 31),
    month: parseField(parts[3], 1, 12, MON_NAMES),
    dow: parseField(parts[4], 0, 7, DOW_NAMES),
    domWildcard: parts[2] === '*',
    dowWildcard: parts[4] === '*',
  };
}

export function isValidTimeZone(tz) {
  const s = String(tz || '').trim();
  if (!s) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: s });
    return true;
  } catch {
    return false;
  }
}

export function getZonedParts(date, timeZone = 'America/New_York') {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
    hourCycle: 'h23',
  });
  const map = {};
  for (const p of dtf.formatToParts(date)) {
    map[p.type] = p.value;
  }
  const dow = DOW_NAMES[String(map.weekday || '').toLowerCase().slice(0, 3)] ?? 0;
  const year = Number(map.year);
  const month = Number(map.month);
  const dom = Number(map.day);
  const hour = Number(map.hour) % 24;
  const minute = Number(map.minute);
  const bucket = `${year}-${String(month).padStart(2, '0')}-${String(dom).padStart(2, '0')}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  return { year, month, dom, hour, minute, dow, bucket };
}

export function matchesCron(parsed, date, timeZone = 'America/New_York') {
  const z = getZonedParts(date, timeZone);
  if (!parsed.minute.has(z.minute)) return false;
  if (!parsed.hour.has(z.hour)) return false;
  if (!parsed.month.has(z.month)) return false;

  const domOk = parsed.dom.has(z.dom);
  const dowOk = parsed.dow.has(z.dow);
  if (!parsed.domWildcard && !parsed.dowWildcard) {
    return domOk || dowOk;
  }
  return domOk && dowOk;
}

export function computeNextCronRun(expr, timeZone = 'America/New_York', fromMs = Date.now()) {
  if (!isValidTimeZone(timeZone)) return null;
  let parsed;
  try {
    parsed = parseCron(expr);
  } catch {
    return null;
  }
  // Start at the next whole minute
  let cursor = Math.floor(fromMs / 60000) * 60000 + 60000;
  // Search up to 366 days ahead (fast-forwarding days/hours when possible)
  const limit = cursor + 366 * 24 * 60 * 60 * 1000;
  let steps = 0;
  while (cursor <= limit && steps < 600000) {
    steps++;
    const d = new Date(cursor);
    const z = getZonedParts(d, timeZone);
    const nextDayStepMs = () => {
      const minsLeft = (23 - z.hour) * 60 + (60 - z.minute);
      // Buffer 60 min on jumps > 60 min so 23-hour spring-forward DST days never overshoot 00:00
      return (minsLeft > 60 ? minsLeft - 60 : Math.max(1, minsLeft)) * 60000;
    };
    if (!parsed.month.has(z.month)) {
      cursor += nextDayStepMs();
      continue;
    }
    const domOk = parsed.dom.has(z.dom);
    const dowOk = parsed.dow.has(z.dow);
    const dayOk = (!parsed.domWildcard && !parsed.dowWildcard) ? (domOk || dowOk) : (domOk && dowOk);
    if (!dayOk) {
      cursor += nextDayStepMs();
      continue;
    }
    if (!parsed.hour.has(z.hour)) {
      cursor += (60 - z.minute) * 60000;
      continue;
    }
    if (parsed.minute.has(z.minute)) {
      return cursor;
    }
    cursor += 60000;
  }
  return null;
}

export function matchTopic(pattern, topic) {
  const p = String(pattern || '').trim().toLowerCase();
  const t = String(topic || '').trim().toLowerCase();
  if (!p || !t) return false;
  if (p === '*' || p === '#') return true;
  if (p === t) return true;
  const re = new RegExp('^' + p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
  return re.test(t);
}
