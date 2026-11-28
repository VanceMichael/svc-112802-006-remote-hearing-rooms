import { createState, loadState } from '../lib/domain.mjs';

/**
 * 测试使用与 fixtures 同形状的合成资料，并固定“当前时刻”，
 * 避免用例随真实时间漂移。
 */
export function testState() {
  const state = createState({
    hearings: [
      {
        id: 'H-77',
        caseId: 'A-50',
        segments: ['presentation', 'closed-witness'],
        sideTimes: {
          'side-x': ['2026-12-05T02:30Z', '2026-12-05T06:00Z'],
          'side-y': ['2026-12-05T03:00Z', '2026-12-05T07:00Z']
        },
        minutes: { presentation: 45, 'closed-witness': 35 },
        languages: { presentation: ['zh-en'], 'closed-witness': ['zh-en', 'en-mi'] },
        zones: { 'side-x': 'Australia/Melbourne', 'side-y': 'Pacific/Auckland' }
      },
      {
        id: 'H-78',
        caseId: 'A-51',
        segments: ['presentation'],
        sideTimes: {
          'side-w': ['2026-12-05T03:00Z', '2026-12-05T06:00Z'],
          'side-z': ['2026-12-05T03:00Z', '2026-12-05T06:00Z']
        },
        minutes: { presentation: 30 },
        languages: { presentation: ['zh-en'] },
        zones: { 'side-w': 'Australia/Melbourne', 'side-z': 'Pacific/Auckland' }
      }
    ],
    interpreters: [
      {
        id: 'IT-3',
        languages: ['zh-en'],
        separation: ['side-x'],
        fromAt: '2026-12-05T03:00Z',
        until: '2026-12-05T05:00Z'
      },
      {
        id: 'IT-4',
        languages: ['zh-en', 'en-mi'],
        separation: [],
        fromAt: '2026-12-05T02:00Z',
        until: '2026-12-05T07:00Z'
      }
    ],
    items: [
      {
        id: 'DOC-5', caseId: 'A-50', segment: 'presentation', scope: ['side-x', 'side-y'], v: 1
      },
      {
        id: 'DOC-6', caseId: 'A-50', segment: 'closed-witness', scope: ['panel', 'witness'], v: 1
      },
      {
        id: 'DOC-7', caseId: 'A-50', segment: 'presentation', scope: ['side-x', 'side-y'], v: 2, replaces: 'DOC-5'
      }
    ],
    roomEvents: [],
    nowAt: '2026-12-05T01:00:00Z'
  });
  return state;
}

export async function loadFixtureState() {
  const state = await loadState();
  state.nowAt = '2026-12-05T01:00:00Z';
  return state;
}
