// Relatorio "bonito" (modelo aprovado: faixa verde escura, quadros de numeros, tabelas com cores).
// Usado quando doc.style === 'brand' (por agora: o relatorio semanal de um colaborador).
import PDFDocument from 'pdfkit';
import {
  AlignmentType, BorderStyle, Document, Footer, Packer, PageNumber, PageOrientation, Paragraph, ShadingType, Table, TableCell, TableRow, TextRun,
  VerticalAlign, WidthType,
} from 'docx';
import type { ReportCell, ReportDoc, ReportTable } from './reportDoc';

const C = {
  dark: '0F3D3E', teal: '0F766E', kicker: '99F6E4', light: 'CCFBF1', text: '1E293B', muted: '64748B', faint: '94A3B8',
  line: 'E2E8F0', border: 'CBD5E1', zebra: 'F8FAFC', kpi: 'F1F5F9',
};
const cellText = (v: ReportCell) => (v === null || v === undefined || v === '' ? '—' : String(v));

// Cor das "pilulas": ICT (verde >= 75, amarelo 50-74, vermelho < 50) e estados das sessoes.
export function pillColor(v: ReportCell): { bg: string; fg: string } | null {
  if (typeof v === 'number') return v >= 75 ? { bg: 'D1FAE5', fg: '065F46' } : v >= 50 ? { bg: 'FEF3C7', fg: '92400E' } : { bg: 'FEE2E2', fg: '991B1B' };
  if (v === 'Feita') return { bg: 'D1FAE5', fg: '065F46' };
  if (v === 'Não feita') return { bg: 'FEE2E2', fg: '991B1B' };
  if (v === 'Sem ICT' || v === 'Por marcar') return { bg: 'E2E8F0', fg: '475569' };
  return null;
}
export const kpiColor = (v: number | null) => (v === null ? C.dark : v >= 75 ? '059669' : v >= 50 ? 'D97706' : 'DC2626');

// ---------- Word ----------
export async function renderStyledDocx(doc: ReportDoc): Promise<Buffer> {
  const none = { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' };
  const noBorders = { top: none, bottom: none, left: none, right: none, insideHorizontal: none, insideVertical: none };
  const run = (text: string, o: any = {}) => new TextRun({ text, size: 20, color: C.text, ...o });
  const children: (Paragraph | Table)[] = [];

  // Faixa do cabecalho
  const [d1, d2] = doc.meta || [];
  const band = (paras: Paragraph[], align: any) => new TableCell({
    shading: { type: ShadingType.CLEAR, fill: C.dark, color: 'auto' }, borders: noBorders as any,
    margins: { top: 220, bottom: 200, left: 280, right: 280 }, verticalAlign: VerticalAlign.CENTER,
    children: paras.map((p) => p), width: { size: align === AlignmentType.RIGHT ? 55 : 45, type: WidthType.PERCENTAGE },
  });
  children.push(new Table({
    width: { size: 100, type: WidthType.PERCENTAGE }, borders: noBorders as any,
    rows: [new TableRow({ children: [
      band([
        new Paragraph({ children: [run((doc.brand || '').toUpperCase(), { size: 16, color: C.kicker, characterSpacing: 30 })] }),
        new Paragraph({ children: [run(doc.title, { size: 40, bold: true, color: 'FFFFFF' })] }),
        new Paragraph({ children: [run(doc.subtitle, { size: 24, color: C.light })] }),
      ], AlignmentType.LEFT),
      band([d1, d2].filter(Boolean).map((m) => {
        const [k, ...rest] = m!.split(': ');
        return new Paragraph({ alignment: AlignmentType.RIGHT, spacing: { after: 40 }, children: [run(`${k}  `, { size: 17, color: C.kicker }), run(rest.join(': '), { size: 17, color: C.light })] });
      }), AlignmentType.RIGHT),
    ] })],
  }));
  children.push(new Paragraph({ spacing: { after: 160 }, children: [] }));

  // Quadros de numeros
  if (doc.kpis?.length) {
    const gap = { style: BorderStyle.SINGLE, size: 24, color: 'FFFFFF' };
    children.push(new Table({
      width: { size: 100, type: WidthType.PERCENTAGE }, borders: noBorders as any,
      rows: [new TableRow({ children: doc.kpis.map((k) => new TableCell({
        shading: { type: ShadingType.CLEAR, fill: C.kpi, color: 'auto' },
        borders: { top: { style: BorderStyle.SINGLE, size: 18, color: k.color || C.teal }, bottom: none, left: gap, right: gap },
        margins: { top: 100, bottom: 100, left: 140, right: 140 },
        width: { size: Math.floor(100 / doc.kpis!.length), type: WidthType.PERCENTAGE },
        children: [
          new Paragraph({ children: [run(k.label, { size: 16, color: C.muted })] }),
          new Paragraph({ children: [run(k.value, { size: 36, bold: true, color: k.color || C.dark }), ...(k.sub ? [run(` ${k.sub}`, { size: 18, color: C.muted })] : [])] }),
        ],
      })) })],
    }));
  }

  for (const s of doc.sections) {
    children.push(new Paragraph({
      spacing: { before: 320, after: 140 }, border: { bottom: { style: BorderStyle.SINGLE, size: 12, color: C.teal, space: 4 } },
      children: [run(s.heading, { size: 26, bold: true, color: C.dark })],
    }));
    if (s.intro) children.push(new Paragraph({ spacing: { after: 100 }, children: [run(s.intro, { size: 17, color: C.muted })] }));
    for (const p of s.paragraphs || []) {
      children.push(new Paragraph({
        alignment: AlignmentType.JUSTIFIED, spacing: { after: 120, line: 300 }, indent: { left: 200 },
        border: { left: { style: BorderStyle.SINGLE, size: 18, color: C.teal, space: 10 } },
        children: [run(p, { size: 21 })],
      }));
    }
    for (const t of s.tables || []) children.push(...docxTable(t, run, noBorders));
  }

  if (doc.signature) {
    children.push(new Paragraph({ spacing: { before: 600 }, children: [run('Assinatura: ______________________________________', { size: 20, color: '475569' })] }));
  }
  const d = new Document({
    creator: 'Klaru CRM', title: doc.title,
    styles: { default: { document: { run: { font: 'Arial' } } } },
    sections: [{
      properties: { page: { size: { orientation: PageOrientation.PORTRAIT }, margin: { top: 600, bottom: 700, left: 700, right: 700 } } },
      footers: {
        default: new Footer({ children: [new Paragraph({ alignment: AlignmentType.RIGHT, children: [
          run(`Gerado em ${doc.generatedAt} · página `, { size: 15, color: C.faint }),
          new TextRun({ children: [PageNumber.CURRENT], size: 15, color: C.faint }),
          run(' de ', { size: 15, color: C.faint }),
          new TextRun({ children: [PageNumber.TOTAL_PAGES], size: 15, color: C.faint }),
        ] })] }),
      },
      children,
    }],
  });
  return Packer.toBuffer(d);
}

function docxTable(t: ReportTable, run: (text: string, o?: any) => TextRun, noBorders: any): (Paragraph | Table)[] {
  const out: (Paragraph | Table)[] = [];
  if (t.title) out.push(new Paragraph({ spacing: { before: 160, after: 80 }, children: [run(t.title, { size: 20, bold: true, color: C.dark })] }));
  if (!t.rows.length) {
    out.push(new Paragraph({ children: [run(t.empty || 'Nada a registar.', { italics: true, size: 19, color: C.muted })] }));
    return out;
  }
  const pills = new Set(t.pills || []);
  const num = new Set(t.numeric || []);
  const line = { style: BorderStyle.SINGLE, size: 4, color: C.line };
  const none = { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' };
  const cell = (v: ReportCell, i: number, head: boolean, zebra: boolean) => {
    const pill = !head && pills.has(i) ? pillColor(v) : null;
    return new TableCell({
      shading: head ? { type: ShadingType.CLEAR, fill: C.dark, color: 'auto' } : pill ? { type: ShadingType.CLEAR, fill: pill.bg, color: 'auto' } : zebra ? { type: ShadingType.CLEAR, fill: C.zebra, color: 'auto' } : undefined,
      borders: { top: none, left: none, right: none, bottom: head ? none : line },
      margins: { top: 70, bottom: 70, left: 100, right: 100 },
      ...(t.widths ? { width: { size: t.widths[i], type: WidthType.PERCENTAGE } } : {}),
      children: [new Paragraph({
        alignment: pills.has(i) ? AlignmentType.CENTER : num.has(i) ? AlignmentType.RIGHT : AlignmentType.LEFT,
        children: [run(cellText(v), { size: 18, bold: head || !!pill, color: head ? 'FFFFFF' : pill ? pill.fg : C.text })],
      })],
    });
  };
  out.push(new Table({
    width: { size: 100, type: WidthType.PERCENTAGE }, borders: noBorders,
    rows: [
      new TableRow({ tableHeader: true, children: t.columns.map((c, i) => cell(c, i, true, false)) }),
      ...t.rows.map((r, k) => new TableRow({ cantSplit: true, children: r.map((v, i) => cell(v, i, false, k % 2 === 1)) })),
    ],
  }));
  if (t.note) out.push(new Paragraph({ spacing: { before: 60 }, children: [run(t.note, { size: 15, color: C.muted })] }));
  return out;
}

// ---------- PDF ----------
export function renderStyledPdf(doc: ReportDoc): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const pdf = new PDFDocument({ size: 'A4', margins: { top: 40, bottom: 48, left: 40, right: 40 }, bufferPages: true });
    const chunks: Buffer[] = [];
    pdf.on('data', (c) => chunks.push(c));
    pdf.on('end', () => resolve(Buffer.concat(chunks)));
    pdf.on('error', reject);
    const hex = (c: string) => `#${c}`;
    const left = pdf.page.margins.left;
    const width = pdf.page.width - left - pdf.page.margins.right;
    const bottom = () => pdf.page.height - pdf.page.margins.bottom;
    const ensure = (h: number) => { if (pdf.y + h > bottom()) { pdf.addPage(); pdf.y = pdf.page.margins.top; } };

    // Faixa do cabecalho (ate a borda da pagina)
    const bandH = 96;
    pdf.rect(0, 0, pdf.page.width, bandH).fill(hex(C.dark));
    pdf.font('Helvetica').fontSize(8).fillColor(hex(C.kicker)).text((doc.brand || '').toUpperCase(), left, 24, { characterSpacing: 1.2, lineBreak: false });
    pdf.font('Helvetica-Bold').fontSize(22).fillColor('#FFFFFF').text(doc.title, left, 36, { lineBreak: false });
    pdf.font('Helvetica').fontSize(12).fillColor(hex(C.light)).text(doc.subtitle, left, 64, { lineBreak: false });
    let my = 40;
    for (const m of doc.meta || []) {
      const [k, ...rest] = m.split(': ');
      const val = rest.join(': ');
      pdf.font('Helvetica').fontSize(9);
      const wv = pdf.widthOfString(val), wk = pdf.widthOfString(`${k}  `);
      const x = left + width - wv - wk;
      pdf.fillColor(hex(C.kicker)).text(`${k}  `, x, my, { lineBreak: false });
      pdf.fillColor(hex(C.light)).text(val, x + wk, my, { lineBreak: false });
      my += 15;
    }
    pdf.y = bandH + 18;

    // Quadros de numeros
    if (doc.kpis?.length) {
      const gap = 8, n = doc.kpis.length, w = (width - gap * (n - 1)) / n, h = 50, y = pdf.y;
      doc.kpis.forEach((k, i) => {
        const x = left + i * (w + gap);
        pdf.rect(x, y, w, h).fill(hex(C.kpi));
        pdf.rect(x, y, w, 3).fill(hex(k.color || C.teal));
        pdf.font('Helvetica').fontSize(8).fillColor(hex(C.muted)).text(k.label, x + 10, y + 10, { width: w - 20, lineBreak: false });
        pdf.font('Helvetica-Bold').fontSize(18).fillColor(hex(k.color || C.dark)).text(k.value, x + 10, y + 23, { lineBreak: false });
        if (k.sub) {
          const vw = pdf.widthOfString(k.value);
          pdf.font('Helvetica').fontSize(9).fillColor(hex(C.muted)).text(k.sub, x + 10 + vw + 4, y + 31, { lineBreak: false });
        }
      });
      pdf.y = y + h + 6;
    }

    for (const s of doc.sections) {
      ensure(60);
      pdf.y += 8;
      pdf.font('Helvetica-Bold').fontSize(12.5).fillColor(hex(C.dark)).text(s.heading, left, pdf.y, { width });
      const ly = pdf.y + 2;
      pdf.moveTo(left, ly).lineTo(left + width, ly).lineWidth(1.4).strokeColor(hex(C.teal)).stroke();
      pdf.y = ly + 8;
      if (s.intro) { pdf.font('Helvetica').fontSize(8.5).fillColor(hex(C.muted)).text(s.intro, left, pdf.y, { width }); pdf.y += 4; }
      if (s.paragraphs?.length) {
        for (const p of s.paragraphs) {
          pdf.font('Helvetica').fontSize(10.5);
          const h = pdf.heightOfString(p, { width: width - 14, align: 'justify', lineGap: 2.5 });
          ensure(h + 6);
          const y0 = pdf.y;
          pdf.fillColor(hex(C.text)).text(p, left + 14, y0, { width: width - 14, align: 'justify', lineGap: 2.5 });
          pdf.rect(left, y0 - 1, 3, h + 1).fill(hex(C.teal));
          pdf.y = y0 + h + 7;
        }
      }
      for (const t of s.tables || []) pdfTable(pdf, t, left, width, ensure);
    }

    if (doc.signature) {
      ensure(34);
      pdf.y += 18;
      pdf.font('Helvetica').fontSize(10).fillColor('#475569').text('Assinatura: ______________________________________', left, pdf.y, { width });
    }

    const range = pdf.bufferedPageRange();
    for (let i = 0; i < range.count; i++) {
      pdf.switchToPage(range.start + i);
      const mb = pdf.page.margins.bottom;
      pdf.page.margins.bottom = 0;
      const fy = pdf.page.height - 30;
      pdf.moveTo(left, fy - 6).lineTo(left + width, fy - 6).lineWidth(0.4).strokeColor(hex(C.border)).stroke();
      pdf.font('Helvetica').fontSize(7.5).fillColor(hex(C.faint))
        .text(`${doc.brand || ''} · ${doc.title} · ${doc.subtitle}`, left, fy, { width: width / 2, lineBreak: false })
        .text(`Gerado em ${doc.generatedAt} · página ${i + 1} de ${range.count}`, left + width / 2, fy, { width: width / 2, align: 'right', lineBreak: false });
      pdf.page.margins.bottom = mb;
    }
    pdf.end();
  });
}

function pdfTable(pdf: PDFKit.PDFDocument, t: ReportTable, left: number, width: number, ensure: (h: number) => void) {
  const hex = (c: string) => `#${c}`;
  if (t.title) { ensure(30); pdf.font('Helvetica-Bold').fontSize(10).fillColor(hex(C.dark)).text(t.title, left, pdf.y, { width }); pdf.y += 3; }
  if (!t.rows.length) {
    pdf.font('Helvetica-Oblique').fontSize(9).fillColor(hex(C.muted)).text(t.empty || 'Nada a registar.', left, pdf.y, { width });
    pdf.y += 6;
    return;
  }
  const size = 8.5, pad = 4;
  const pills = new Set(t.pills || []);
  const num = new Set(t.numeric || []);
  let widths: number[];
  if (t.widths) widths = t.widths.map((w) => (w / 100) * width);
  else {
    pdf.font('Helvetica').fontSize(size);
    const want = t.columns.map((c, i) => {
      let w = pdf.widthOfString(c) + 2 * pad;
      for (const r of t.rows.slice(0, 200)) w = Math.max(w, Math.min(pdf.widthOfString(cellText(r[i])) + 2 * pad + (pills.has(i) ? 12 : 0), 240));
      return Math.max(w, 36);
    });
    const total = want.reduce((a, b) => a + b, 0);
    widths = want.map((w) => (w / total) * width);
  }
  const rowH = (cells: string[], bold: boolean) => {
    pdf.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(size);
    return Math.max(...cells.map((c, i) => pdf.heightOfString(c, { width: widths[i] - 2 * pad }))) + 2 * pad + 1;
  };
  const drawRow = (raw: ReportCell[] | string[], head: boolean, zebra: boolean) => {
    const cells = raw.map((v) => cellText(v as ReportCell));
    const h = rowH(cells, head);
    const y = pdf.y;
    if (head) pdf.rect(left, y, width, h).fill(hex(C.dark));
    else if (zebra) pdf.rect(left, y, width, h).fill(hex(C.zebra));
    let x = left;
    cells.forEach((c, i) => {
      const pill = !head && pills.has(i) ? pillColor(raw[i] as ReportCell) : null;
      if (pill) {
        pdf.font('Helvetica-Bold').fontSize(size - 0.5);
        const pw = Math.min(pdf.widthOfString(c) + 14, widths[i] - 4);
        const px = x + (widths[i] - pw) / 2;
        pdf.roundedRect(px, y + pad - 2.5, pw, size + 5, (size + 5) / 2).fill(hex(pill.bg));
        pdf.fillColor(hex(pill.fg)).text(c, px, y + pad, { width: pw, align: 'center', lineBreak: false });
      } else {
        pdf.font(head ? 'Helvetica-Bold' : 'Helvetica').fontSize(size).fillColor(head ? '#FFFFFF' : hex(C.text))
          .text(c, x + pad, y + pad, { width: widths[i] - 2 * pad, align: pills.has(i) ? 'center' : num.has(i) ? 'right' : 'left' });
      }
      x += widths[i];
    });
    if (!head) pdf.moveTo(left, y + h).lineTo(left + width, y + h).lineWidth(0.4).strokeColor(hex(C.line)).stroke();
    pdf.x = left;
    pdf.y = y + h;
  };
  ensure(rowH(t.columns, true) + 22);
  drawRow(t.columns, true, false);
  t.rows.forEach((r, k) => {
    const h = rowH(r.map(cellText), false);
    if (pdf.y + h > pdf.page.height - pdf.page.margins.bottom) { pdf.addPage(); pdf.y = pdf.page.margins.top; drawRow(t.columns, true, false); }
    drawRow(r, false, k % 2 === 1);
  });
  if (t.note) { pdf.y += 3; pdf.font('Helvetica').fontSize(7.5).fillColor(hex(C.muted)).text(t.note, left, pdf.y, { width }); }
  pdf.y += 4;
}
