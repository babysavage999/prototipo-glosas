// Finds the cause vocabulary accepted by POST /priorizacion.
// Sends the real 300 predictions (same risk labels as out/predictions.json) and tries one
// cause value at a time. Rejected payloads (HTTP 422) are not counted as submissions;
// it stops at the first accepted one and saves the full API response.
// Usage: API_TOKEN=... node src/probe-cause.js
import fs from 'node:fs';
import { submitPrioritization } from './api.js';

const results = JSON.parse(fs.readFileSync('out/predictions.json', 'utf8'));
const summary = JSON.parse(fs.readFileSync('out/summary.json', 'utf8'));

const CANDIDATES = [
  'cie10', 'codigo', 'codigo_cie10', 'diagnostico', 'CIE-10', 'cie-10', 'codificacion',
  'soporte', 'soporte_documental', 'falta_soporte', 'tarifa', 'tarifas', 'contrato', 'tarifa_contrato',
  'ninguna', 'ninguno', 'sin_riesgo',
];

for (const value of CANDIDATES) {
  const payload = {
    predicciones: results.map((r) => ({
      id: Number(r.id), riesgo: r.risk, prediccion: r.risk, clasificacion: r.risk, causa: value,
    })),
    tokens_entrada: summary.tokens.total_in,
    tokens_salida: summary.tokens.total_out,
  };
  const { status, data } = await submitPrioritization(payload);
  const detail = typeof data === 'object' ? JSON.stringify(data) : String(data);
  console.log(`${value} -> HTTP ${status} ${detail.slice(0, 300)}`);
  if (!(status === 422 && detail.includes('no es una causa'))) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    fs.writeFileSync(`out/probe-${stamp}.json`, JSON.stringify({ value, status, response: data }, null, 1));
    break;
  }
}
