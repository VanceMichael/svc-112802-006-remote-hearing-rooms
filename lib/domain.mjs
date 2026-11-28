import { readRecords } from './records.mjs';
import {
  parseInstant,
  parseZoned,
  recordWindow,
  overlaps,
  intersect,
  minutesBetween,
  addMinutes,
  formatInZone,
  localWindow
} from './time.mjs';

export class DomainError extends Error {
  constructor(message, code = 'DOMAIN_ERROR', status = 409, details = null) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

const ACTIONS = new Map([
  ['开启', 'open'],
  ['open', 'open'],
  ['关闭', 'close'],
  ['close', 'close'],
  ['现场片段已结束', 'ended'],
  ['ended', 'ended'],
  ['重开', 'reopen'],
  ['reopen', 'reopen'],
  ['需要续排', 'continuation'],
  ['continuation', 'continuation'],
  ['预约待复核', 'pending-review'],
  ['pending-review', 'pending-review']
]);

const OPEN_STATUSES = new Set(['scheduled', 'active']);
const LIVE_STATUSES = new Set(['scheduled', 'active']);

export function createState(sources = {}) {
  const connections = clone(sources.connections ?? sources.connection ?? []);
  const interpreterSource = clone(sources.interpreters ?? []);
  // 来源资料用 fromAt/until 表达在岗区间；内部记录沿用 from/until 命名。
  const interpreters = interpreterSource.map((interpreter) => ({
    ...interpreter,
    from: interpreter.from ?? interpreter.fromAt,
    to: interpreter.to ?? interpreter.until
  }));
  const state = {
    hearings: clone(sources.hearings ?? []),
    interpreters,
    items: clone(sources.items ?? []),
    connections,
    agenda: clone(sources.agenda ?? {}),
    contacts: clone(sources.contacts ?? {}),
    bookings: clone(sources.bookings ?? []),
    proposals: clone(sources.proposals ?? []),
    receipts: clone(sources.receipts ?? []),
    inspections: clone(sources.inspections ?? []),
    deliveries: clone(sources.deliveries ?? []),
    sessions: clone(sources.sessions ?? []),
    handovers: clone(sources.handovers ?? []),
    roomEvents: clone(sources.roomEvents ?? []),
    transfers: clone(sources.transfers ?? []),
    completed: clone(sources.completed ?? []),
    cancelled: clone(sources.cancelled ?? []),
    seq: Number(sources.seq ?? 0),
    nowAt: sources.nowAt ?? null
  };
  if (state.roomEvents.length > 0) {
    state.roomEvents = state.roomEvents
      .map((event, index) => normaliseRoomEvent(event, index))
      .filter((event) => event.action);
  } else if (connections.length > 0) {
    importConnectionEvents(state, connections);
  }
  state.seq = Math.max(
    state.seq,
    ...state.roomEvents.map((event) => Number(event.seq ?? 0) + 1),
    state.bookings.length,
    state.proposals.length,
    state.receipts.length,
    state.deliveries.length
  );
  return state;
}

/**
 * 从来源资料组装状态。视频方回执按到达顺序（seq）重放进房间账本，
 * 这样 CO-1/CO-2 这类“开启—关闭”回执有明确的应用结果。
 */
export async function loadState() {
  const [hearings, interpreters, items, connections] = await Promise.all([
    readRecords('hearing'),
    readRecords('interpreter'),
    readRecords('item'),
    readRecords('connection')
  ]);
  const state = createState({ hearings, interpreters, items, connections });
  return state;
}

export function importConnectionEvents(state, records) {
  const ordered = [...records].sort((left, right) => Number(left.seq ?? 0) - Number(right.seq ?? 0));
  for (const record of ordered) {
    const result = applyRoomEvent(state, record);
    // 来源资料里的编号是跨来源的存证，保留原值。
    if (record.id) result.event.id = record.id;
  }
}

export function nextId(state, prefix) {
  state.seq += 1;
  return prefix + '-' + state.seq;
}

export function currentInstant(state) {
  if (typeof state.nowAt === 'function') return state.nowAt();
  if (state.nowAt !== null && state.nowAt !== undefined) return parseInstant(state.nowAt);
  return Date.now();
}

export function sidesOf(hearing) {
  return Object.keys(hearing?.sideTimes ?? {});
}

export function oppositeSides(hearing, side) {
  return sidesOf(hearing).filter((candidate) => candidate !== side);
}

function segmentKey(hearingId, segment) {
  return hearingId + '::' + segment;
}

export function isSegmentCompleted(state, hearingId, segment) {
  return state.completed.includes(segmentKey(hearingId, segment));
}

export function isSegmentCancelled(state, hearingId, segment) {
  return state.cancelled.includes(segmentKey(hearingId, segment));
}

function markCompleted(state, hearingId, segment) {
  const key = segmentKey(hearingId, segment);
  if (!state.completed.includes(key)) state.completed.push(key);
}

function markCancelled(state, hearingId, segment) {
  const key = segmentKey(hearingId, segment);
  if (!state.cancelled.includes(key)) state.cancelled.push(key);
}

export function findHearing(state, hearingId) {
  const hearing = state.hearings.find((candidate) => candidate.id === hearingId);
  if (!hearing) throw new DomainError('没有此庭审：' + hearingId, 'HEARING_NOT_FOUND', 404);
  return hearing;
}

export function findInterpreter(state, interpreterId) {
  const interpreter = state.interpreters.find((candidate) => candidate.id === interpreterId);
  if (!interpreter) throw new DomainError('没有此口译：' + interpreterId, 'INTERPRETER_NOT_FOUND', 404);
  return interpreter;
}

export function agendaConfig(state, hearingId, segment) {
  const hearing = findHearing(state, hearingId);
  if (!(hearing.segments ?? []).includes(segment)) {
    throw new DomainError('此庭审没有该议程：' + hearingId + '/' + segment, 'SEGMENT_NOT_FOUND', 404);
  }
  const override = state.agenda[hearingId + ':' + segment] ?? {};
  const defaults = {
    requiredPeople: sidesOf(hearing),
    languages: hearing.languages?.[segment] ?? [],
    minutes: hearing.minutes?.[segment] ?? null,
    after: [],
    kind: 'joint',
    privateSide: null,
    room: null
  };
  const config = { ...defaults, ...clone(override), hearing, segment };
  // 单独询问默认只需要该方在场；共同议程才需要两侧同时在场。
  if (config.kind === 'private' && config.privateSide && override.requiredPeople === undefined) {
    config.requiredPeople = [config.privateSide];
  }
  return config;
}

/**
 * 某方按本时区申报的可用区间。带 Z 的申报是绝对时刻；
 * 不带偏移的申报必须借 zones 里的时区解析成当地时刻。
 */
export function sideWindow(state, hearing, side) {
  const submitted = hearing.sideTimes?.[side];
  if (!submitted) throw new DomainError('该方没有申报可用时间：' + side, 'SIDE_TIME_MISSING', 400);
  const zone = hearing.zones?.[side] ?? state.contacts?.[side]?.zone ?? null;
  const values = Array.isArray(submitted) ? submitted : [submitted.from, submitted.until];
  const from = values[0];
  const until = values[1];
  if (!from || !until) throw new DomainError('该方申报的区间不完整：' + side, 'SIDE_TIME_INVALID', 400);
  const start = parseZoned(from, zone);
  const end = parseZoned(until, zone);
  if (start >= end) throw new DomainError('该方可用区间结束须晚于开始：' + side, 'SIDE_TIME_INVALID', 400);
  return { start, end, zone: zone ?? 'UTC' };
}
/**
 * 全体必需成员的真实交集。只有申报过可用时间的当事方参与计算；
 * 秘书处约定的非当事方成员（例如书记员、证人）由会务另行确认在场，
 * 但会在结果中列出，避免把“未申报”误当成“有空”。
 */
export function commonAvailability(state, hearingId, { requiredPeople = null } = {}) {
  const hearing = findHearing(state, hearingId);
  const sides = sidesOf(hearing);
  if (sides.length < 2) {
    throw new DomainError('议程至少需要两方申报可出席时间：' + hearingId, 'SIDES_MISSING', 400);
  }
  const people = requiredPeople ?? sides;
  const windows = [];
  const bySide = {};
  const undeclaredRequired = [];
  for (const side of sides) {
    const window = sideWindow(state, hearing, side);
    const zone = window.zone;
    bySide[side] = {
      zone,
      start: formatInZone(window.start, zone),
      end: formatInZone(window.end, zone),
      required: people.includes(side)
    };
    if (people.includes(side)) windows.push({ start: window.start, end: window.end, side });
  }
  for (const person of people) {
    if (!sides.includes(person)) undeclaredRequired.push(person);
  }
  if (windows.length < 1) {
    throw new DomainError('没有已申报时间的共同必需成员：' + hearingId, 'PEOPLE_INSUFFICIENT', 400);
  }
  const common = intersect(windows);
  if (!common) {
    return {
      hearingId,
      ok: false,
      reason: '必需成员的可出席时间没有交集',
      start: null,
      end: null,
      bySide,
      commonBySide: null,
      undeclaredRequired
    };
  }
  const commonBySide = {};
  for (const side of sides) {
    const zone = bySide[side].zone;
    commonBySide[side] = {
      zone,
      start: formatInZone(common.start, zone),
      end: formatInZone(common.end, zone)
    };
  }
  return {
    hearingId,
    ok: true,
    start: new Date(common.start).toISOString(),
    end: new Date(common.end).toISOString(),
    minutes: minutesBetween(common.start, common.end),
    bySide,
    commonBySide,
    undeclaredRequired
  };
}

export function interpreterWindow(interpreter) {
  return recordWindow(interpreter);
}

export function interpreterCovers(interpreter, languages) {
  // 议程未申报语言对时不据此排除口译；申报了则须全部覆盖。
  if (!languages || languages.length === 0) return true;
  return languages.every((language) => (interpreter.languages ?? []).includes(language));
}

/**
 * 私密会商审查：separation 中是该口译已经参加过的当事方；
 * 因此他不能进入这些当事方“对方”的单独询问，但仍可做共同议程。
 */
export function privateConflict(interpreter, hearing, privateSide) {
  if (!privateSide) return false;
  const sides = sidesOf(hearing);
  return (interpreter.separation ?? []).some(
    (attendedSide) => sides.includes(attendedSide) && attendedSide !== privateSide
  );
}

export function interpreterStatus(state, interpreterId, { hearingId, segment, kind = 'joint', privateSide = null, start, end, excludeBookingId = null }) {
  const interpreter = findInterpreter(state, interpreterId);
  const hearing = findHearing(state, hearingId);
  const config = agendaConfig(state, hearingId, segment);
  const reasons = [];

  if (!interpreterCovers(interpreter, config.languages)) {
    reasons.push({ code: 'LANGUAGE', message: '口译不具备该议程要求的语言对' });
  }
  const available = interpreterWindow(interpreter);
  if (start !== undefined && end !== undefined && (start < available.start || end > available.end)) {
    reasons.push({ code: 'AVAILABILITY', message: '口译在此时段不在岗' });
  }
  if (kind === 'private' && privateConflict(interpreter, hearing, privateSide)) {
    reasons.push({ code: 'SEPARATION', message: '口译参加过对方私密会商，不能进入本单独询问' });
  }
  // 冲突既看来源资料里的在岗区间，也看已经排定的时段，
  // 这样同一口译不会在重叠区间承担两场。
  for (const booking of state.bookings) {
    if (booking.id === excludeBookingId) continue;
    if (booking.interpreterId !== interpreterId) continue;
    if (!LIVE_STATUSES.has(booking.status)) continue;
    const bookingWindow = { start: booking.start, end: booking.end };
    if (start !== undefined && end !== undefined) {
      if (overlaps({ start, end }, bookingWindow)) {
        reasons.push({ code: 'OVERLAP', message: '口译已在重叠区间承担另一议程', bookingId: booking.id });
      }
    }
  }
  // 来源资料中的 separation 之外，已登记的私密会商记录同样排除。
  if (kind === 'private' && privateSide) {
    const attended = state.sessions.filter(
      (session) => session.kind === 'private' && session.privateSide && session.privateSide !== privateSide &&
        session.interpreterId === interpreterId
    );
    if (attended.length > 0 && !reasons.some((reason) => reason.code === 'SEPARATION')) {
      reasons.push({ code: 'SEPARATION', message: '口译参加过对方私密会商，不能进入本单独询问' });
    }
  }
  return { interpreter, ok: reasons.length === 0, reasons };
}

function roomKey(link, room) {
  return String(link) + '/' + String(room);
}

export function roomKeyOf(link, room) {
  return roomKey(link, room);
}

function normaliseRoomEvent(event, index) {
  const action = ACTIONS.get(event.action ?? event.event);
  const link = event.link ?? event.host ?? null;
  const at = event.at ?? event.sentAt ?? event.receivedAt ?? null;
  const parsedAt = at ? parseInstant(at) : null;
  return {
    id: event.id ?? 'EV-' + (index + 1),
    link,
    room: event.room ?? null,
    hearing: event.hearing ?? event.hearingId ?? null,
    segment: event.segment ?? null,
    action,
    at: parsedAt,
    atText: at,
    seq: Number(event.seq ?? index),
    note: event.note ?? null,
    result: event.result ?? (event.historicalOnly === true ? 'historical' : 'applied'),
    reason: event.reason ?? null,
    historicalOnly: event.historicalOnly === true
  };
}

export function parseRoomEvent(event) {
  const normalised = normaliseRoomEvent(event, 0);
  if (!normalised.action) {
    throw new DomainError('未知会务事件：' + String(event.action ?? event.event), 'ROOM_EVENT_INVALID', 400);
  }
  if (!normalised.link || !normalised.room) {
    throw new DomainError('会务事件缺少联络点或房间编号', 'ROOM_EVENT_INVALID', 400);
  }
  if (!normalised.hearing || !normalised.segment) {
    throw new DomainError('会务事件缺少庭审或议程', 'ROOM_EVENT_INVALID', 400);
  }
  return normalised;
}

function filterRoomEvents(state, link, room) {
  return state.roomEvents
    .filter((event) => event.link === link && event.room === room)
    .sort((left, right) => left.seq - right.seq);
}

function appliedCurrent(events) {
  let current = null;
  for (const event of events) {
    if (event.result === 'rejected' || event.result === 'historical') continue;
    if (event.action === 'open' || event.action === 'reopen') {
      current = event;
    } else if (event.action === 'close') {
      current = null;
    }
  }
  return current;
}

/**
 * 房间账本按联络点 + 房间编号为键；同一房间号在不同联络点互不相干。
 */
export function roomLedger(state, link, room) {
  const events = filterRoomEvents(state, link, room);
  const current = appliedCurrent(events);
  const openedCount = events.filter((event) => event.result !== 'rejected' && event.result !== 'historical' &&
    (event.action === 'open' || event.action === 'reopen')).length;
  const closedCount = events.filter((event) => event.result !== 'rejected' && event.result !== 'historical' &&
    event.action === 'close').length;
  return {
    key: roomKey(link, room),
    link,
    room,
    current: current ? { eventId: current.id, hearing: current.hearing, segment: current.segment } : null,
    openedCount,
    closedCount,
    unfinished: current !== null,
    history: events.map((event) => ({
      eventId: event.id,
      action: event.action,
      hearing: event.hearing,
      segment: event.segment,
      result: event.result,
      reason: event.reason,
      historicalOnly: event.historicalOnly
    }))
  };
}

function transferFor(state, hearing, segment) {
  return [...state.transfers].reverse().find(
    (transfer) => transfer.hearingId === hearing && transfer.segment === segment
  ) ?? null;
}

/**
 * 会务事件先校验再写入；即使拒绝或只作历史保留，事件本身也留在账本中，
 * 便于秘书处回查“晚送的旧开场确认”确曾到达。
 */
export function applyRoomEvent(state, rawEvent) {
  const event = parseRoomEvent(rawEvent);
  event.seq = state.seq;
  state.seq += 1;
  if (!event.id) event.id = 'EV-' + event.seq;
  const ledger = roomLedger(state, event.link, event.room);
  const current = ledger.current
    ? state.roomEvents.find((candidate) => candidate.id === ledger.current.eventId)
    : null;

  const reject = (code, reason) => {
    event.result = 'rejected';
    event.reason = reason;
    event.code = code;
    state.roomEvents.push(event);
    return { accepted: false, result: 'rejected', code, reason, event, ledger: roomLedger(state, event.link, event.room) };
  };
  const accept = () => {
    event.result = 'applied';
    state.roomEvents.push(event);
    return { accepted: true, result: 'applied', reason: null, event, ledger: roomLedger(state, event.link, event.room) };
  };
  const historical = (reason) => {
    event.result = 'historical';
    event.historicalOnly = true;
    event.reason = reason;
    state.roomEvents.push(event);
    return { accepted: true, result: 'historical', reason, event, ledger: roomLedger(state, event.link, event.room) };
  };

  if (event.action === 'pending-review') {
    return historical('预约待复核线索只保留，不占用房间');
  }

  if (event.action === 'open' || event.action === 'reopen') {
    if (isSegmentCompleted(state, event.hearing, event.segment)) {
      return reject('SEGMENT_COMPLETED', '该片段已记录完成，不能重新开场');
    }
  }

  if (event.action === 'open') {
    // 已由候补时段转移到新联络点的议程，旧房无论何时补送开场确认，
    // 都不能把议程和对应证物带回旧房；事件只保留为历史记录。
    const transfer = transferFor(state, event.hearing, event.segment);
    if (transfer && transfer.fromLink === event.link && transfer.fromRoom === event.room) {
      return historical('已转移议程的旧开场确认，只保留为历史记录，不重新占用旧房');
    }
    if (current) {
      if (current.hearing === event.hearing && current.segment === event.segment) {
        return reject('ALREADY_OPEN', '该议程已在此房间开启');
      }
      return reject('ROOM_IN_USE', '共用房间尚未由原主持方证实关闭');
    }
    return accept();
  }

  if (event.action === 'reopen') {
    if (current && current.hearing !== event.hearing) {
      return reject('ROOM_IN_USE', '共用房间尚未由原主持方证实关闭');
    }
    if (current && current.segment !== event.segment) {
      return reject('ROOM_IN_USE', '共用房间尚未由原主持方证实关闭');
    }
    return accept();
  }

  if (event.action === 'close') {
    if (!current) return reject('NOT_OPEN', '该房间没有待关闭的开启记录');
    if (current.hearing !== event.hearing || current.segment !== event.segment) {
      return reject('NOT_HOST', '只有原主持方可以证实关闭本议程');
    }
    const session = findActiveSession(state, event.hearing, event.segment, event.link, event.room);
    if (session) session.status = 'closed';
    return accept();
  }

  if (event.action === 'ended') {
    if (!current) return reject('NOT_OPEN', '该议程未在该房间开启');
    if (current.hearing !== event.hearing || current.segment !== event.segment) {
      return reject('NOT_HOST', '只有原主持方可以报告本议程结束');
    }
    markCompleted(state, event.hearing, event.segment);
    const session = findActiveSession(state, event.hearing, event.segment, event.link, event.room);
    if (session) session.status = 'completed';
    return accept();
  }

  if (event.action === 'continuation') {
    if (!current) return reject('NOT_OPEN', '该议程未在该房间开启，不能申请续排');
    if (current.hearing !== event.hearing || current.segment !== event.segment) {
      return reject('NOT_HOST', '只有原主持方可以为本议程申请续排');
    }
    return accept();
  }

  return reject('ROOM_EVENT_INVALID', '未知会务事件');
}

function availableBooking(state, hearingId, segment) {
  return state.bookings
    .filter((booking) => booking.hearingId === hearingId && booking.segment === segment && OPEN_STATUSES.has(booking.status))
    .sort((left, right) => right.seq - left.seq)[0] ?? null;
}

function findActiveSession(state, hearingId, segment, link, room) {
  return state.sessions.find(
    (session) => session.status === 'active' && session.hearingId === hearingId &&
      session.segment === segment && session.room?.link === link && session.room?.room === room
  ) ?? null;
}

/**
 * 预约：在必需成员的真实交集内取时长，锁定口译和房间。
 * 先后条件在此检查已排时段，并在开场时再次检查前置议程确已完成。
 */
export function bookSegment(state, input) {
  const { hearingId, segment } = input;
  const hearing = findHearing(state, hearingId);
  const config = agendaConfig(state, hearingId, segment);
  if (isSegmentCancelled(state, hearingId, segment)) {
    throw new DomainError('议程已取消：' + hearingId + '/' + segment, 'SEGMENT_CANCELLED');
  }
  if (isSegmentCompleted(state, hearingId, segment)) {
    throw new DomainError('片段已完成，不能重新开场：' + hearingId + '/' + segment, 'SEGMENT_COMPLETED');
  }
  if (!input.interpreterId) throw new DomainError('预约须锁定口译', 'INTERPRETER_REQUIRED', 400);
  if (!input.link || !input.room) throw new DomainError('预约须锁定远程房间', 'ROOM_REQUIRED', 400);

  // 同一议程已在其它房间进行时，不能再开新房；必须先由原主持方证实关闭旧房。
  const alreadyActive = state.bookings.find(
    (booking) => booking.hearingId === hearingId && booking.segment === segment && booking.status === 'active'
  );
  if (input.ignoreBookingId && alreadyActive?.id === input.ignoreBookingId) {
    // 候补时段替换的正是这条尚未开始的旧时段，不视为“已开场”。
  } else if (alreadyActive) {
    throw new DomainError('本议程已经开场，未终止前不能另约新房', 'SEGMENT_ACTIVE', 409, { bookingId: alreadyActive.id });
  }

  const kind = input.kind ?? config.kind ?? 'joint';
  const privateSide = input.privateSide ?? config.privateSide ?? null;
  const requiredPeople = clone(input.requiredPeople ?? config.requiredPeople);
  if (kind === 'private') {
    const party = privateSide ?? input.privateSide;
    if (!party) throw new DomainError('单独询问须指明当事方', 'PRIVATE_SIDE_REQUIRED', 400);
    if (!requiredPeople.includes(party)) requiredPeople.push(party);
  }
  const minutes = input.minutes ?? config.minutes;
  if (!minutes || minutes <= 0) throw new DomainError('议程缺少有效时长：' + segment, 'MINUTES_INVALID', 400);

  const availability = commonAvailability(state, hearingId, { requiredPeople });
  if (!availability.ok) throw new DomainError(availability.reason, 'NO_COMMON_AVAILABILITY');

  // 未指定开始时刻时，取共同交集与口译在岗区间的最早可用起点，
  // 而不是盲目从交集起点开始。
  const onDuty = interpreterWindow(findInterpreter(state, input.interpreterId));
  const earliest = input.start === undefined
    ? Math.max(parseInstant(availability.start), onDuty.start)
    : parseInstant(availability.start);
  if (input.start === undefined &&
      earliest >= Math.min(parseInstant(availability.end), onDuty.end)) {
    throw new DomainError('口译在共同可出席区间内没有足够的在岗时间', 'INTERPRETER_UNAVAILABLE');
  }

  const zone = input.zone ?? hearing.zones?.[privateSide ?? requiredPeople[0]] ?? null;
  const start = input.start ? parseZoned(input.start, zone) : earliest;
  const end = input.end ? parseZoned(input.end, zone) : addMinutes(start, minutes);
  if (start >= end) throw new DomainError('预约结束须晚于开始', 'BOOKING_WINDOW_INVALID', 400);
  if (minutesBetween(start, end) < minutes) {
    throw new DomainError('预约不足议程所需时长', 'BOOKING_TOO_SHORT', 400);
  }
  if (start < parseInstant(availability.start) || end > parseInstant(availability.end)) {
    throw new DomainError('预约超出必需成员的共同可出席区间', 'OUTSIDE_AVAILABILITY');
  }

  for (const person of requiredPeople) {
    if (!sidesOf(hearing).includes(person)) continue;
    const side = sideWindow(state, hearing, person);
    if (start < side.start || end > side.end) {
      throw new DomainError('必需成员在此时段不可出席：' + person, 'PERSON_UNAVAILABLE');
    }
  }

  for (const after of config.after ?? []) {
    const prerequisite = availableBooking(state, hearingId, after);
    if (prerequisite && prerequisite.end > start) {
      throw new DomainError('预约违反议程先后条件：' + after + ' 尚未结束', 'PRECEDENCE');
    }
  }

  const interpreter = interpreterStatus(state, input.interpreterId, {
    hearingId, segment, kind, privateSide, start, end, excludeBookingId: input.ignoreBookingId ?? null
  });
  if (!interpreter.ok) {
    throw new DomainError(interpreter.reasons[0].message, interpreter.reasons[0].code, 409, interpreter.reasons);
  }

  const key = roomKey(input.link, input.room);
  const ledger = roomLedger(state, input.link, input.room);
  if (ledger.current) {
    throw new DomainError('房间仍由原议程占用：' + key, 'ROOM_IN_USE');
  }
  for (const booking of state.bookings) {
    if (booking.status !== 'active' && booking.status !== 'scheduled') continue;
    if (booking.room?.link !== input.link || booking.room?.room !== input.room) continue;
    if (overlaps({ start, end }, { start: booking.start, end: booking.end })) {
      throw new DomainError('房间在重叠区间已被另一议程预约：' + key, 'ROOM_IN_USE', 409, { bookingId: booking.id });
    }
  }

  const booking = {
    id: nextId(state, 'BK'),
    seq: state.seq,
    hearingId,
    caseId: hearing.caseId ?? null,
    segment,
    kind,
    privateSide,
    requiredPeople: clone(requiredPeople),
    interpreterId: input.interpreterId,
    room: { link: input.link, room: input.room },
    start,
    end,
    startText: new Date(start).toISOString(),
    endText: new Date(end).toISOString(),
    createdAt: currentInstant(state),
    status: 'scheduled',
    evidenceVersion: null
  };
  state.bookings.push(booking);
  return booking;
}

/**
 * 取消某议程：只释放尚未开始的本议程时段；已经开始的其它议程、
 * 以及仍在岗的口译都不因此释放。
 */
export function cancelSegment(state, hearingId, segment) {
  findHearing(state, hearingId);
  agendaConfig(state, hearingId, segment);
  if (isSegmentCompleted(state, hearingId, segment)) {
    throw new DomainError('片段已完成，不能按取消处理', 'SEGMENT_COMPLETED');
  }
  markCancelled(state, hearingId, segment);

  const now = currentInstant(state);
  const releasedBookings = [];
  const retainedBookings = [];
  for (const booking of state.bookings) {
    if (booking.hearingId !== hearingId || booking.segment !== segment) continue;
    if (booking.status === 'scheduled' && booking.start > now) {
      booking.status = 'released';
      booking.releasedAt = now;
      releasedBookings.push(booking.id);
    } else {
      retainedBookings.push(booking.id);
    }
  }
  for (const proposal of state.proposals) {
    if (proposal.hearingId === hearingId && proposal.segment === segment && proposal.status === 'candidate') {
      proposal.status = 'cancelled';
    }
  }

  const interpretersOnDuty = [...new Set(
    state.bookings
      .filter((booking) => booking.status === 'active' || (booking.status === 'scheduled' && booking.start <= now))
      .map((booking) => booking.interpreterId)
  )];
  const untouchedBookings = state.bookings
    .filter((booking) => booking.hearingId !== hearingId || booking.segment !== segment)
    .filter((booking) => COMPLETED_OR_LIVE(booking))
    .map((booking) => booking.id);
  return { hearingId, segment, releasedBookings, retainedBookings, interpretersOnDuty, untouchedBookings };
}

function COMPLETED_OR_LIVE(booking) {
  return booking.status === 'active' || booking.status === 'scheduled' || booking.status === 'completed';
}

/**
 * 新时段先作为候选；未开始的旧时段继续保留，直到必需人员和新会务方
 * 都明确接受后才被替代。
 */
export function proposeAlternative(state, input) {
  const { hearingId, segment } = input;
  const held = findHearing(state, hearingId);
  const config = agendaConfig(state, hearingId, segment);
  if (isSegmentCancelled(state, hearingId, segment)) throw new DomainError('议程已取消', 'SEGMENT_CANCELLED');
  if (isSegmentCompleted(state, hearingId, segment)) throw new DomainError('片段已完成，不能换场', 'SEGMENT_COMPLETED');
  if (!input.link || !input.room) throw new DomainError('候补时段须指明新联络点房间', 'ROOM_REQUIRED', 400);

  const oldBooking = input.bookingId
    ? state.bookings.find((booking) => booking.id === input.bookingId)
    : availableBooking(state, hearingId, segment);
  if (oldBooking && (oldBooking.status === 'active' || oldBooking.status === 'completed')) {
    throw new DomainError('旧时段已经开始，不能由候补时段替代', 'SLOT_STARTED');
  }
  if (oldBooking && oldBooking.start <= currentInstant(state)) {
    throw new DomainError('旧时段已到开始时刻，不能再按未开始处理', 'SLOT_STARTED');
  }
  // 等待改场期间，旧房若仍开放，议程仍按原安排控制，不进入替代流程。
  if (oldBooking && oldBooking.room && roomLedger(state, oldBooking.room.link, oldBooking.room.room).current) {
    throw new DomainError('旧房仍开放，议程仍按原安排控制，不能替代未开始的旧时段', 'PRIOR_ROOM_OPEN');
  }

  const requiredPeople = clone(input.requiredPeople ?? config.requiredPeople ?? sidesOf(held));
  const minutes = input.minutes ?? config.minutes;
  if (!minutes || minutes <= 0) throw new DomainError('议程缺少有效时长', 'MINUTES_INVALID', 400);
  // 候补时段必须能与正在使用的口译在岗区间对齐；沿用旧预订的口译时尤其如此。
  const interpreterId = input.interpreterId ?? oldBooking?.interpreterId ?? null;
  const zone = input.zone ?? held.zones?.[input.privateSide ?? requiredPeople[0]] ?? null;
  const start = parseZoned(input.start, zone);
  const end = input.end ? parseZoned(input.end, zone) : addMinutes(start, minutes);
  if (start >= end || minutesBetween(start, end) < minutes) {
    throw new DomainError('候补时段不足议程所需时长', 'BOOKING_TOO_SHORT', 400);
  }

  const availability = commonAvailability(state, hearingId, { requiredPeople });
  if (!availability.ok) throw new DomainError(availability.reason, 'NO_COMMON_AVAILABILITY');
  if (start < parseInstant(availability.start) || end > parseInstant(availability.end)) {
    throw new DomainError('候补时段超出必需成员的共同可出席区间', 'OUTSIDE_AVAILABILITY');
  }

  if (interpreterId) {
    const status = interpreterStatus(state, interpreterId, {
      hearingId, segment, kind: input.kind ?? config.kind, privateSide: input.privateSide ?? config.privateSide,
      start, end, excludeBookingId: oldBooking?.id ?? null
    });
    if (!status.ok) {
      throw new DomainError(status.reasons[0].message, status.reasons[0].code, 409, status.reasons);
    }
  }

  const targetLedger = roomLedger(state, input.link, input.room);
  if (targetLedger.current) {
    throw new DomainError('新联络点房间仍被占用：' + roomKey(input.link, input.room), 'ROOM_IN_USE');
  }

  const proposal = {
    id: nextId(state, 'PR'),
    hearingId,
    segment,
    oldBookingId: oldBooking?.id ?? null,
    interpreterId,
    requiredPeople,
    roomLink: input.link,
    room: { link: input.link, room: input.room },
    kind: input.kind ?? config.kind ?? 'joint',
    privateSide: input.privateSide ?? config.privateSide ?? null,
    start,
    end,
    startText: new Date(start).toISOString(),
    endText: new Date(end).toISOString(),
    status: 'candidate',
    accepts: [],
    createdAt: currentInstant(state),
    activatedBookingId: null,
    reason: null
  };
  state.proposals.push(proposal);
  return ProposalView(state, proposal);
}

function ProposalView(state, proposal) {
  const needed = [...new Set([...proposal.requiredPeople, proposal.roomLink])];
  return {
    ...clone(proposal),
    needed,
    acceptedBy: clone(proposal.accepts.map((accept) => accept.by)),
    waitingFor: needed.filter((person) => !proposal.accepts.some((accept) => accept.by === person))
  };
}

/**
 * 记录明确接受。必需人员和新会务方（新联络点）都接受后，才替代未开始的旧时段。
 */
export function acceptProposal(state, proposalId, input = {}) {
  const proposal = state.proposals.find((candidate) => candidate.id === proposalId);
  if (!proposal) throw new DomainError('没有此候补时段：' + proposalId, 'PROPOSAL_NOT_FOUND', 404);
  if (proposal.status !== 'candidate') {
    throw new DomainError('候补时段已不可接受：' + proposal.status, 'PROPOSAL_CLOSED');
  }
  const by = input.by ?? input.person ?? input.link;
  if (!by) throw new DomainError('接受须指明人员或会务方', 'ACCEPT_BY_REQUIRED', 400);
  const needed = [...new Set([...proposal.requiredPeople, proposal.roomLink])];
  if (!needed.includes(by)) {
    throw new DomainError('该人员或会务方不是本候补时段的必需接受方：' + by, 'NOT_REQUIRED_ACCEPTOR', 403);
  }

  const decision = input.decision ?? '接受';
  if (decision === '拒绝') {
    proposal.status = 'rejected';
    proposal.reason = '必需人员或新会务方拒绝候补时段';
    proposal.accepts.push({ by, decision, at: currentInstant(state) });
    return ProposalView(state, proposal);
  }
  if (decision !== '接受') throw new DomainError('决定只能是接受或拒绝', 'DECISION_INVALID', 400);

  if (!proposal.accepts.some((accept) => accept.by === by)) {
    proposal.accepts.push({ by, decision, at: currentInstant(state), role: input.role ?? null });
  }
  const ready = needed.every((person) => proposal.accepts.some((accept) => accept.by === person));
  if (!ready) return ProposalView(state, proposal);

  const oldBooking = proposal.oldBookingId
    ? state.bookings.find((booking) => booking.id === proposal.oldBookingId)
    : null;
  if (oldBooking && (oldBooking.status === 'active' || oldBooking.status === 'completed' ||
      oldBooking.start <= currentInstant(state))) {
    proposal.status = 'blocked';
    proposal.reason = '旧时段已经开始，候补时段不能替代';
    return ProposalView(state, proposal);
  }
  if (oldBooking && oldBooking.room &&
      roomLedger(state, oldBooking.room.link, oldBooking.room.room).current) {
    proposal.status = 'blocked';
    proposal.reason = '旧房仍开放，议程仍按原安排控制，候补时段不能替代';
    return ProposalView(state, proposal);
  }

  let booking;
  let oldReleased = false;
  try {
    // 旧时段先置为已释放，口译与房间冲突检查才不会被它自己挡住；
    // 若新区间订不下来，再把旧时段恢复。
    if (oldBooking && oldBooking.status === 'scheduled') {
      oldBooking.status = 'released';
      oldReleased = true;
    }
    booking = bookSegment(state, {
      hearingId: proposal.hearingId,
      segment: proposal.segment,
      interpreterId: proposal.interpreterId,
      link: proposal.room.link,
      room: proposal.room.room,
      kind: proposal.kind,
      privateSide: proposal.privateSide,
      requiredPeople: proposal.requiredPeople,
      start: new Date(proposal.start).toISOString(),
      end: new Date(proposal.end).toISOString(),
      minutes: minutesBetween(proposal.start, proposal.end)
    });
  } catch (error) {
    if (oldReleased) {
      oldBooking.status = 'scheduled';
      delete oldBooking.releasedAt;
    }
    proposal.status = 'blocked';
    proposal.reason = error.message;
    return ProposalView(state, proposal);
  }

  if (oldBooking) {
    oldBooking.status = 'released';
    oldBooking.replacedBy = booking.id;
    oldBooking.releasedAt = currentInstant(state);
    state.transfers.push({
      hearingId: proposal.hearingId,
      segment: proposal.segment,
      fromLink: oldBooking.room.link,
      fromRoom: oldBooking.room.room,
      toLink: proposal.room.link,
      toRoom: proposal.room.room,
      at: currentInstant(state),
      bookingId: booking.id,
      replacementOf: oldBooking.id
    });
  }
  proposal.status = 'activated';
  proposal.activatedBookingId = booking.id;
  return ProposalView(state, proposal);
}

export function rejectProposal(state, proposalId, { by, reason = '拒绝' } = {}) {
  const proposal = state.proposals.find((candidate) => candidate.id === proposalId);
  if (!proposal) throw new DomainError('没有此候补时段：' + proposalId, 'PROPOSAL_NOT_FOUND', 404);
  if (proposal.status !== 'candidate') throw new DomainError('候补时段已关闭', 'PROPOSAL_CLOSED');
  proposal.status = 'rejected';
  proposal.reason = reason;
  if (by) proposal.accepts.push({ by, decision: '拒绝', at: currentInstant(state) });
  return ProposalView(state, proposal);
}

function itemVersion(item) {
  return Number(item.v ?? 0);
}

/**
 * v 是馆藏式上传版本。版本号是比较业务新旧的第一依据；
 * replaces 只作引用核对的辅助线索，防止旧件被误当成新件。
 */
export function supersedes(candidate, older) {
  if (!candidate || !older || candidate.id === older.id) return false;
  if (candidate.replaces === older.id) return true;
  return itemVersion(candidate) > itemVersion(older);
}

/**
 * 同一案件/议程/可读范围内的当前版本。显式 replaces 的旧件立即作废；
 * 没有 replaces 时按 v 取较大者。
 */
export function effectiveItems(state, { caseId, segment }) {
  const candidates = state.items.filter((item) => item.caseId === caseId && item.segment === segment);
  const alive = candidates.filter((item) => {
    const successor = candidates.find((other) => itemVersion(other) > itemVersion(item));
    if (!successor) return true;
    // 较新版本在同一可读范围内出现时，旧版本不再作为当前件发出；
    // replaces 明确指向本件时也视为已被取代。
    if (successor.replaces === item.id) return false;
    const sameScope = successor.scope ?? [];
    return !(sameScope.length && sameScope.every((person) => (item.scope ?? []).includes(person)));
  });
  const byScope = new Map();
  for (const item of alive) {
    const key = JSON.stringify(item.scope ?? []);
    const current = byScope.get(key);
    if (!current || itemVersion(item) > itemVersion(current)) byScope.set(key, item);
  }
  return [...byScope.values()];
}

function audienceFor(item, audience, sides) {
  if (audience === 'joint') {
    const scope = item.scope ?? [];
    return sides.length >= 2 && sides.every((side) => scope.includes(side));
  }
  return (item.scope ?? []).includes(audience);
}

/**
 * 按案件、议程和可读范围取件。只用于证人询问的原件没有覆盖两侧，
 * 因此不会进入双方共用的材料清单。
 */
export function availableItems(state, { caseId, segment, audience}) {
  const hearing = state.hearings.find((candidate) => candidate.caseId === caseId);
  const sides = hearing ? sidesOf(hearing) : [];
  return effectiveItems(state, { caseId, segment }).filter(
    (item) => audienceFor(item, audience, sides)
  );
}

export function currentItemVersions(state, { caseId, segment, audience }) {
  return availableItems(state, { caseId, segment, audience }).map((item) => ({
    itemId: item.id,
    version: itemVersion(item),
    scope: clone(item.scope ?? [])
  }));
}

export function recordReceipt(state, input) {
  const { party, caseId, segment, itemId } = input;
  if (!party || !caseId || !segment || !itemId) {
    throw new DomainError('回执须包含当事方、案件、议程和资料编号', 'RECEIPT_INVALID', 400);
  }
  const item = state.items.find((candidate) => candidate.id === itemId);
  if (!item) throw new DomainError('没有此资料：' + itemId, 'ITEM_NOT_FOUND', 404);
  const version = Number(input.version ?? item.v ?? 0);
  const entry = {
    id: nextId(state, 'RC'),
    party,
    caseId,
    segment,
    itemId,
    version,
    at: currentInstant(state),
    confirmed: input.confirmed !== false
  };
  state.receipts.push(entry);
  return entry;
}

/**
 * 原件曾在旧房合法查阅只保留为事实记录，不能替代新版本回执。
 */
export function recordInspection(state, input) {
  const { party, caseId, segment, itemId, room, at = null } = input;
  const item = state.items.find((candidate) => candidate.id === itemId);
  if (!item) throw new DomainError('没有此资料：' + itemId, 'ITEM_NOT_FOUND', 404);
  const entry = {
    id: nextId(state, 'IN'),
    party,
    caseId,
    segment,
    itemId,
    version: Number(input.version ?? item.v ?? 0),
    room: clone(room ?? null),
    at: at ? parseInstant(at) : currentInstant(state),
    lawful: input.lawful !== false
  };
  state.inspections.push(entry);
  return entry;
}

/**
 * 某一方就某议程是否就绪：必须有本议程当前版本的回执。
 * 旧房查阅记录只出现在 history，不改变就绪。
 */
export function partyReadiness(state, { party, caseId, segment }) {
  const required = availableItems(state, { caseId, segment, audience: party });
  const current = currentItemVersions(state, { caseId, segment, audience: party });
  const receipts = state.receipts.filter(
    (receipt) => receipt.party === party && receipt.caseId === caseId &&
      receipt.segment === segment && receipt.confirmed
  );
  const missing = current.filter(
    (requirement) => !receipts.some(
      (receipt) => receipt.itemId === requirement.itemId && receipt.version === requirement.version
    )
  );
  // 已收到旧版本、但当前版本未收到的，明确列为需要重新确认。
  const supersededReceipts = receipts.filter((receipt) => {
    const matching = current.find((requirement) => {
      const item = state.items.find((candidate) => candidate.id === receipt.itemId);
      return item && JSON.stringify(item.scope ?? []) === JSON.stringify(requirement.scope);
    });
    return matching ? matching.version > receipt.version : false;
  });
  const inspected = state.inspections.filter(
    (inspection) => inspection.party === party && inspection.caseId === caseId && inspection.segment === segment
  );
  return {
    party,
    caseId,
    segment,
    required: required.length > 0,
    ready: required.length > 0 ? missing.length === 0 : true,
    needsReconfirmation: required.length > 0 && missing.length > 0,
    requiredItems: current,
    missingReceipts: clone(missing),
    supersededReceipts: supersededReceipts.map((receipt) => receipt.id),
    preservedInspections: clone(inspected),
    reason: missing.length > 0 ? '尚未确证收到本议程当前版本' : null
  };
}

export function issueEvidence(state, input) {
  const { caseId, segment, audience, room = null, bookingId = null, recipients = [], wholeCase = false } = input;
  const items = availableItems(state, { caseId, segment, audience });
  if (items.length === 0) throw new DomainError('没有可发给该受众的资料', 'NO_ITEMS', 404);
  if (audience === 'joint' && items.some((item) => !(item.scope ?? []).length)) {
    throw new DomainError('共用清单不能包含受限原件', 'ITEM_SCOPE_VIOLATION');
  }
  const delivery = {
    id: nextId(state, 'DL'),
    caseId,
    segment,
    audience,
    room: clone(room),
    bookingId,
    recipients: clone(recipients),
    wholeCase,
    items: items.map((item) => ({ itemId: item.id, version: itemVersion(item) })),
    issuedAt: currentInstant(state)
  };
  state.deliveries.push(delivery);
  return delivery;
}

/**
 * 会中改给不同人员时，先前发出的整案证物包不能继续用于开新房；
 * 即使人员相同，包里不是本议程当前版本的也不能沿用。
 */
export function evidenceReuse(state, { caseId, segment, audience, recipients = [], wholeCaseOnly = true }) {
  const current = currentItemVersions(state, { caseId, segment, audience });
  for (const delivery of state.deliveries) {
    if (delivery.caseId !== caseId || delivery.segment !== segment || delivery.audience !== audience) continue;
    if (wholeCaseOnly && !delivery.wholeCase) continue;
    const sameRecipients = delivery.recipients.length === recipients.length &&
      delivery.recipients.every((person) => recipients.includes(person));
    if (!sameRecipients) {
      return {
        reusable: false,
        deliveryId: delivery.id,
        reason: '先前发出的整案证物包对应不同人员，不能继续用于开新房',
        previousRecipients: clone(delivery.recipients),
        requiredRecipients: clone(recipients)
      };
    }
    const sameVersion = current.every((requirement) =>
      delivery.items.some((entry) => entry.itemId === requirement.itemId && entry.version === requirement.version)
    ) && delivery.items.every((entry) =>
      current.some((requirement) => requirement.itemId === entry.itemId && requirement.version === entry.version)
    );
    if (!sameVersion) {
      return {
        reusable: false,
        deliveryId: delivery.id,
        reason: '先前发出的整案证物包不是本议程当前版本，不能继续用于开新房',
        delivered: clone(delivery.items),
        current: clone(current)
      };
    }
  }
  return { reusable: true, deliveryId: null, reason: null };
}

export function recordHandover(state, input) {
  const { hearingId, segment, interpreterId, confirmedBy = null, bookingId = null, room = null } = input;
  if (!hearingId || !segment || !interpreterId) {
    throw new DomainError('接手记录须包含庭审、议程和口译', 'HANDOVER_INVALID', 400);
  }
  const entry = {
    id: nextId(state, 'HO'),
    hearingId,
    segment,
    interpreterId,
    bookingId,
    room: clone(room),
    confirmedBy,
    at: currentInstant(state),
    confirmed: true
  };
  state.handovers.push(entry);
  return entry;
}

function handoverConfirmed(state, hearingId, segment, interpreterId) {
  return state.handovers.some(
    (handover) => handover.hearingId === hearingId && handover.segment === segment &&
      handover.interpreterId === interpreterId && handover.confirmed
  );
}

/**
 * 开场前检查。系统明确区分：材料未就绪、口译接手未确认、旧会务未终止。
 * 目标房间默认取预约锁定的房间；调用方显式给出的房间优先。
 */
export function openReadiness(state, input) {
  const hearingId = input.hearingId;
  const segment = input.segment;
  if (!hearingId || !segment) {
    throw new DomainError('开场检查须指明庭审和议程', 'OPEN_INPUT_INVALID', 400);
  }
  const hearing = findHearing(state, hearingId);
  const config = agendaConfig(state, input.hearingId, segment);
  const booking = input.bookingId
    ? state.bookings.find((candidate) => candidate.id === input.bookingId)
    : availableBooking(state, input.hearingId, segment);
  const link = input.link ?? booking?.room?.link ?? '';
  const room = input.room ?? booking?.room?.room ?? '';
  const participants = input.participants ?? effectivePeople(config);
  const interpreterId = input.interpreterId ?? booking?.interpreterId ?? null;
  const blockers = [];

  if (isSegmentCancelled(state, hearingId, segment)) {
    blockers.push({ code: 'SEGMENT_CANCELLED', type: '议程', message: '议程已取消' });
  }
  if (isSegmentCompleted(state, hearingId, segment)) {
    blockers.push({ code: 'SEGMENT_COMPLETED', type: '议程', message: '片段已完成，不能重新开场' });
  }

  for (const after of config.after ?? []) {
    if (!isSegmentCompleted(state, hearingId, after)) {
      blockers.push({ code: 'PRECEDENCE', type: '先后条件', message: '前置议程尚未完成：' + after });
    }
  }

  if (!booking) {
    blockers.push({ code: 'NOT_BOOKED', type: '预约', message: '尚未锁定口译与房间' });
  }
  if (!interpreterId) {
    blockers.push({ code: 'INTERPRETER_MISSING', type: '口译接手', message: '口译接手未确认' });
  } else if (booking && booking.interpreterId !== interpreterId && !handoverConfirmed(state, hearingId, segment, interpreterId)) {
    blockers.push({ code: 'INTERPRETER_HANDOVER', type: '口译接手', message: '口译接手未确认' });
  } else if (!booking && !handoverConfirmed(state, hearingId, segment, interpreterId)) {
    blockers.push({ code: 'INTERPRETER_HANDOVER', type: '口译接手', message: '口译接手未确认' });
  }

  const targetLedger = (link && room) ? roomLedger(state, link, room) : null;
  if (targetLedger?.current) {
    blockers.push({ code: 'PRIOR_ROOM_OPEN', type: '旧会务未终止', message: '旧会务未终止：目标房间仍由原主持方占用' });
  }
  const transfer = transferFor(state, hearingId, segment);
  if (transfer) {
    const oldLedger = roomLedger(state, transfer.fromLink, transfer.fromRoom);
    if (oldLedger.current && booking && booking.room?.link !== transfer.fromLink) {
      blockers.push({ code: 'PRIOR_ROOM_OPEN', type: '旧会务未终止', message: '旧会务未终止：旧房未由原主持方证实关闭', room: oldLedger.key });
    }
  }
  const cancelledOld = state.bookings.find(
    (candidate) => candidate.hearingId === hearingId && candidate.segment === segment &&
      candidate.status === 'released' && candidate.room
  );
  if (cancelledOld && openLedgerFor(state, cancelledOld)) {
    blockers.push({ code: 'PRIOR_ROOM_OPEN', type: '旧会务未终止', message: '旧会务未终止：原房尚未证实关闭', room: roomKey(cancelledOld.room.link, cancelledOld.room.room) });
  }

  for (const person of participants) {
    if (!sidesOf(hearing).includes(person)) continue;
    const readiness = partyReadiness(state, { party: person, caseId: hearing.caseId, segment });
    if (!readiness.ready) {
      blockers.push({
        code: 'MATERIALS',
        type: '材料',
        message: '材料未就绪：' + person + ' 尚未确证收到本议程当前版本',
        missing: readiness.missingReceipts
      });
    }
  }

  const reuse = evidenceReuse(state, {
    caseId: hearing.caseId,
    segment,
    audience: input.audience ?? (config.kind === 'private' ? (input.privateSide ?? config.privateSide) : 'joint'),
    recipients: participants
  });
  if (!reuse.reusable) {
    blockers.push({ code: 'EVIDENCE_PACKET_REUSE', type: '材料', message: reuse.reason, deliveryId: reuse.deliveryId });
  }

  return {
    hearingId,
    segment,
    bookingId: booking?.id ?? null,
    interpreterId,
    participants,
    link,
    room,
    blockers,
    ready: blockers.length === 0,
    blockedBy: [...new Set(blockers.map((blocker) => blocker.type))]
  };
}

function openLedgerFor(state, booking) {
  return roomLedger(state, booking.room.link, booking.room.room).current !== null;
}

function effectivePeople(config) {
  const people = [...(config.requiredPeople ?? [])];
  if (config.kind === 'private' && config.privateSide && !people.includes(config.privateSide)) {
    people.push(config.privateSide);
  }
  return people;
}

/**
 * 真正开场：先检查材料、口译接手和旧会务，再写入房间账本。
 * 会中需要改给不同人员时，不能沿用先前整案证物包。
 */
export function openSession(state, input) {
  const { hearingId, segment, link, room } = input;
  const check = openReadiness(state, input);
  if (!check.ready) {
    throw new DomainError('尚不能开场：' + check.blockedBy.join('、'), 'NOT_READY', 409, check);
  }

  const booking = check.bookingId
    ? state.bookings.find((candidate) => candidate.id === check.bookingId)
    : null;
  if (booking) {
    // 已登记接手：预约记录转到实际在岗的口译，留痕在 handovers 里。
    if (booking.interpreterId !== check.interpreterId) {
      booking.handoverFrom = booking.interpreterId;
      booking.interpreterId = check.interpreterId;
    }
    booking.status = 'active';
  }
  applyRoomEvent(state, {
    link,
    room,
    hearing: hearingId,
    segment,
    action: 'open',
    at: new Date(currentInstant(state)).toISOString()
  });
  const ledger = roomLedger(state, link, room);
  if (!ledger.current || ledger.current.hearing !== hearingId || ledger.current.segment !== segment) {
    throw new DomainError('开场未生效', 'OPEN_FAILED', 409, ledger);
  }
  const session = {
    id: nextId(state, 'SS'),
    hearingId,
    segment,
    bookingId: booking?.id ?? null,
    interpreterId: check.interpreterId,
    participants: clone(check.participants),
    room: { link, room },
    openedAt: currentInstant(state),
    status: 'active'
  };
  state.sessions.push(session);
  return { session, readiness: check };
}

export function runnableSegments(state, hearingId = null) {
  const results = [];
  for (const hearing of state.hearings) {
    if (hearingId && hearing.id !== hearingId) continue;
    for (const segment of hearing.segments ?? []) {
      if (isSegmentCancelled(state, hearing.id, segment)) {
        results.push({ hearingId: hearing.id, segment, status: 'cancelled', blockers: [] });
        continue;
      }
      if (isSegmentCompleted(state, hearing.id, segment)) {
        results.push({ hearingId: hearing.id, segment, status: 'completed', blockers: [] });
        continue;
      }
      const booking = availableBooking(state, hearing.id, segment);
      const check = openReadiness(state, {
        hearingId: hearing.id,
        segment,
        link: booking?.room?.link ?? '',
        room: booking?.room?.room ?? '',
        bookingId: booking?.id
      });
      results.push({
        hearingId: hearing.id,
        segment,
        status: check.ready ? 'runnable' : 'blocked',
        blockers: check.blockers,
        blockedBy: check.blockedBy
      });
    }
  }
  return results;
}

/**
 * 当事方用本地时区申报可用时间。只写入本方字段，不触碰另一方的申报。
 * 带偏移的时刻按绝对时刻保存；不带偏移的时刻按所给时区解析后保存。
 */
export function submitAvailability(state, input) {
  const { hearingId, side, from, until, zone = null } = input;
  const hearing = findHearing(state, hearingId);
  if (!side || !sidesOf(hearing).includes(side)) {
    throw new DomainError('该方不参与此庭审：' + String(side), 'SIDE_UNKNOWN', 403);
  }
  if (!from || !until) throw new DomainError('申报须包含开始与结束', 'SIDE_TIME_INVALID', 400);
  const effectiveZone = zone ?? hearing.zones?.[side] ?? state.contacts?.[side]?.zone ?? null;
  let start;
  let end;
  try {
    start = parseZoned(from, effectiveZone);
    end = parseZoned(until, effectiveZone);
  } catch (error) {
    throw new DomainError(error.message, 'SIDE_TIME_INVALID', 400);
  }
  if (start >= end) throw new DomainError('可用区间结束须晚于开始', 'SIDE_TIME_INVALID', 400);
  if (effectiveZone && offsetLabelSafe(effectiveZone) === null) {
    throw new DomainError('未知时区：' + effectiveZone, 'ZONE_UNKNOWN', 400);
  }

  hearing.sideTimes = hearing.sideTimes ?? {};
  hearing.sideTimes[side] = [from, until];
  if (effectiveZone) {
    hearing.zones = hearing.zones ?? {};
    hearing.zones[side] = effectiveZone;
  }
  return {
    hearingId,
    side,
    zone: effectiveZone ?? 'UTC',
    submitted: [from, until],
    start: new Date(start).toISOString(),
    end: new Date(end).toISOString(),
    local: effectiveZone ? localWindow({ start, end }, effectiveZone) : null
  };
}

function offsetLabelSafe(zone) {
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'longOffset' }).format(new Date(0));
  } catch {
    return null;
  }
}

/**
 * 两地会务视角：本联络点实际开过哪间房、哪里有未完片段、哪些交接在等谁。
 */
export function contactView(state, link) {
  const rooms = [...new Set(
    state.roomEvents.filter((event) => event.link === link).map((event) => event.room)
  )].map((room) => roomLedger(state, link, room));

  const transfers = state.transfers.filter(
    (transfer) => transfer.fromLink === link || transfer.toLink === link
  ).map((transfer) => ({
    ...clone(transfer),
    direction: transfer.toLink === link ? '接入' : '转出',
    step: transfer.toLink === link ? '已转到本联络点，等待本方接受或开场' : '已从本联络点转出'
  }));

  const proposals = state.proposals.filter((proposal) => proposal.roomLink === link).map((proposal) => {
    const view = ProposalView(state, proposal);
    return {
      ...view,
      step: proposal.status === 'candidate'
        ? (view.waitingFor.includes(link) ? '等待本联络点明确接受' : '已接受，等待其它必需成员')
        : proposal.status
    };
  });

  const incoming = state.bookings.filter(
    (booking) => booking.room?.link === link && booking.status === 'scheduled'
  ).map(bookingView);
  const active = state.bookings.filter(
    (booking) => booking.room?.link === link && booking.status === 'active'
  ).map(bookingView);

  const handovers = state.handovers
    .filter((handover) => handover.room
      ? handover.room.link === link
      : state.bookings.some(
          (booking) => booking.hearingId === handover.hearingId &&
            booking.segment === handover.segment && booking.room?.link === link
        ))
    .map((handover) => ({
      ...clone(handover),
      step: '口译接手已确认'
    }));

  const deliveries = state.deliveries
    .filter((delivery) => delivery.room?.link === link)
    .map((delivery) => ({
      ...clone(delivery),
      step: '证物已按本议程版本交付到本联络点'
    }));

  return {
    link,
    rooms,
    unfinished: rooms.filter((room) => room.unfinished),
    transfers,
    proposals,
    incoming,
    active,
    handovers,
    deliveries
  };
}

/**
 * 当事方视角：本方参与的当地日程、可读证物、是否需要再确认。
 * 不返回其它方的申报区间、房间账本或口译分离信息。
 */
export function partyView(state, party) {
  const schedules = [];
  for (const hearing of state.hearings) {
    if (!(hearing.sideTimes ?? {})[party]) continue;
    const own = sideWindow(state, hearing, party);
    const availability = commonAvailability(state, hearing.id);
    const segments = (hearing.segments ?? []).map((segment) => {
      const config = agendaConfig(state, hearing.id, segment);
      const booking = availableBooking(state, hearing.id, segment);
      const zone = own.zone;
      const local = booking ? localWindow({ start: booking.start, end: booking.end }, zone) : null;
      const readiness = partyReadiness(state, { party, caseId: hearing.caseId, segment });
      return {
        segment,
        status: isSegmentCancelled(state, hearing.id, segment) ? 'cancelled'
          : isSegmentCompleted(state, hearing.id, segment) ? 'completed'
          : booking ? booking.status : 'unscheduled',
        minutes: config.minutes,
        languages: clone(config.languages),
        localWindow: local,
        availableItems: availableItems(state, { caseId: hearing.caseId, segment, audience: party }).map((item) => ({
          itemId: item.id,
          version: itemVersion(item),
          scope: clone(item.scope ?? [])
        })),
        needsReconfirmation: readiness.needsReconfirmation,
        readiness
      };
    });
    schedules.push({
      hearingId: hearing.id,
      caseId: hearing.caseId,
      zone: own.zone,
      ownAvailability: {
        start: formatInZone(own.start, own.zone),
        end: formatInZone(own.end, own.zone)
      },
      agreedWindow: availability.ok ? localWindow({ start: parseInstant(availability.start), end: parseInstant(availability.end) }, own.zone) : null,
      agreedWindowExists: availability.ok,
      segments
    });
  }
  return { party, schedules };
}

/**
 * 秘书处视角：实际开过哪间房、何处留下未完片段、交接与阻塞状态。
 */
export function secretariatView(state) {
  const pairs = [];
  const seen = new Set();
  const add = (link, room) => {
    if (!link || !room) return;
    const key = roomKey(link, room);
    if (seen.has(key)) return;
    seen.add(key);
    pairs.push({ link, room, key });
  };
  for (const event of state.roomEvents) add(event.link, event.room);
  for (const booking of state.bookings) {
    if (booking.room) add(booking.room.link, booking.room.room);
  }
  const rooms = pairs.map(({ link, room }) => roomLedger(state, link, room));

  const unfinished = rooms.filter((room) => room.unfinished).map((room) => ({
    room: room.key,
    current: room.current
  }));

  const openSessions = state.sessions.filter((session) => session.status === 'active');
  const segmentStates = [];
  for (const hearing of state.hearings) {
    for (const segment of hearing.segments ?? []) {
      const sessions = state.sessions.filter(
        (session) => session.hearingId === hearing.id && session.segment === segment
      );
      const lastRoom = sessions.length ? sessions[sessions.length - 1].room : null;
      segmentStates.push({
        hearingId: hearing.id,
        segment,
        status: isSegmentCancelled(state, hearing.id, segment) ? 'cancelled'
          : isSegmentCompleted(state, hearing.id, segment) ? 'completed'
          : sessions.some((session) => session.status === 'active') ? 'active'
          : availableBooking(state, hearing.id, segment) ? 'scheduled' : 'unscheduled',
        lastRoom,
        unfinished: sessions.some((session) => session.status === 'active') && !isSegmentCompleted(state, hearing.id, segment)
      });
    }
  }

  return {
    rooms,
    unfinished,
    openSessions: openSessions.map((session) => clone(session)),
    segmentStates,
    bookings: state.bookings.map(bookingView),
    proposals: state.proposals.map((proposal) => ProposalView(state, proposal)),
    transfers: clone(state.transfers),
    deliveries: clone(state.deliveries),
    handovers: clone(state.handovers),
    runnable: runnableSegments(state)
  };
}

function bookingView(booking) {
  return {
    ...clone(booking),
    startText: new Date(booking.start).toISOString(),
    endText: new Date(booking.end).toISOString()
  };
}

export function roomState(state, link, room) {
  return roomLedger(state, link, room);
}

function clone(value) {
  if (value === null || value === undefined) return value;
  return structuredClone(value);
}
