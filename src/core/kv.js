/**
 * 命名空间隔离 KV 封装
 * 所有平台与通知共用一个 KV 绑定（env.KV），通过前缀隔离数据。
 * 保持与 workbuddy-trae-checkin 相同的键前缀（trae:/wb:/qoder:/notify:），方便平滑迁移。
 */

export function kvNamespace(env, prefix) {
  const kv = env?.KV;
  if (!kv) {
    const fail = () => {
      throw new Error('未绑定 KV 命名空间：请到 Worker 设置 → Bindings 添加名为 KV 的 KV Namespace');
    };
    return { get: fail, put: fail, delete: fail };
  }
  return {
    get: (k, opt) => kv.get(prefix + k, opt),
    put: (k, v, opt) => kv.put(prefix + k, v, opt),
    delete: (k) => kv.delete(prefix + k),
  };
}

export function createAccountStore(prefix, hkdfInfo) {
  const INDEX_KEY = 'index:accounts';
  const acctKey = (id) => `acct:${id}`;
  return {
    kv(env) {
      return kvNamespace(env, prefix);
    },
    async listMeta(env) {
      const raw = await this.kv(env).get(INDEX_KEY);
      if (!raw) return [];
      try {
        const arr = JSON.parse(raw);
        return Array.isArray(arr) ? arr : [];
      } catch {
        return [];
      }
    },
    async saveMeta(env, list) {
      await this.kv(env).put(INDEX_KEY, JSON.stringify(list));
    },
    async getAccount(env, id, openFn) {
      const raw = await this.kv(env).get(acctKey(id));
      if (!raw) return null;
      return openFn(env, raw, hkdfInfo);
    },
    async putAccount(env, acct, sealFn) {
      await this.kv(env).put(acctKey(acct.id), await sealFn(env, acct, hkdfInfo));
    },
    async deleteAccount(env, id) {
      await this.kv(env).delete(acctKey(id));
      const list = (await this.listMeta(env)).filter((m) => m.id !== id);
      await this.saveMeta(env, list);
    },
  };
}
