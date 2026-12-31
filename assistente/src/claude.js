import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const TOOLS = ['ver_conversas', 'ler_conversa', 'ver_imagem', 'propor_respostas', 'pedir_confirmacao', 'ver_entregas', 'procurar_historico', 'guardar_correccao'].map((t) => `mcp__zn__${t}`);

export function buildInstructions(appDir, dataDir) {
  const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '');
  return [
    read(path.join(appDir, 'instrucoes.md')),
    read(path.join(appDir, 'conhecimento/como-responder.md')),
    read(path.join(dataDir, 'correccoes.md')),
    read(path.join(appDir, 'conhecimento/textos-aprovados.md')),
    `# O que ja fizeste com o dono\n\nIsto sao as tuas conversas com ele, completas. "CLAUDE" es tu. Os casos ja passaram: servem para continuares com o mesmo criterio e o mesmo tom.\n\n${read(path.join(dataDir, 'privado/historico-recente.md'))}`,
  ].filter(Boolean).join('\n\n---\n\n');
}

// Sem "--system-prompt-snapshot off", uma conversa retomada usa para sempre as
// instrucoes do primeiro dia e ignora as novas.
export const buildArgs = ({ model, instr, mcp, sessionId }) => ['-p', '--output-format', 'json', '--model', model,
  '--append-system-prompt-file', instr, '--system-prompt-snapshot', 'off',
  '--tools', '', '--strict-mcp-config', '--mcp-config', mcp, '--allowedTools', TOOLS.join(','), '--permission-mode', 'dontAsk', '--max-turns', '60',
  ...(sessionId ? ['--resume', sessionId] : [])];

// O que mudou desde a ultima versao que o assistente viu (novidades.md, a mais recente primeiro).
export function readNews(appDir, seen) {
  const f = path.join(appDir, 'novidades.md');
  if (!fs.existsSync(f)) return null;
  const all = fs.readFileSync(f, 'utf8').replace(/\r/g, '').split(/^## /m).slice(1).map((x) => { const [id, ...rest] = x.split('\n'); return { id: id.trim(), text: rest.join('\n').trim() }; });
  const i = all.findIndex((x) => x.id === seen);
  const fresh = i === -1 ? all.slice(0, 1) : all.slice(0, i);
  return fresh.length ? { id: fresh[0].id, text: fresh.map((x) => x.text).join('\n') } : null;
}

export class Claude {
  constructor({ bin = 'claude', model, dataDir, appDir, tools, timeoutMs = 15 * 60_000, extraEnv = {} }) {
    Object.assign(this, { bin, model, dataDir, appDir, tools, timeoutMs, extraEnv });
    this.work = path.join(dataDir, 'trabalho'); fs.mkdirSync(this.work, { recursive: true });
    this.home = path.join(dataDir, 'claude'); fs.mkdirSync(this.home, { recursive: true });
    fs.writeFileSync(path.join(this.home, 'settings.json'), JSON.stringify({ cleanupPeriodDays: 3650 }));
  }

  run(prompt, sessionId) {
    const instr = path.join(this.dataDir, 'instrucoes-completas.md');
    fs.writeFileSync(instr, buildInstructions(this.appDir, this.dataDir), { mode: 0o600 });
    const mcp = path.join(this.dataDir, 'mcp.json');
    fs.writeFileSync(mcp, JSON.stringify({ mcpServers: { zn: { type: 'http', url: this.tools.url, headers: { Authorization: 'Bearer ${ZN_TOOLS_TOKEN}' } } } }));
    const args = buildArgs({ model: this.model, instr, mcp, sessionId });
    // So o que o Claude precisa: a chave do Klaru fica de fora.
    const env = { ...Object.fromEntries(['PATH', 'HOME', 'LANG', 'TZ', 'SystemRoot', 'TEMP', 'TMP', 'CLAUDE_CODE_OAUTH_TOKEN'].filter((k) => process.env[k]).map((k) => [k, process.env[k]])),
      CLAUDE_CONFIG_DIR: this.home, DISABLE_AUTOUPDATER: '1', MAX_MCP_OUTPUT_TOKENS: '100000', MCP_TOOL_TIMEOUT: '200000', ZN_TOOLS_TOKEN: this.tools.token, ...this.extraEnv };
    return new Promise((resolve, reject) => {
      const p = spawn(this.bin, args, { cwd: this.work, env, stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '', err = '';
      const timer = setTimeout(() => { p.kill('SIGINT'); setTimeout(() => p.kill('SIGKILL'), 10_000).unref(); }, this.timeoutMs);
      p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
      p.on('error', (e) => { clearTimeout(timer); reject(e); });
      p.on('close', (code) => {
        clearTimeout(timer);
        let j = null; try { j = JSON.parse(out); } catch { /* sem resposta */ }
        if (!j || j.is_error || code !== 0) {
          const e = new Error(String(j?.result || err || `terminou com o codigo ${code}`).slice(0, 300));
          e.noSession = /no conversation found|session .*not found/i.test(e.message + err);
          return reject(e);
        }
        resolve({ text: String(j.result || '').trim(), sessionId: j.session_id });
      });
      p.stdin.on('error', () => {}); p.stdin.end(prompt);
    });
  }
}
