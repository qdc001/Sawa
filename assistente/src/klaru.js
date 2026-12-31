import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

// Ligacao ao Klaru. A chave fica so aqui: o processo do Claude nunca a ve.
export class Klaru {
  constructor(url, key) {
    this.url = `${url.replace(/\/$/, '')}/api/mcp`;
    this.headers = { Authorization: `Bearer ${key}` };
  }

  async tool(name, args) {
    const client = new Client({ name: 'klaru-assistente', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(this.url), { requestInit: { headers: this.headers } });
    try {
      await client.connect(transport);
      const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 180_000 });
      const text = r.content?.[0]?.text || '';
      let json = null;
      try { json = JSON.parse(text); } catch { /* erro em texto simples */ }
      return { ok: !r.isError, json, text, content: r.content || [] };
    } finally { await client.close().catch(() => {}); }
  }

  async http(method, path, body) {
    const r = await fetch(this.url + path, {
      method, signal: AbortSignal.timeout(120_000),
      headers: { ...this.headers, ...(body && { 'content-type': 'application/json' }) },
      ...(body && { body: JSON.stringify(body) }),
    });
    if (!r.ok) throw new Error(`Klaru respondeu ${r.status}`);
    return r.json();
  }

  inbox(after) { return this.http('GET', `/owner/inbox?after=${encodeURIComponent(after || '')}`); }
  async reply(text) {
    const r = await this.http('POST', '/owner/reply', { text });
    if (!r.sent) throw new Error('a mensagem ao dono nao saiu');
  }
}
