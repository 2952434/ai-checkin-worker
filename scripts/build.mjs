#!/usr/bin/env node
/**
 * 零依赖单文件打包脚本：
 * 将 src/ 下的模块化 ESM 代码按依赖拓扑打包为单文件 dist/worker.js，
 * 既可直接复制粘贴到 Cloudflare Workers 网页控制台部署，也可直接用于 wrangler deploy。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const entryRel = 'src/index.js';
const outFile = path.join(rootDir, 'dist', 'worker.js');

function normRel(absPath) {
  return path.relative(rootDir, absPath).split(path.sep).join('/');
}

const visited = new Set();
const order = [];
const sources = new Map();

const IMPORT_RE = /^import\s+([\s\S]*?)\s+from\s+['"]([^'"]+)['"];?\s*$/gm;

function visit(rel) {
  if (visited.has(rel)) return;
  visited.add(rel);
  const abs = path.join(rootDir, rel);
  const code = fs.readFileSync(abs, 'utf8');
  sources.set(rel, code);

  let m;
  IMPORT_RE.lastIndex = 0;
  while ((m = IMPORT_RE.exec(code)) !== null) {
    const spec = m[2];
    if (!spec.startsWith('.')) {
      throw new Error(`不允许外部依赖导入：${spec}（位于 ${rel}）`);
    }
    const targetAbs = path.resolve(path.dirname(abs), spec);
    visit(normRel(targetAbs));
  }
  order.push(rel);
}

function transformModule(rel, code) {
  const abs = path.join(rootDir, rel);
  const exportsList = [];

  // 1. 替换 import 语句
  let body = code.replace(IMPORT_RE, (_full, clause, spec) => {
    const targetRel = normRel(path.resolve(path.dirname(abs), spec));
    const trimmed = clause.trim();
    if (trimmed.startsWith('* as ')) {
      const alias = trimmed.slice(5).trim();
      return `const ${alias} = __req(${JSON.stringify(targetRel)});`;
    }
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      const inner = trimmed
        .slice(1, -1)
        .replace(/\bas\b/g, ':');
      return `const { ${inner} } = __req(${JSON.stringify(targetRel)});`;
    }
    return `const ${trimmed} = __req(${JSON.stringify(targetRel)}).default;`;
  });

  // 2. 替换具名 export 声明
  body = body.replace(/^export\s+(async\s+function|function|class)\s+([A-Za-z_$][\w$]*)/gm, (_m, kind, name) => {
    exportsList.push(name);
    return `${kind} ${name}`;
  });
  body = body.replace(/^export\s+(const|let|var)\s+([A-Za-z_$][\w$]*)/gm, (_m, kind, name) => {
    exportsList.push(name);
    return `${kind} ${name}`;
  });

  // 3. 替换 export default
  let hasDefault = false;
  body = body.replace(/^export\s+default\s+/gm, () => {
    hasDefault = true;
    return 'const __default_export__ = ';
  });

  const exportLines = exportsList.map((n) => `  __exports.${n} = ${n};`);
  if (hasDefault) exportLines.push('  __exports.default = __default_export__;');

  return `// ---- ${rel} ----\n__defs[${JSON.stringify(rel)}] = (__exports, __req) => {\n${body}\n${exportLines.join('\n')}\n};\n`;
}

visit(entryRel);

const banner = `/**
 * AI IDE 云端多账号自动签到 · Cloudflare Worker 单文件部署产物
 * 支持：Trae + WorkBuddy（国内版 / AI 国际版 + 成长中心全套）+ Qoder（国内版 / 国际版）
 * 通知：Telegram + QQ 官方机器人 + Server酱（Turbo / Server酱³）
 * 特性：针对 Cloudflare Workers 免费版 50 次 subrequest 限制设计的预算控制与分批轮转
 *
 * 由 scripts/build.mjs 自动生成，请勿直接手工修改本文件（修改 src/ 后运行 npm run build）
 */\n\n`;

const runtime = `const __defs = Object.create(null);
const __cache = Object.create(null);
function __req(id) {
  if (__cache[id]) return __cache[id];
  const mod = Object.create(null);
  __cache[id] = mod;
  __defs[id](mod, __req);
  return mod;
}
`;

const modulesCode = order.map((rel) => transformModule(rel, sources.get(rel))).join('\n');
const footer = `\nconst __entry = __req(${JSON.stringify(entryRel)});\nexport default __entry.default;\nexport const handleFetch = __entry.handleFetch;\nexport const runScheduled = __entry.runScheduled;\n`;

fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, banner + runtime + '\n' + modulesCode + footer, 'utf8');

const sizeKb = (fs.statSync(outFile).size / 1024).toFixed(1);
console.log(`Built ${normRel(outFile)} (${sizeKb} KB, ${order.length} modules)`);
