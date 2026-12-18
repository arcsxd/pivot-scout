// Relatório de pontos capturados num período: planilha (CSV para Excel),
// página para imprimir/salvar em PDF e KML.
import { formatLatLng } from './export.js';

const fmt = (iso) =>
  iso ? new Date(iso).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';

/** Totais por equipe, operador e fazenda. */
export function summarize(rows) {
  const count = (key) => {
    const m = new Map();
    for (const r of rows) {
      const k = r[key] || '—';
      m.set(k, (m.get(k) || 0) + 1);
    }
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  };
  const gps = rows.filter((r) => r.source !== 'map' && r.accuracy_m != null);
  const avg = gps.length ? gps.reduce((s, r) => s + Number(r.accuracy_m), 0) / gps.length : null;
  return {
    total: rows.length,
    byTeam: count('team_label'),
    byOperator: count('operator'),
    byFarm: count('farm'),
    byMap: rows.filter((r) => r.source === 'map').length,
    avgAccuracy: avg,
  };
}

/** CSV com ";" e BOM: abre certo no Excel em português. */
export function toCSV(rows) {
  const head = ['Pivot', 'Latitude', 'Longitude', 'Lat, long', 'Precisão (m)', 'Origem', 'Fazenda', 'Equipe', 'Operador', 'Capturado em', 'Enviado em', 'ID'];
  const esc = (v) => {
    const s = String(v ?? '');
    return /[";\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const num = (n, d) => (n == null || n === '' ? '' : Number(n).toFixed(d).replace('.', ','));
  const lines = rows.map((r) =>
    [
      r.name,
      num(r.lat, 7),
      num(r.lng, 7),
      formatLatLng(r.lat, r.lng),
      r.source === 'map' ? '' : num(r.accuracy_m, 1),
      r.source === 'map' ? 'Mapa' : 'GPS',
      r.farm || '',
      r.team_label || '',
      r.operator || '',
      fmt(r.captured_at),
      fmt(r.uploaded_at),
      r.id,
    ]
      .map(esc)
      .join(';'),
  );
  return '\ufeff' + [head.join(';'), ...lines].join('\r\n') + '\r\n';
}

const h = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** Página de relatório pronta para imprimir ou salvar como PDF. */
export function toPrintableHTML(rows, { title, period }) {
  const s = summarize(rows);
  const table = (pairs) => pairs.map(([k, v]) => `<tr><td>${h(k)}</td><td class="n">${v}</td></tr>`).join('');
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>${h(title)}</title>
<style>
  @page { size: A4; margin: 14mm; }
  body { font: 12px/1.45 system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif; color: #1c190f; margin: 0; }
  header { display: flex; justify-content: space-between; align-items: flex-end; border-bottom: 3px solid #e0a000; padding-bottom: 10px; margin-bottom: 14px; }
  h1 { font-size: 20px; margin: 0; } h2 { font-size: 13px; text-transform: uppercase; letter-spacing: .1em; margin: 18px 0 6px; color: #7a5600; }
  .muted { color: #6e6758; }
  .kpis { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; }
  .kpi { border: 1px solid #e3dccb; border-radius: 10px; padding: 8px 10px; } .kpi b { display: block; font-size: 20px; }
  .cols { display: grid; grid-template-columns: repeat(3, 1fr); gap: 14px; }
  table { width: 100%; border-collapse: collapse; } td, th { border-bottom: 1px solid #ece6d6; padding: 4px 6px; text-align: left; vertical-align: top; }
  th { font-size: 10px; text-transform: uppercase; letter-spacing: .06em; color: #6e6758; } .n { text-align: right; font-variant-numeric: tabular-nums; }
  .mono { font-family: ui-monospace, Menlo, Consolas, monospace; white-space: nowrap; }
  tr { break-inside: avoid; }
</style></head><body>
<header><div><h1>${h(title)}</h1><div class="muted">${h(period)}</div></div><div class="muted">Gerado em ${h(fmt(new Date().toISOString()))}</div></header>
<div class="kpis">
  <div class="kpi"><span class="muted">Pontos</span><b>${s.total}</b></div>
  <div class="kpi"><span class="muted">Equipes</span><b>${s.byTeam.length}</b></div>
  <div class="kpi"><span class="muted">Marcados no mapa</span><b>${s.byMap}</b></div>
  <div class="kpi"><span class="muted">Precisão média (GPS)</span><b>${s.avgAccuracy == null ? '—' : `±${s.avgAccuracy.toFixed(1)} m`}</b></div>
</div>
<div class="cols">
  <div><h2>Por equipe</h2><table>${table(s.byTeam)}</table></div>
  <div><h2>Por operador</h2><table>${table(s.byOperator)}</table></div>
  <div><h2>Por fazenda</h2><table>${table(s.byFarm)}</table></div>
</div>
<h2>Pontos</h2>
<table><thead><tr><th>Pivot</th><th>Lat, long (ponta)</th><th class="n">Precisão</th><th>Fazenda</th><th>Equipe · operador</th><th>Capturado</th></tr></thead><tbody>
${rows
  .map(
    (r) => `<tr><td>${h(r.name)}</td><td class="mono">${h(formatLatLng(r.lat, r.lng))}</td><td class="n">${r.source === 'map' ? 'Mapa' : r.accuracy_m != null ? `±${h(r.accuracy_m)} m` : '—'}</td><td>${h(r.farm || '')}</td><td>${h([r.team_label, r.operator].filter(Boolean).join(' · '))}</td><td>${h(fmt(r.captured_at))}</td></tr>`,
  )
  .join('')}
</tbody></table>
<script>addEventListener('load', () => setTimeout(() => print(), 300));</script>
</body></html>`;
}
