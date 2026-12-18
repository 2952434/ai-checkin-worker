import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EDITIONS,
  editionOf,
  runCheckinOnly,
  runGrowth,
  selectMakeupCandidates,
} from '../src/platforms/workbuddy.js';
import { SubrequestBudget } from '../src/core/budget.js';

function jsonRes(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('editionOf 正确区分国内版与 AI 国际版', () => {
  assert.equal(editionOf('cn').endpoint, 'https://copilot.tencent.com');
  assert.equal(editionOf('ai').endpoint, 'https://www.workbuddy.ai');
  assert.equal(editionOf('AI').domain, 'www.workbuddy.ai');
});

test('selectMakeupCandidates 仅选择当月、早于 today、未补登且 score=0 的日期并按倒序返回', () => {
  const streak = {
    data: {
      launch_date: '2026-06-17',
      streak: { days: 3, makeup_dates: ['2026-10-03'] },
    },
  };
  const heatmap = {
    data: {
      today: { date: '2026-10-10' },
      cells: [
        { date: '2026-09-30', score: 0 }, // 上月排除
        { date: '2026-10-02', score: 0 }, // 可补
        { date: '2026-10-03', score: 0 }, // 已补排除
        { date: '2026-10-05', score: 2 }, // 有活跃排除
        { date: '2026-10-08', score: 0 }, // 可补（最近优先）
        { date: '2026-10-10', score: 0 }, // 今日排除
      ],
    },
  };
  assert.deepEqual(selectMakeupCandidates(streak, heatmap), ['2026-10-08', '2026-10-02']);
});

test('selectMakeupCandidates 遇到异常结构时抛错停止，绝不盲目消耗补登卡', () => {
  assert.throws(
    () => selectMakeupCandidates({ data: { launch_date: '2026-06-17', streak: {} } }, { data: { today: { date: '2026-10-10' }, cells: [{ date: '2026-10-08', score: -1 }] } }),
    /分数无效/
  );
});

test('runCheckinOnly 支持 429 code=10001 处理中回查已到账', async () => {
  let statusCalls = 0;
  const mockFetch = async (url) => {
    if (url.endsWith('/checkin-activity-status')) {
      statusCalls++;
      return jsonRes({
        code: 0,
        data: { active: true, today_checked_in: statusCalls > 1, streak_days: 5, total_credits: 500 },
      });
    }
    if (url.endsWith('/daily-checkin')) {
      return jsonRes({ code: 10001, msg: '请求处理中，请勿重复操作' }, 429);
    }
    return jsonRes({ code: 0 });
  };
  const res = await runCheckinOnly(EDITIONS.cn, { Authorization: 'Bearer t' }, { fetchImpl: mockFetch });
  assert.equal(res.state, 'already');
  assert.match(res.msg, /服务端已处理/);
  assert.equal(statusCalls, 2);
});

test('runGrowth 全套 11 步端到端执行（含 AI 国际版、多端任务去重、补登、连登、抽奖实物提醒、开 Buddy、派出与真实余额）', async () => {
  const called = [];
  const mockFetch = async (url, init) => {
    const u = new URL(url);
    called.push({ host: u.host, path: u.pathname, mp: init.headers['X-Client-Platform'] || '' });
    const p = u.pathname;
    if (p === '/v2/activity/growth/buddy/travel/status') {
      return jsonRes({ code: 0, data: { state: 'arrived', record_id: 'rec-1', daily_limit_reached: false } });
    }
    if (p === '/v2/activity/growth/buddy/travel/claim') {
      return jsonRes({ code: 0, data: { reward_credit: 30 } });
    }
    if (p === '/v2/activity/growth/tasks') {
      const isMp = init.headers['X-Client-Platform'] === 'miniprogram';
      return jsonRes({
        code: 0,
        data: {
          tasks: isMp
            ? [{ task_code: 'mp_task', title: '小程序任务', accept_status: 'completed', reward_credit: 20, reward_energy: 1 }]
            : [
                { task_code: 'desk_new', title: '桌面新单', accept_status: 'not_accepted' },
                { task_code: 'desk_done', title: '桌面完成', accept_status: 'completed', reward_credit: 15, reward_energy: 2 },
              ],
        },
      });
    }
    if (p === '/v2/activity/growth/tasks/accept') {
      return jsonRes({ code: 0, data: { results: [{ task_code: 'desk_new', status: 'ok' }] } });
    }
    if (p === '/v2/activity/growth/tasks/desk_done/claim') {
      return jsonRes({ code: 0, data: { credit: 15, energy: 2 } });
    }
    if (p === '/v2/activity/growth/tasks/mp_task/claim') {
      return jsonRes({ code: 0, data: { credit: 20, energy: 1 } });
    }
    if (p === '/activity/growth/tasks') {
      return jsonRes({ code: 0, data: { tasks: [{ code: 'lv_2', title: 'Lv2', status: 'completed', reward_credit: 25 }] } });
    }
    if (p === '/activity/growth/tasks/lv_2/claim') {
      return jsonRes({ code: 0, data: { credit: 25 } });
    }
    if (p === '/billing/meter/check-gift-claimed') {
      return jsonRes({ code: 0, data: { active: true, claimed: false, credit_num: 100 } });
    }
    if (p === '/billing/meter/claim-gift') {
      return jsonRes({ code: 0, data: { credit: 100 } });
    }
    if (p === '/billing/meter/compensation-status') {
      return jsonRes({ code: 0, data: { active: false, claimed: true } });
    }
    if (p === '/v2/activity/workbuddy/banner') {
      return jsonRes({ code: 0, data: { activity_id: 'act_autumn' } });
    }
    if (p === '/portal/activity/tasks') {
      return jsonRes({
        code: 0,
        data: {
          tasks: [{ task_code: 'a1', title: '活动奖励', enabled: 1, target_count: 1, reward_credit: 40 }],
          progress: [{ task_code: 'a1', progress: 1, completed_at: '2026-10-10' }],
        },
      });
    }
    if (p === '/portal/activity/tasks/a1/claim') {
      return jsonRes({ code: 0, data: { credit: 40 } });
    }
    if (p === '/v2/activity/growth/streak') {
      return jsonRes({
        code: 0,
        data: { launch_date: '2026-06-17', makeup_cards: { balance: 2 }, streak: { days: 7, makeup_dates: [] } },
      });
    }
    if (p === '/v2/activity/growth/heatmap') {
      return jsonRes({
        code: 0,
        data: { today: { date: '2026-10-10' }, cells: [{ date: '2026-10-08', score: 0 }] },
      });
    }
    if (p === '/v2/activity/growth/makeup-cards/use') {
      return jsonRes({ code: 0, data: { makeup_cards: { balance: 1 } } });
    }
    if (p === '/v2/activity/growth/redeem/summary') {
      return jsonRes({ code: 0, data: { starter_status: 'available', advanced_status: 'available', legendary_status: 'locked' } });
    }
    if (p === '/v2/activity/growth/redeem') {
      const body = JSON.parse(init.body);
      if (body.tier === '14d') return jsonRes({ code: 403, msg: '连登天数不足' }, 403);
      return jsonRes({ code: 0, data: { credit_granted: 50, energy_granted: 2 } });
    }
    if (p === '/v2/activity/growth/lottery/chances') {
      return jsonRes({ code: 0, data: { balance: 2 } });
    }
    if (p === '/v2/activity/growth/lottery/draw') {
      return jsonRes({ code: 0, data: { prize_name: '限定杯子', need_address: true } });
    }
    if (p === '/v2/activity/growth/buddy/quota') {
      return jsonRes({ code: 0, data: { affordable: 1, max_open_count: 1 } });
    }
    if (p === '/v2/activity/growth/buddy/open') {
      return jsonRes({ code: 0, data: { buddy: '星际猫' } });
    }
    if (p === '/v2/activity/growth/buddy/travel/config') {
      return jsonRes({ code: 0, data: { locations: [{ id: 'loc-1', name: '雪山', duration_hours: 4 }] } });
    }
    if (p === '/v2/activity/growth/buddy/travel/depart') {
      return jsonRes({ code: 0, data: { location: { name: '雪山' }, duration_hours: 4 } });
    }
    if (p === '/v2/activity/growth/energy') {
      return jsonRes({ code: 0, data: { balance: 8 } });
    }
    if (p === '/billing/meter/get-user-resource-summary') {
      return jsonRes({ code: 0, data: { TotalCredits: 2888 } });
    }
    return jsonRes({ code: 0, data: {} });
  };

  const budget = new SubrequestBudget(42, { reserveForNotify: 4 });
  const out = await runGrowth(EDITIONS.ai, { Authorization: 'Bearer tok', 'X-User-Id': 'u1' }, { budget, fetchImpl: mockFetch });

  assert.equal(out.ok, true);
  assert.equal(out.partial, false);
  // 30(旅行) + 15(桌面) + 20(小程序) + 25(等级) + 100(新手礼包) + 40(act_autumn) + 40(campaign_reporter_2026) + 50(连登) = 320
  assert.equal(out.creditsGained, 320);
  assert.equal(out.remainingCredits, 2888);
  assert.equal(out.energy, 8);
  assert.match(out.report, /领旅行礼物 \+30/);
  assert.match(out.report, /补登 2026-10-08/);
  assert.match(out.report, /连登兑换「进阶」未解锁/);
  assert.match(out.report, /限定杯子（实物奖/);
  assert.match(out.report, /开 Buddy 盲盒 ×1（星际猫）/);
  assert.match(out.report, /派 Buddy 去雪山/);
  assert.ok(called.every((c) => c.host === 'www.workbuddy.ai'));
  assert.ok(budget.used <= 38, `预期子请求 <= 38，实际 ${budget.used}`);
});

test('runGrowth 在免费版预算耗尽时优雅收尾并保留已领积分与 partial 标记', async () => {
  const mockFetch = async (url) => {
    if (url.includes('/buddy/travel/status')) {
      return jsonRes({ code: 0, data: { state: 'arrived', record_id: 'r1' } });
    }
    if (url.includes('/buddy/travel/claim')) {
      return jsonRes({ code: 0, data: { reward_credit: 50 } });
    }
    return jsonRes({ code: 0, data: {} });
  };
  const budget = new SubrequestBudget(6, { reserveForNotify: 4 }); // 仅允许 2 次业务请求
  const out = await runGrowth(EDITIONS.cn, { Authorization: 'Bearer tok' }, { budget, fetchImpl: mockFetch });
  assert.equal(out.ok, true);
  assert.equal(out.creditsGained, 50);
  assert.equal(out.partial, true);
  assert.equal(budget.used, 2);
});
