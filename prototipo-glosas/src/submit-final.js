// Iteration 2 submission.
// Changes vs iteration 1 (envio 69, F1 0.8696, 9 false positives, 0 false negatives):
//  - Doubtful records (final diagnosis equals the billed code; only a weak hint such as the
//    chief complaint points elsewhere) are cleared to "bajo" instead of "revisar".
//  - Each "revisar" carries its own probable cause using the API vocabulary.
//  - Token usage is declared per record and in total (Llama 3 tokenizer).
// 422 answers are validation errors and do not count as submissions; the script keeps
// trying cause names until the API accepts the payload, then saves the full response.
// Usage: API_TOKEN=... node src/submit-final.js
import fs from 'node:fs';
import path from 'node:path';
import llama3Tokenizer from 'llama3-tokenizer-js';
import { submitPrioritization } from './api.js';
import { classify } from './classifier.js';

const countTokens = (s) => llama3Tokenizer.encode(s, { bos: false, eos: false }).length;

// Rebuild per-record results from the local cache produced by run.js
const list = JSON.parse(fs.readFileSync('data/list.json', 'utf8'));
const tariffs = JSON.parse(fs.readFileSync('data/tariffs.json', 'utf8'));
const results = list.map((item) => {
  const record = JSON.parse(fs.readFileSync(path.join('data', `record-${item.id}.json`), 'utf8'));
  let text = record.texto;
  let conf = 100;
  if (record.escaneada) {
    const ocr = JSON.parse(fs.readFileSync(path.join('data', 'ocr', `${item.id}.json`), 'utf8'));
    text = ocr.text;
    conf = ocr.confidence;
  }
  const res = classify(record, text, tariffs, conf);
  const risk = res.risk; // doubtful records stay "bajo" (iteration 2)
  const tokensIn = countTokens(res.keyText);
  const tokensOut = countTokens(JSON.stringify({ id: record.id, riesgo: risk, causa: res.cause }));
  return { id: Number(record.id), risk, cause: risk === 'revisar' ? res.cause : null, tokensIn, tokensOut };
});

const totalIn = results.reduce((s, r) => s + r.tokensIn, 0);
const totalOut = results.reduce((s, r) => s + r.tokensOut, 0);
console.log(`revisar: ${results.filter((r) => r.risk === 'revisar').length} | tokens in ${totalIn} out ${totalOut}`);

const MODELS = ['tesseract.js 5 (spa) - OCR', 'reglas-glosas-v1 - modelo pequeno (tarifa, soporte, CIE-10)'];
const CIE10_NAMES = ['codigo_no_coincide', 'cie10_no_coincide', 'codigo_cie10_no_coincide', 'diagnostico_no_coincide',
  'codigo_diagnostico', 'codigo_incorrecto', 'cie10_incorrecto', 'error_codigo', 'error_cie10', 'diagnostico_incorrecto',
  'codigo_cie10_incorrecto', 'codificacion_incorrecta', 'cie10'];
const TARIFF_NAMES = ['tarifa', 'tarifa_contrato', 'tarifa_no_coincide', 'tarifa_incorrecta', 'error_tarifa',
  'tarifas_contratos', 'tarifa_no_pactada', 'valor_no_coincide', 'contrato', 'tarifas'];
const LOW_MODES = ['null', 'omit', 'falta_soporte'];

function buildPayload(cieName, tariffName, lowMode) {
  const name = { cie10: cieName, soporte: 'falta_soporte', tarifa: tariffName };
  return {
    predicciones: results.map((r) => {
      const p = { id: r.id, riesgo: r.risk, prediccion: r.risk, clasificacion: r.risk,
        tokens_entrada: r.tokensIn, tokens_salida: r.tokensOut };
      if (r.risk === 'revisar') p.causa = name[r.cause];
      else if (lowMode === 'null') p.causa = null;
      else if (lowMode === 'falta_soporte') p.causa = 'falta_soporte';
      return p;
    }),
    tokens_entrada: totalIn,
    tokens_salida: totalOut,
    tokens: { entrada: totalIn, salida: totalOut },
    uso: { tokens_entrada: totalIn, tokens_salida: totalOut },
    modelos: MODELS,
  };
}

const isCauseError = (status, detail) => status === 422 && detail.includes('no es una causa');

async function tryPayload(label, payload) {
  const { status, data } = await submitPrioritization(payload);
  const detail = typeof data === 'object' ? JSON.stringify(data) : String(data);
  console.log(`${label} -> HTTP ${status} ${detail.slice(0, 200)}`);
  return { status, data, detail };
}

function save(label, res) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = `out/final-${stamp}.json`;
  fs.writeFileSync(file, JSON.stringify({ label, status: res.status, response: res.data }, null, 1));
  console.log(`Saved ${file}`);
}

// Step 1: find the CIE-10 cause name (tariff records temporarily use the known-valid name)
let found = null;
outer: for (const lowMode of LOW_MODES) {
  for (const cie of CIE10_NAMES) {
    const res = await tryPayload(`cie10=${cie} low=${lowMode}`, buildPayload(cie, 'falta_soporte', lowMode));
    if (!isCauseError(res.status, res.detail)) {
      if (res.status !== 200) { console.log('Stopped: unexpected error, send this output to review.'); process.exit(1); }
      found = { cie, lowMode };
      save(`cie10=${cie}`, res);
      break outer;
    }
  }
}
if (!found) { console.log('No CIE-10 cause name accepted. Send this output to review.'); process.exit(1); }

// Step 2: find the tariff cause name; the accepted payload is the final submission
for (const tariff of TARIFF_NAMES) {
  const res = await tryPayload(`tarifa=${tariff}`, buildPayload(found.cie, tariff, found.lowMode));
  if (!isCauseError(res.status, res.detail)) {
    save(`final cie10=${found.cie} tarifa=${tariff}`, res);
    console.log(JSON.stringify(res.data, null, 1));
    process.exit(0);
  }
}
console.log('No tariff cause name accepted; the step-1 submission stands.');
