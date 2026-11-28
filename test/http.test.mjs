import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from '../lib/app.mjs';

async function withServer(run) {
  const { server, port } = await startServer({ nowAt: '2026-12-05T01:00:00Z' });
  const call = async (body, headers = {}, method = 'POST') => {
    const response = await fetch('http://127.0.0.1:' + port, {
      method,
      headers: { 'content-type': 'application/json', 'x-role': 'secretariat', ...headers },
      body: JSON.stringify(body)
    });
    return { status: response.status, body: await response.json() };
  };
  try {
    await call({ action: 'load-fixtures' });
    await run(call);
  } finally {
    server.close();
  }
}

test('当事方接口只返回本方申报与约定时段', async () => {
  await withServer(async (call) => {
    const view = await call({ action: 'availability', hearingId: 'H-77' }, { 'x-party': 'side-x', 'x-role': 'party' });
    assert.equal(view.status, 200);
    assert.equal(view.body.byParty.zone, 'Australia/Melbourne');
    assert.equal(view.body.byParty.start, '2026-12-05T14:00:00+11:00');
    assert.equal(view.body.own.start, '2026-12-05T13:30:00+11:00');

    const other = await call({ action: 'availability', hearingId: 'H-77' }, { 'x-party': 'side-y', 'x-role': 'party' });
    assert.equal(other.body.byParty.start, '2026-12-05T16:00:00+13:00');
    assert.ok(!JSON.stringify(view.body).includes('side-y'));
    assert.ok(!JSON.stringify(view.body).includes('Pacific/Auckland'));
  });
});

test('无关庭审的当事方不能查看日程', async () => {
  await withServer(async (call) => {
    const view = await call({ action: 'availability', hearingId: 'H-77' }, { 'x-party': 'side-z', 'x-role': 'party' });
    assert.equal(view.status, 403);
    assert.equal(view.body.error.code, 'PARTY_NOT_ELIGIBLE');
  });
});

test('角色不足时秘书处操作被拒绝', async () => {
  await withServer(async (call) => {
    const denied = await call({ action: 'schedule', hearingId: 'H-77', segment: 'presentation', interpreterId: 'IT-4', link: 'link-AU', room: 'R91' }, { 'x-role': 'party', 'x-party': 'side-x' });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.error.code, 'ROLE_FORBIDDEN');
  });
});

test('当事方不能查询其它方的日程', async () => {
  await withServer(async (call) => {
    const denied = await call({ action: 'party', party: 'side-y' }, { 'x-role': 'party', 'x-party': 'side-x' });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.error.code, 'PARTY_MISMATCH');
  });
});

test('预约返回双方当地时间，并对新场房做冲突检查', async () => {
  await withServer(async (call) => {
    const booked = await call({
      action: 'configure-agenda', hearingId: 'H-77', segment: 'presentation', requiredPeople: ['side-y'], minutes: 30
    });
    assert.equal(booked.status, 200);
    const schedule = await call({
      action: 'schedule', hearingId: 'H-77', segment: 'presentation', interpreterId: 'IT-4', link: 'link-AU', room: 'R91'
    });
    assert.equal(schedule.status, 200);
    assert.equal(schedule.body.booking.status, 'scheduled');
    assert.equal(schedule.body.local['side-y'].start, '2026-12-05T16:30:00+13:00');

    await call({ action: 'configure-agenda', hearingId: 'H-78', segment: 'presentation', minutes: 30 });
    const conflict = await call({
      action: 'schedule', hearingId: 'H-78', segment: 'presentation', interpreterId: 'IT-4', link: 'link-AU', room: 'R91'
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error.code, 'OVERLAP');
  });
});

test('无法送齐材料时仍说明卡在哪一步', async () => {
  await withServer(async (call) => {
    const readiness = await call({
      action: 'readiness', hearingId: 'H-77', segment: 'presentation', link: 'link-AU', room: 'R91'
    });
    assert.equal(readiness.status, 200);
    assert.equal(readiness.body.ready, false);
    assert.ok(readiness.body.blockedBy.includes('材料'));
    assert.ok(readiness.body.blockedBy.includes('预约'));
  });
});

test('秘书处与联络点看到实际开过的房间和未完片段', async () => {
  await withServer(async (call) => {
    const view = await call({ action: 'secretariat' });
    const nz = view.body.rooms.find((room) => room.key === 'link-NZ/R90');
    assert.equal(nz.current.hearing, 'H-78');
    assert.ok(view.body.unfinished.some((room) => room.room === 'link-NZ/R90'));

    const contact = await call({ action: 'contact', link: 'link-NZ' });
    assert.equal(contact.body.link, 'link-NZ');
    assert.ok(contact.body.unfinished.length >= 1);
  });
});
