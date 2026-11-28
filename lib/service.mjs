import * as domain from './domain.mjs';
import { formatInZone } from './time.mjs';

/**
 * 服务层：把每个业务操作做成显式动作，服务端会话保持状态。
 * 角色约束在这里强制执行；HTTP 层只把请求体传进来。
 */
export async function dispatch(state, body, { party = null, link = null, role = null } = {}) {
  const action = body.action ?? body.operation;
  if (typeof action !== 'string' || action.length === 0) {
    throw new domain.DomainError('缺少 action', 'ACTION_REQUIRED', 400);
  }
  const handler = ROUTES.get(action);
  if (!handler) throw new domain.DomainError('未知 action：' + action, 'ACTION_UNKNOWN', 404);
  const actorRole = role ?? body.role ?? (party ? 'party' : link ? 'contact' : null);
  const need = ROLE_REQUIRED.get(action);
  if (need && !need.includes(actorRole)) {
    throw new domain.DomainError('此操作需要角色：' + need.join(' 或 '), 'ROLE_FORBIDDEN', 403, { required: need });
  }
  if (party && body.party && body.party !== party) {
    throw new domain.DomainError('请求身份与目标当事方不一致', 'PARTY_MISMATCH', 403);
  }
  const context = {
    // actor 是请求头声明的身份；party/link 是本次动作的目标或默认身份。
    actor: { party, link, role: actorRole },
    party: body.party ?? party,
    link: body.link ?? link,
    role: actorRole,
    state,
    body
  };
  return handler(context);
}

const ROLE_REQUIRED = new Map([
  ['load-fixtures', ['secretariat']],
  ['configure-agenda', ['secretariat']],
  ['secretariat-availability', ['secretariat']],
  ['schedule', ['secretariat']],
  ['cancel-segment', ['secretariat']],
  ['propose-alternative', ['secretariat']],
  ['issue-evidence', ['secretariat']],
  ['open-session', ['secretariat']],
  ['secretariat', ['secretariat']],
  ['runnable', ['secretariat']],
  ['room', ['secretariat', 'contact']],
  ['contact', ['secretariat', 'contact']],
  ['party', ['party']],
  ['availability', ['party']],
  ['submit-availability', ['party']],
  ['record-receipt', ['party', 'secretariat']],
  ['record-inspection', ['party', 'secretariat']],
  ['record-handover', ['secretariat', 'contact']]
]);

const ROUTES = new Map([
  ['load-fixtures', async ({ state }) => {
    const fixtures = await domain.loadState();
    const nowAt = state.nowAt;
    Object.assign(state, fixtures);
    state.nowAt = nowAt;
    return { loaded: true, hearings: state.hearings.length, interpreters: state.interpreters.length };
  }],
  ['configure-agenda', ({ state, body }) => {
    const hearing = domain.findHearing(state, required(body.hearingId, 'hearingId'));
    const segment = required(body.segment, 'segment');
    if (!(hearing.segments ?? []).includes(segment)) {
      throw new domain.DomainError('此庭审没有该议程：' + segment, 'SEGMENT_NOT_FOUND', 404);
    }
    const allowed = ['requiredPeople', 'languages', 'minutes', 'after', 'kind', 'privateSide'];
    const config = {};
    for (const key of allowed) {
      if (body[key] !== undefined) config[key] = body[key];
    }
    if (config.minutes !== undefined && (!(config.minutes > 0) || !Number.isFinite(config.minutes))) {
      throw new domain.DomainError('时长须为正数', 'MINUTES_INVALID', 400);
    }
    if (config.kind === 'private' && !config.privateSide) {
      throw new domain.DomainError('单独询问须指明当事方', 'PRIVATE_SIDE_REQUIRED', 400);
    }
    for (const after of config.after ?? []) {
      if (!(hearing.segments ?? []).includes(after)) {
        throw new domain.DomainError('先后条件引用了不存在的议程：' + after, 'PRECEDENCE_INVALID', 400);
      }
      if (after === segment) {
        throw new domain.DomainError('议程不能把自己列为前置条件', 'PRECEDENCE_INVALID', 400);
      }
    }
    state.agenda[body.hearingId + ':' + segment] = {
      ...(state.agenda[body.hearingId + ':' + segment] ?? {}),
      ...config
    };
    return { hearingId: body.hearingId, segment, config: domain.agendaConfig(state, body.hearingId, segment) };
  }],
  ['availability', ({ state, actor, body }) => {
    const party = requireParty(actor.party, '当事方只能查看自己参与的日程');
    const hearingId = required(body.hearingId, 'hearingId');
    const hearing = domain.findHearing(state, hearingId);
    if (!domain.sidesOf(hearing).includes(party)) {
      throw new domain.DomainError('本方不参与此庭审', 'PARTY_NOT_ELIGIBLE', 403);
    }
    const availability = domain.commonAvailability(state, hearingId);
    const own = domain.sideWindow(state, hearing, party);
    // 只暴露本方申报区间和共同时段；其它方的申报留在秘书处视图。
    return {
      hearingId,
      ok: availability.ok,
      reason: availability.ok ? null : availability.reason,
      own: {
        zone: own.zone,
        start: formatInZone(own.start, own.zone),
        end: formatInZone(own.end, own.zone)
      },
      byParty: availability.ok
        ? { zone: availability.commonBySide[party].zone,
            start: availability.commonBySide[party].start,
            end: availability.commonBySide[party].end }
        : null
    };
  }],
  ['secretariat-availability', ({ state, body }) => domain.commonAvailability(
    state, required(body.hearingId, 'hearingId'), { requiredPeople: body.requiredPeople ?? null }
  )],
  ['submit-availability', ({ state, actor, body }) => {
    const party = requireParty(actor.party, '只有当事方可以申报可用时间');
    return domain.submitAvailability(state, { ...body, side: party, zone: body.zone ?? null });
  }],
  ['schedule', ({ state, body }) => {
    const booking = domain.bookSegment(state, body);
    return {
      booking: publicBooking(state, booking),
      local: bookingTimesInLocal(state, booking)
    };
  }],
  ['cancel-segment', ({ state, body }) => domain.cancelSegment(state, required(body.hearingId, 'hearingId'), required(body.segment, 'segment'))],
  ['propose-alternative', ({ state, body }) => domain.proposeAlternative(state, body)],
  ['accept-alternative', ({ state, party, link, actor, body }) => {
    return domain.acceptProposal(state, required(body.proposalId, 'proposalId'), {
      ...body,
      by: body.by ?? actor.party ?? party ?? actor.link ?? link
    });
  }],
  ['reject-alternative', ({ state, party, link, actor, body }) => domain.rejectProposal(state, required(body.proposalId, 'proposalId'), {
    ...body, by: body.by ?? actor.party ?? party ?? actor.link ?? link
  })],
  ['room-event', ({ state, actor, body }) => {
    // 请求体的 action 是接口动作，会务事件本身放在 event（或 roomAction）。
    const roomAction = body.event ?? body.roomAction;
    const rawEvent = { ...body, action: roomAction, link: body.link ?? actor.link };
    if (body.event === undefined) delete rawEvent.event;
    return domain.applyRoomEvent(state, rawEvent);
  }],
  ['record-receipt', ({ state, body }) => domain.recordReceipt(state, body)],
  ['record-inspection', ({ state, body }) => domain.recordInspection(state, body)],
  ['issue-evidence', ({ state, body }) => domain.issueEvidence(state, body)],
  ['record-handover', ({ state, body }) => domain.recordHandover(state, body)],
  ['readiness', ({ state, body }) => domain.openReadiness(state, body)],
  ['open-session', ({ state, body }) => domain.openSession(state, body)],
  ['secretariat', ({ state }) => domain.secretariatView(state)],
  ['contact', ({ state, actor, body }) => {
    const target = required(body.link ?? actor.link, 'link');
    return domain.contactView(state, target);
  }],
  ['party', ({ state, party, actor, body }) => {
    // 当事方只能以自己的身份查询；秘书处可代为查询某一方。
    const target = body.party ?? actor.party ?? party;
    if (actor.party && body.party && actor.party !== body.party) {
      throw new domain.DomainError('不能查询其它当事方的日程', 'PARTY_FORBIDDEN', 403);
    }
    return domain.partyView(state, requireParty(target, '需要当事方代号'));
  }],  ['room', ({ state, body }) => domain.roomState(state, required(body.link, 'link'), required(body.room, 'room'))],
  ['runnable', ({ state, body }) => domain.runnableSegments(state, body.hearingId ?? null)]
]);

function requireParty(party, message) {
  if (typeof party !== 'string' || party.length === 0) {
    throw new domain.DomainError(message, 'PARTY_REQUIRED', 401);
  }
  return party;
}

function required(value, name) {
  if (value === undefined || value === null || value === '') {
    throw new domain.DomainError('缺少字段：' + name, 'FIELD_REQUIRED', 400);
  }
  return value;
}

function bookingTimesInLocal(state, booking) {
  const hearing = domain.findHearing(state, booking.hearingId);
  const out = {};
  for (const side of booking.requiredPeople) {
    const zone = hearing.zones?.[side] ?? state.contacts?.[side]?.zone;
    if (!zone) continue;
    out[side] = {
      zone,
      start: formatInZone(booking.start, zone),
      end: formatInZone(booking.end, zone)
    };
  }
  return out;
}

function publicBooking(state, booking) {
  const hearing = domain.findHearing(state, booking.hearingId);
  return {
    id: booking.id,
    hearingId: booking.hearingId,
    segment: booking.segment,
    kind: booking.kind,
    privateSide: booking.privateSide,
    interpreterId: booking.interpreterId,
    room: booking.room,
    start: new Date(booking.start).toISOString(),
    end: new Date(booking.end).toISOString(),
    status: booking.status,
    caseId: hearing.caseId
  };
}
