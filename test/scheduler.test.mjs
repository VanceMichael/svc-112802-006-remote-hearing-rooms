import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readdir } from 'node:fs/promises';
import { readRecords } from '../lib/records.mjs';
import {
  createState,
  commonAvailability,
  submitAvailability,
  bookSegment,
  cancelSegment,
  proposeAlternative,
  acceptProposal,
  applyRoomEvent,
  roomLedger,
  parseRoomEvent,
  availableItems,
  issueEvidence,
  evidenceReuse,
  recordReceipt,
  recordInspection,
  partyReadiness,
  recordHandover,
  openReadiness,
  openSession,
  secretariatView,
  contactView,
  partyView,
  interpreterStatus,
  DomainError
} from '../lib/domain.mjs';
import { formatInZone } from '../lib/time.mjs';
import { testState, loadFixtureState } from './helpers.mjs';

test('每类来源记录保留唯一资料编号', async () => {
  const files = await readdir(new URL('../fixtures/', import.meta.url));
  assert.ok(files.length > 0);
  for (const file of files) {
    const records = await readRecords(file.slice(0, -5));
    assert.ok(records.length > 0, file);
    const ids = records.map(({ id }) => id);
    assert.ok(ids.every((id) => typeof id === 'string' && id.length > 0), file);
    assert.equal(new Set(ids).size, ids.length, file);
  }
});

test('跨来源资料保留供核对的业务引用', async () => {
  const [left, right] = await Promise.all([readRecords('connection'), readRecords('hearing')]);
  const first = left.find(({ id }) => id === 'CO-1');
  const second = right.find(({ id }) => id === 'H-77');
  assert.ok(first);
  assert.ok(second);
  assert.equal(first.hearing, second.id);
});

test('共同可出席区间是真实交集，并按每方当地时区解释', async () => {
  const state = await loadFixtureState();
  const availability = commonAvailability(state, 'H-77');
  assert.equal(availability.ok, true);
  assert.equal(availability.start, '2026-12-05T03:00:00.000Z');
  assert.equal(availability.end, '2026-12-05T06:00:00.000Z');
  // 同一绝对时刻：墨尔本 +11，奥克兰 +13。
  assert.equal(availability.bySide['side-x'].start, '2026-12-05T13:30:00+11:00');
  assert.equal(availability.commonBySide['side-x'].start, '2026-12-05T14:00:00+11:00');
  assert.equal(availability.commonBySide['side-y'].start, '2026-12-05T16:00:00+13:00');
  assert.equal(availability.bySide['side-y'].start, '2026-12-05T16:00:00+13:00');
});

test('无交集时明确拒绝，不编造时段', () => {
  const state = testState();
  state.hearings[0].sideTimes = {
    'side-x': ['2026-12-05T02:00Z', '2026-12-05T03:00Z'],
    'side-y': ['2026-12-05T04:00Z', '2026-12-05T05:00Z']
  };
  const availability = commonAvailability(state, 'H-77');
  assert.equal(availability.ok, false);
  assert.equal(availability.start, null);
});

test('当事方以本地时区申报，双方交集仍然成立', () => {
  const state = testState();
  const submitted = submitAvailability(state, {
    hearingId: 'H-77', side: 'side-x', zone: 'Australia/Melbourne',
    from: '2026-12-05T13:00', until: '2026-12-05T17:00'
  });
  assert.equal(submitted.start, '2026-12-05T02:00:00.000Z');
  const availability = commonAvailability(state, 'H-77');
  assert.equal(availability.start, '2026-12-05T03:00:00.000Z');
  assert.equal(availability.end, '2026-12-05T06:00:00.000Z');
  // 不带时区的本地时间必须被拒绝，避免误读成 UTC。
  delete state.hearings[0].zones['side-y'];
  assert.throws(
    () => submitAvailability(state, { hearingId: 'H-77', side: 'side-y', from: '2026-12-05T13:00', until: '2026-12-05T17:00' }),
    (error) => error instanceof DomainError
  );
});

test('同一口译不能在重叠区间承担两场，但仍可为共同议程工作', () => {
  const state = testState();
  state.nowAt = '2026-12-05T01:00:00Z';
  const first = bookSegment(state, {
    hearingId: 'H-77', segment: 'presentation', interpreterId: 'IT-4', link: 'link-AU', room: 'R91'
  });
  assert.equal(first.start, Date.parse('2026-12-05T03:00Z'));
  assert.throws(
    () => bookSegment(state, {
      hearingId: 'H-77', segment: 'closed-witness', interpreterId: 'IT-4',
      link: 'link-AU', room: 'R92', start: '2026-12-05T03:15:00Z', end: '2026-12-05T04:00:00Z'
    }),
    (error) => error instanceof DomainError && error.code === 'OVERLAP'
  );
});

test('参加过一方私密会商的口译不能进入对方单独询问，但仍可参加共同议程', () => {
  const state = testState();
  const hearing = state.hearings[0];
  // IT-3 参加过 side-x 的私密会商。
  const sideX = interpreterStatus(state, 'IT-3', {
    hearingId: 'H-77', segment: 'presentation', kind: 'private', privateSide: 'side-x'
  });
  assert.equal(sideX.ok, true);
  const sideY = interpreterStatus(state, 'IT-3', {
    hearingId: 'H-77', segment: 'presentation', kind: 'private', privateSide: 'side-y'
  });
  assert.equal(sideY.ok, false);
  assert.ok(sideY.reasons.some((reason) => reason.code === 'SEPARATION'));
  const joint = interpreterStatus(state, 'IT-3', { hearingId: 'H-77', segment: 'presentation' });
  assert.equal(joint.ok, true);
  assert.equal(hearing.id, 'H-77');
});

test('某议程取消后，已开始的其它议程和仍在岗的口译不因此释放', () => {
  const state = testState();
  state.nowAt = '2026-12-05T03:10:00Z';
  const started = bookSegment(state, {
    hearingId: 'H-77', segment: 'presentation', interpreterId: 'IT-4',
    link: 'link-AU', room: 'R91', start: '2026-12-05T03:00:00Z', end: '2026-12-05T03:45:00Z'
  });
  started.status = 'active';
  const later = bookSegment(state, {
    hearingId: 'H-77', segment: 'closed-witness', interpreterId: 'IT-4',
    link: 'link-AU', room: 'R92', start: '2026-12-05T04:00:00Z', end: '2026-12-05T04:35:00Z'
  });
  const result = cancelSegment(state, 'H-78', 'presentation');
  assert.equal(result.releasedBookings.length, 0);
  assert.ok(result.interpretersOnDuty.includes('IT-4'));
  assert.ok(result.untouchedBookings.includes(started.id));
  assert.ok(result.untouchedBookings.includes(later.id));
  assert.equal(started.status, 'active');
  assert.equal(later.status, 'scheduled');
});

test('候补时段要等必需人员和新会务方都接受后才替代未开始旧时段', () => {
  const state = testState();
  state.nowAt = '2026-12-05T01:00:00Z';
  const old = bookSegment(state, {
    hearingId: 'H-77', segment: 'presentation', interpreterId: 'IT-4', link: 'link-AU', room: 'R91'
  });
  const proposal = proposeAlternative(state, {
    hearingId: 'H-77', segment: 'presentation', link: 'link-NZ', room: 'R91',
    start: '2026-12-05T03:30:00Z'
  });
  assert.equal(proposal.status, 'candidate');
  assert.deepEqual(proposal.waitingFor, ['side-x', 'side-y', 'link-NZ']);
  assert.equal(old.status, 'scheduled');

  acceptProposal(state, proposal.id, { by: 'side-x' });
  const afterOne = state.proposals.find((entry) => entry.id === proposal.id);
  assert.equal(afterOne.status, 'candidate');
  acceptProposal(state, proposal.id, { by: 'side-y' });
  const afterTwo = state.proposals.find((entry) => entry.id === proposal.id);
  assert.equal(afterTwo.status, 'candidate');
  // 新会务方尚未明确接受，旧时段继续有效。
  assert.equal(old.status, 'scheduled');

  const final = acceptProposal(state, proposal.id, { by: 'link-NZ' });
  assert.equal(final.status, 'activated');
  const replacement = state.bookings.find((booking) => booking.id === final.activatedBookingId);
  assert.equal(replacement.status, 'scheduled');
  assert.equal(old.status, 'released');
  assert.equal(state.transfers.at(-1).fromLink, 'link-AU');
  assert.equal(state.transfers.at(-1).toLink, 'link-NZ');
});

test('已开始或已完成的旧时段不能被候补时段替代', () => {
  const state = testState();
  state.nowAt = '2026-12-05T03:10:00Z';
  bookSegment(state, {
    hearingId: 'H-77', segment: 'presentation', interpreterId: 'IT-4',
    link: 'link-AU', room: 'R91', start: '2026-12-05T03:00:00Z', end: '2026-12-05T03:45:00Z'
  });
  assert.throws(
    () => proposeAlternative(state, {
      hearingId: 'H-77', segment: 'presentation', link: 'link-NZ', room: 'R90',
      start: '2026-12-05T04:00:00Z'
    }),
    (error) => error instanceof DomainError && error.code === 'SLOT_STARTED'
  );
});

test('已记录完成的片段不重新开场', () => {
  const state = testState();
  state.nowAt = '2026-12-05T02:00:00Z';
  applyRoomEvent(state, { link: 'link-AU', room: 'R91', hearing: 'H-77', segment: 'presentation', action: '开启' });
  applyRoomEvent(state, { link: 'link-AU', room: 'R91', hearing: 'H-77', segment: 'presentation', action: '现场片段已结束' });
  applyRoomEvent(state, { link: 'link-AU', room: 'R91', hearing: 'H-77', segment: 'presentation', action: '关闭' });
  const again = applyRoomEvent(state, { link: 'link-AU', room: 'R91', hearing: 'H-77', segment: 'presentation', action: '重开' });
  assert.equal(again.result, 'rejected');
  assert.equal(again.code, 'SEGMENT_COMPLETED');
});

test('共用房间必须等原主持方证实关闭才能转给另一议程', () => {
  const state = testState();
  state.nowAt = '2026-12-05T02:00:00Z';
  applyRoomEvent(state, { link: 'link-AU', room: 'R90', hearing: 'H-77', segment: 'closed-witness', action: '开启' });
  const other = applyRoomEvent(state, {
    link: 'link-AU', room: 'R90', hearing: 'H-78', segment: 'presentation', action: '开启'
  });
  assert.equal(other.result, 'rejected');
  assert.equal(other.code, 'ROOM_IN_USE');
  // 非原主持方不能代为关闭。
  const foreignClose = applyRoomEvent(state, {
    link: 'link-AU', room: 'R90', hearing: 'H-78', segment: 'presentation', action: '关闭'
  });
  assert.equal(foreignClose.code, 'NOT_HOST');
  applyRoomEvent(state, { link: 'link-AU', room: 'R90', hearing: 'H-77', segment: 'closed-witness', action: '关闭' });
  const next = applyRoomEvent(state, {
    link: 'link-AU', room: 'R90', hearing: 'H-78', segment: 'presentation', action: '开启'
  });
  assert.equal(next.result, 'applied');
});

test('远程房间编号只在同一联络点内唯一', () => {
  const state = testState();
  state.nowAt = '2026-12-05T02:00:00Z';
  assert.equal(roomLedger(state, 'link-AU', 'R90').key, 'link-AU/R90');
  assert.equal(roomLedger(state, 'link-NZ', 'R90').key, 'link-NZ/R90');
  applyRoomEvent(state, { link: 'link-AU', room: 'R90', hearing: 'H-77', segment: 'presentation', action: '开启' });
  applyRoomEvent(state, { link: 'link-NZ', room: 'R90', hearing: 'H-78', segment: 'presentation', action: '开启' });
  assert.equal(roomLedger(state, 'link-AU', 'R90').current.hearing, 'H-77');
  assert.equal(roomLedger(state, 'link-NZ', 'R90').current.hearing, 'H-78');
});

test('晚送的旧开场确认保留，但不能把已转移议程和证物带回旧房', () => {
  const state = testState();
  state.nowAt = '2026-12-05T01:00:00Z';
  const old = bookSegment(state, {
    hearingId: 'H-77', segment: 'presentation', interpreterId: 'IT-4', link: 'link-AU', room: 'R91'
  });
  const proposal = proposeAlternative(state, {
    hearingId: 'H-77', segment: 'presentation', link: 'link-NZ', room: 'R91',
    start: '2026-12-05T03:30:00Z'
  });
  for (const by of ['side-x', 'side-y', 'link-NZ']) acceptProposal(state, proposal.id, { by });
  assert.equal(old.status, 'released');

  const late = applyRoomEvent(state, {
    link: 'link-AU', room: 'R91', hearing: 'H-77', segment: 'presentation', action: '开启',
    at: '2026-12-05T03:05:00Z'
  });
  assert.equal(late.result, 'historical');
  assert.equal(roomLedger(state, 'link-AU', 'R91').current, null);
  const room = secretariatView(state).rooms.find((entry) => entry.key === 'link-AU/R91');
  assert.ok(room.history.some((event) => event.eventId === late.event.id));
});

test('会务事件必须带齐联络点、房间、庭审和议程', () => {
  assert.throws(() => parseRoomEvent({ event: '开启', room: 'R1', hearing: 'H-77' }),
    (error) => error instanceof DomainError && error.status === 400);
});

test('证物按案件、议程和可读范围领取；证人询问原件不进共用清单', () => {
  const state = testState();
  const joint = availableItems(state, { caseId: 'A-50', segment: 'presentation', audience: 'joint' });
  assert.deepEqual(joint.map((item) => item.id), ['DOC-7']);
  const witness = availableItems(state, { caseId: 'A-50', segment: 'closed-witness', audience: 'joint' });
  assert.deepEqual(witness, []);
  const witnessPanel = availableItems(state, { caseId: 'A-50', segment: 'closed-witness', audience: 'panel' });
  assert.deepEqual(witnessPanel.map((item) => item.id), ['DOC-6']);
  assert.throws(
    () => issueEvidence(state, {
      caseId: 'A-50', segment: 'closed-witness', audience: 'joint', recipients: ['side-x', 'side-y']
    }),
    (error) => error instanceof DomainError && error.code === 'NO_ITEMS'
  );
});

test('旧版本被新版本取代后，必须确证收到新版本才算就绪', () => {
  const state = testState();
  recordReceipt(state, { party: 'side-x', caseId: 'A-50', segment: 'presentation', itemId: 'DOC-5', version: 1 });
  const afterOld = partyReadiness(state, { party: 'side-x', caseId: 'A-50', segment: 'presentation' });
  assert.equal(afterOld.ready, false);
  assert.deepEqual(afterOld.requiredItems.map((item) => item.itemId), ['DOC-7']);
  recordReceipt(state, { party: 'side-x', caseId: 'A-50', segment: 'presentation', itemId: 'DOC-7', version: 2 });
  const afterNew = partyReadiness(state, { party: 'side-x', caseId: 'A-50', segment: 'presentation' });
  assert.equal(afterNew.ready, true);
  assert.equal(afterNew.needsReconfirmation, false);
});

test('原件曾在旧房合法查阅的事实保留，但不替代新版本回执', () => {
  const state = testState();
  recordInspection(state, {
    party: 'side-x', caseId: 'A-50', segment: 'presentation', itemId: 'DOC-5', version: 1,
    room: { link: 'link-AU', room: 'R91' }, at: '2026-12-05T02:00:00Z'
  });
  const readiness = partyReadiness(state, { party: 'side-x', caseId: 'A-50', segment: 'presentation' });
  assert.equal(readiness.ready, false);
  assert.equal(readiness.preservedInspections.length, 1);
  assert.equal(readiness.preservedInspections[0].lawful, true);
});

test('会中改给不同人员时，先前整案证物包不能用于开新房', () => {
  const state = testState();
  issueEvidence(state, {
    caseId: 'A-50', segment: 'presentation', audience: 'joint',
    room: { link: 'link-AU', room: 'R91' }, recipients: ['side-x', 'side-y'], wholeCase: true
  });
  const changed = evidenceReuse(state, {
    caseId: 'A-50', segment: 'presentation', audience: 'joint', recipients: ['side-x']
  });
  assert.equal(changed.reusable, false);
  assert.match(changed.reason, /不同人员/);
  const same = evidenceReuse(state, {
    caseId: 'A-50', segment: 'presentation', audience: 'joint', recipients: ['side-y', 'side-x']
  });
  assert.equal(same.reusable, true);
});

test('开场检查区分材料、口译接手和旧会务未终止；无关且就绪的议程可继续', () => {
  const state = testState();
  state.nowAt = '2026-12-05T02:00:00Z';
  // H-78 与 H-77 无关，材料人不缺；先让它可运行。
  const open78 = openReadiness(state, {
    hearingId: 'H-78', segment: 'presentation', link: 'link-NZ', room: 'R90'
  });
  assert.ok(open78.blockedBy.includes('预约'));
  assert.ok(!open78.blockedBy.includes('材料'));

  bookSegment(state, {
    hearingId: 'H-78', segment: 'presentation', interpreterId: 'IT-4', link: 'link-NZ', room: 'R90'
  });
  // 该房间已被本议程自己开启但未关闭，开场检查应报旧会务未终止。
  applyRoomEvent(state, { link: 'link-NZ', room: 'R90', hearing: 'H-78', segment: 'presentation', action: '开启' });
  const afterBooking = openReadiness(state, {
    hearingId: 'H-78', segment: 'presentation', link: 'link-NZ', room: 'R90'
  });
  assert.ok(afterBooking.blockedBy.includes('旧会务未终止'), afterBooking.blockedBy.join(','));

  const h77 = openReadiness(state, {
    hearingId: 'H-77', segment: 'presentation', link: 'link-AU', room: 'R91'
  });
  assert.ok(h77.blockedBy.includes('预约'));
  assert.ok(h77.blockedBy.includes('材料'));

  // 补上 H-77 的预约、回执；IT-3 只做得了共同议程，正好符合 separation 规则。
  const booking = bookSegment(state, {
    hearingId: 'H-77', segment: 'presentation', interpreterId: 'IT-3', link: 'link-AU', room: 'R91'
  });
  assert.equal(booking.id, h77.bookingId ?? booking.id);
  for (const party of ['side-x', 'side-y']) {
    recordReceipt(state, { party, caseId: 'A-50', segment: 'presentation', itemId: 'DOC-7', version: 2 });
  }
  const ready = openReadiness(state, {
    hearingId: 'H-77', segment: 'presentation', link: 'link-AU', room: 'R91'
  });
  assert.equal(ready.ready, true, JSON.stringify(ready.blockers));
});

test('口译临时退出时，接手未确认会单独报出', () => {
  const state = testState();
  state.nowAt = '2026-12-05T02:00:00Z';
  const booking = bookSegment(state, {
    hearingId: 'H-77', segment: 'presentation', interpreterId: 'IT-4', link: 'link-AU', room: 'R91'
  });
  for (const party of ['side-x', 'side-y']) {
    recordReceipt(state, { party, caseId: 'A-50', segment: 'presentation', itemId: 'DOC-7', version: 2 });
  }
  const check = openReadiness(state, {
    hearingId: 'H-77', segment: 'presentation', link: 'link-AU', room: 'R91',
    interpreterId: 'IT-3'
  });
  assert.ok(check.blockedBy.includes('口译接手'));
  // IT-4 仍被记为原预约口译，但不视为新口的接手确认。
  assert.equal(booking.interpreterId, 'IT-4');
  recordHandover(state, { hearingId: 'H-77', segment: 'presentation', interpreterId: 'IT-3', bookingId: booking.id });
  const after = openReadiness(state, {
    hearingId: 'H-77', segment: 'presentation', link: 'link-AU', room: 'R91', interpreterId: 'IT-3'
  });
  assert.ok(!after.blockedBy.includes('口译接手'), JSON.stringify(after.blockers));
});

test('开场后房间账本记录实际占用；关闭与结束可回查', () => {
  const state = testState();
  state.nowAt = '2026-12-05T03:00:00Z';
  bookSegment(state, {
    hearingId: 'H-77', segment: 'presentation', interpreterId: 'IT-4',
    link: 'link-AU', room: 'R91', start: '2026-12-05T03:00:00Z', end: '2026-12-05T03:45:00Z'
  });
  for (const party of ['side-x', 'side-y']) {
    recordReceipt(state, { party, caseId: 'A-50', segment: 'presentation', itemId: 'DOC-7', version: 2 });
  }
  const opened = openSession(state, {
    hearingId: 'H-77', segment: 'presentation', link: 'link-AU', room: 'R91'
  });
  assert.equal(opened.session.status, 'active');
  assert.equal(roomLedger(state, 'link-AU', 'R91').current.hearing, 'H-77');

  const view = secretariatView(state);
  assert.ok(view.unfinished.some((room) => room.room === 'link-AU/R91'));
  const unfinishedSegment = view.segmentStates.find(
    (entry) => entry.hearingId === 'H-77' && entry.segment === 'presentation'
  );
  assert.equal(unfinishedSegment.unfinished, true);
  assert.deepEqual(unfinishedSegment.lastRoom, { link: 'link-AU', room: 'R91' });

  applyRoomEvent(state, { link: 'link-AU', room: 'R91', hearing: 'H-77', segment: 'presentation', action: '关闭' });
  assert.equal(state.sessions[0].status, 'closed');
  assert.equal(roomLedger(state, 'link-AU', 'R91').current, null);
});

test('当事方只看到自己参与的当地日程与可读证物', () => {
  const state = testState();
  const view = partyView(state, 'side-x');
  assert.equal(view.schedules.length, 1);
  assert.equal(view.schedules[0].hearingId, 'H-77');
  assert.equal(view.schedules[0].zone, 'Australia/Melbourne');
  assert.equal(view.schedules[0].segments[0].availableItems[0].itemId, 'DOC-7');
  const other = partyView(state, 'side-y');
  assert.equal(other.schedules[0].hearingId, 'H-77');
  // 对方申报的区间不出现在本方视图。
  const text = JSON.stringify(view);
  assert.ok(!text.includes('"side-y":'));
  assert.ok(!text.includes('link-AU/R91'));
});

test('两地会务看到交接到了哪一步', () => {
  const state = testState();
  state.nowAt = '2026-12-05T01:00:00Z';
  bookSegment(state, {
    hearingId: 'H-77', segment: 'presentation', interpreterId: 'IT-4', link: 'link-AU', room: 'R91'
  });
  const proposal = proposeAlternative(state, {
    hearingId: 'H-77', segment: 'presentation', link: 'link-NZ', room: 'R91',
    start: '2026-12-05T03:30:00Z'
  });
  for (const by of ['side-x', 'side-y']) acceptProposal(state, proposal.id, { by });
  const nz = contactView(state, 'link-NZ');
  assert.equal(nz.proposals.length, 1);
  assert.equal(nz.proposals[0].step, '等待本联络点明确接受');
  const au = contactView(state, 'link-AU');
  assert.equal(au.proposals.length, 0);
  acceptProposal(state, proposal.id, { by: 'link-NZ' });
  const nzAfter = contactView(state, 'link-NZ');
  assert.equal(nzAfter.proposals[0].status, 'activated');
  assert.ok(nzAfter.transfers.some((transfer) => transfer.direction === '接入'));
});

test('fixtures 回放得到实际开过的房间和未完片段', async () => {
  const state = await loadFixtureState();
  const view = secretariatView(state);
  const au = view.rooms.find((room) => room.key === 'link-AU/R90');
  assert.equal(au.current, null);
  assert.equal(au.openedCount, 1);
  assert.equal(au.closedCount, 1);
  const nz = view.rooms.find((room) => room.key === 'link-NZ/R90');
  assert.equal(nz.current.hearing, 'H-78');
  assert.ok(view.unfinished.some((room) => room.room === 'link-NZ/R90'));
});

test('formatInZone 在同一绝对时刻给出每方当地时间', () => {
  const instant = Date.parse('2026-12-05T03:00:00Z');
  assert.equal(formatInZone(instant, 'Australia/Melbourne'), '2026-12-05T14:00:00+11:00');
  assert.equal(formatInZone(instant, 'Pacific/Auckland'), '2026-12-05T16:00:00+13:00');
});
