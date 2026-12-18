import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BudgetExhaustedError,
  DEFAULT_FREE_SOFT_LIMIT,
  SubrequestBudget,
  sortForRotation,
} from '../src/core/budget.js';

test('SubrequestBudget 默认免费版软上限并预留通知配额', () => {
  const b = SubrequestBudget.fromEnv({});
  assert.equal(b.limit, DEFAULT_FREE_SOFT_LIMIT);
  assert.equal(b.remaining(), DEFAULT_FREE_SOFT_LIMIT - 4);
  assert.equal(b.totalRemaining(), DEFAULT_FREE_SOFT_LIMIT);
});

test('SubrequestBudget 到达业务上限抛 BudgetExhaustedError，但仍保留通知配额', () => {
  const b = new SubrequestBudget(10, { reserveForNotify: 3 });
  assert.equal(b.remaining(), 7);
  for (let i = 0; i < 7; i++) b.acquire(1);
  assert.equal(b.canAfford(1), false);
  assert.throws(() => b.acquire(1), BudgetExhaustedError);

  // 通知请求仍可使用预留的 3 次额度
  assert.equal(b.canAfford(3, { forNotify: true }), true);
  b.acquire(3, { forNotify: true });
  assert.equal(b.totalRemaining(), 0);
});

test('sortForRotation 优先未运行账号，再按上次运行时间从早到晚排序', () => {
  const list = [
    { id: 'a', lastGrowthRun: 200 },
    { id: 'b', lastGrowthRun: 0 },
    { id: 'c', lastGrowthRun: 100 },
    { id: 'd' },
  ];
  const sorted = sortForRotation(list, 'lastGrowthRun').map((x) => x.id);
  assert.deepEqual(sorted, ['b', 'd', 'c', 'a']);
});
