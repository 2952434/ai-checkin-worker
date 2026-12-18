import test from 'node:test';
import assert from 'node:assert/strict';
import {
  pickCampaigns,
  qoderWindowDay,
  regionOf,
  signinOne,
} from '../src/platforms/qoder.js';
import { b64encode } from '../src/core/crypto.js';

function createMemKv() {
  const map = new Map();
  return {
    async get(k) { return map.has(k) ? map.get(k) : null; },
    async put(k, v) { map.set(k, v); },
    async delete(k) { map.delete(k); },
  };
}

test('regionOf 正确区分国内版与国际版', () => {
  assert.equal(regionOf('cn').api, 'https://openapi.qoder.com.cn');
  assert.equal(regionOf('global').api, 'https://openapi.qoder.sh');
  assert.equal(regionOf('global').web, 'https://qoder.com');
});

test('qoderWindowDay 按北京时间 10:00 划分每日窗口', () => {
  // 2026-10-10 09:59:00 +08:00 -> 属于 2026-10-09 窗口
  const before = Date.parse('2026-10-10T01:59:00Z');
  // 2026-10-10 10:01:00 +08:00 -> 属于 2026-10-10 窗口
  const after = Date.parse('2026-10-10T02:01:00Z');
  assert.equal(qoderWindowDay(before), '2026-10-09');
  assert.equal(qoderWindowDay(after), '2026-10-10');
});

test('pickCampaigns 按 CLAIM_BENEFIT 优先于 VIEW_DETAILS 排序', () => {
  const res = pickCampaigns({
    campaigns: [
      { campaignId: 'c2', actionType: 'VIEW_DETAILS', claimStatus: 'CLAIMABLE', title: '营销' },
      { campaignId: 'c1', actionType: 'CLAIM_BENEFIT', claimStatus: 'CLAIMABLE', title: '每日100', benefit: { amount: 100 } },
      { campaignId: 'c3', actionType: 'CLAIM_BENEFIT', claimStatus: 'CLAIMED', benefit: { amount: 100 } },
    ],
  });
  assert.equal(res.claimable[0].campaignId, 'c1');
  assert.equal(res.claimed.length, 1);
});

test('signinOne 支持国际版 openapi.qoder.sh 且三件套齐全时附带 UMID 请求头', async () => {
  const seen = [];
  const mockFetch = async (url, init) => {
    seen.push({ url, headers: init.headers });
    if (url.endsWith('/claim')) {
      return new Response(JSON.stringify({ data: { benefit: { amount: 100 } } }), { status: 200 });
    }
    return new Response(
      JSON.stringify({
        campaigns: [{ campaignId: 'daily-1', actionType: 'CLAIM_BENEFIT', claimStatus: 'CLAIMABLE', benefit: { amount: 100 } }],
      }),
      { status: 200 }
    );
  };
  const env = {
    KV: createMemKv(),
    MASTER_KEY: b64encode(new Uint8Array(32).fill(7)),
  };
  const acct = {
    id: 'q1',
    label: 'Qoder Intl',
    region: 'global',
    accessToken: 'tok-123',
    refreshToken: 'rt-123',
    machineId: 'mid-1',
    machineToken: 'mt-1',
    machineCode: 'mc-1',
    machineType: '2',
  };
  const out = await signinOne(env, acct, { fetchImpl: mockFetch });
  assert.equal(out.state, 'checked');
  assert.equal(out.lastCredit, 100);
  assert.ok(seen[0].url.startsWith('https://openapi.qoder.sh/'));
  assert.equal(seen[0].headers['cosy-machinetoken'], 'mt-1');
  assert.equal(seen[0].headers['cosy-machinecode'], 'mc-1');
  assert.equal(seen[0].headers['cosy-machinetype'], '2');
});
