import fs from 'node:fs';
import path from 'node:path';

// Estado em disco (volume). Escrita atomica: um corte de energia nao o estraga.
export class Store {
  constructor(dir) {
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, 'estado.json');
    const empty = { cursor: '', seen: [], sessionId: null, batch: null, sent: [], known: {}, busy: false, notes: [], checks: [], newsSeen: '' };
    // Um ficheiro estragado para o arranque: comecar do zero podia repetir envios.
    this.data = { ...empty, ...(fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, 'utf8')) : {}) };
  }
  save() {
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}
