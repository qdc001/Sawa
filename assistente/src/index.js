import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Assistant } from './assistant.js';
import { Claude, readNews } from './claude.js';
import { Klaru } from './klaru.js';
import { Store } from './store.js';
import { startToolServer } from './tools.js';

const need = (k) => { const v = (process.env[k] || '').trim(); if (!v) { console.error(`Falta a variavel ${k}`); process.exit(1); } return v; };
const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = process.env.DATA_DIR || '/data';

const klaru = new Klaru(need('KLARU_URL'), need('KLARU_MCP_KEY'));
need('CLAUDE_CODE_OAUTH_TOKEN');
const store = new Store(dataDir);
const own = path.join(dataDir, 'correccoes.md');
if (!fs.existsSync(own)) fs.copyFileSync(path.join(appDir, 'conhecimento/correccoes.md'), own);
if (!fs.existsSync(path.join(dataDir, 'privado/historico-recente.md'))) console.warn('Aviso: falta privado/historico-recente.md; o assistente arranca sem o historico.');

const tools = await startToolServer({ klaru, store, dataDir });
const claude = new Claude({ model: process.env.CLAUDE_MODEL || 'claude-opus-5-6', dataDir, appDir, tools });
const assistant = new Assistant({ klaru, claude, store, news: readNews(appDir, store.data.newsSeen) });

let stop = false;
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { stop = true; });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let started = false, fails = 0;
while (!stop) {
  try {
    if (!started) { await assistant.start(); started = true; console.log('Assistente pronto.'); }
    await assistant.poll(); await assistant.recheck(); fails = 0;
  } catch (e) { fails++; if (fails === 1 || fails % 20 === 0) console.error(`[ligacao] ${e.message} (${fails}x)`); }
  await sleep(Math.min(4000 * 2 ** Math.min(fails, 4), 60_000));
}
process.exit(0);
