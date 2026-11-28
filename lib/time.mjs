const OFFSET_SUFFIX = /(?:Z|\+[0-9]{2}:[0-9]{2}|-[0-9]{2}:[0-9]{2})$/;
const WALL_CLOCK = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/;

/** 解析带偏移的时刻；不带偏移的字符串按 UTC 解释。 */
export function parseInstant(value) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError('时间必须是 ISO 8601 字符串：' + String(value));
  }
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) {
    throw new TypeError('无法解析时间：' + value);
  }
  return ms;
}

/**
 * 解析某时区的本地墙钟时间。带 Z 或 ±hh:mm 的字符串直接解析；
 * 不带偏移时必须给出 IANA 时区，否则无法知道申报的是哪个当地时刻。
 */
export function parseZoned(value, zone) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError('时间必须是 ISO 8601 字符串：' + String(value));
  }
  if (OFFSET_SUFFIX.test(value)) {
    return parseInstant(value);
  }

  const match = WALL_CLOCK.exec(value);
  if (!match) {
    throw new TypeError('无法解析本地时间：' + value);
  }
  if (!zone) {
    throw new TypeError('本地时间缺少时区：' + value);
  }

  const [, year, month, day, hour, minute, second = '0'] = match;
  const wall = Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second)
  );

  // 先猜 UTC，再按该时区的墙钟差修正一次；跨 DST 边界时再做一次。
  let guess = wall;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const parts = zoneParts(guess, zone);
    const local = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
    const correction = wall - local;
    if (correction === 0) {
      return guess;
    }
    guess += correction;
  }

  const parts = zoneParts(guess, zone);
  if (parts.year !== Number(year) || parts.month !== Number(month) || parts.day !== Number(day) ||
      parts.hour !== Number(hour) || parts.minute !== Number(minute)) {
    throw new TypeError('该时区不存在这个本地时刻：' + value + ' @ ' + zone);
  }
  return guess;
}

/**
 * 按记录字段取时间：fromAt ?? from，until ?? to；结束按半开区间。
 */
export function recordWindow(record) {
  const from = record.fromAt ?? record.from;
  const until = record.until ?? record.to;
  if (!from || !until) {
    throw new TypeError('记录缺少时间区间：' + (record.id ?? ''));
  }
  const start = parseInstant(from);
  const end = parseInstant(until);
  if (start >= end) {
    throw new TypeError('记录的结束时间须晚于开始时间：' + (record.id ?? ''));
  }
  return { start, end };
}

export function overlaps(left, right) {
  return left.start < right.end && right.start < left.end;
}

export function intersect(windows) {
  if (windows.length === 0) return null;
  let start = -Infinity;
  let end = Infinity;
  for (const window of windows) {
    start = Math.max(start, window.start);
    end = Math.min(end, window.end);
  }
  return start < end ? { start, end } : null;
}

export function minutesBetween(start, end) {
  return (end - start) / 60000;
}

export function addMinutes(instant, minutes) {
  return instant + minutes * 60000;
}

export function formatInZone(instant, zone) {
  const parts = zoneParts(instant, zone);
  const offset = offsetLabel(instant, zone);
  return [
    pad(parts.year, 4), '-', pad(parts.month), '-', pad(parts.day), 'T',
    pad(parts.hour), ':', pad(parts.minute), ':', pad(parts.second), offset
  ].join('');
}

export function offsetLabel(instant, zone) {
  const text = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    timeZoneName: 'longOffset'
  }).formatToParts(new Date(instant)).find((part) => part.type === 'timeZoneName')?.value ?? 'GMT';
  const match = /GMT([+-])[0-9]{2}:[0-9]{2}/.exec(text);
  return match ? text.slice(3) : '+00:00';
}

export function localWindow(window, zone) {
  return {
    zone,
    start: formatInZone(window.start, zone),
    end: formatInZone(window.end, zone)
  };
}

function zoneParts(instant, zone) {
  let parts;
  try {
    parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23'
    }).formatToParts(new Date(instant));
  } catch (error) {
    throw new TypeError('未知时区：' + zone, { cause: error });
  }
  const pick = (type) => Number(parts.find((part) => part.type === type)?.value ?? 0);
  return {
    year: pick('year'),
    month: pick('month'),
    day: pick('day'),
    hour: pick('hour'),
    minute: pick('minute'),
    second: pick('second')
  };
}

function pad(value, width = 2) {
  return String(value).padStart(width, '0');
}
