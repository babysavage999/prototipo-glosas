// "Small model" stage: deterministic rules + keyword scoring.
// Output per record: risk ("bajo" | "revisar"), probable cause and whether it is doubtful
// (doubtful records go to the LLM stage when one is configured).

const HEADERS = [
  'MOTIVO DE CONSULTA', 'ENFERMEDAD ACTUAL', 'ANTECEDENTES', 'EXAMEN FISICO',
  'LABORATORIOS', 'IMAGENES', 'DIAGNOSTICO', 'PROCEDIMIENTOS Y SOPORTES', 'PLAN',
  'FACTURACION', 'SIGNOS DE ALARMA', 'EVOLUCION', 'NOTA DE EVOLUCION', 'RESPONSABLE DE LA ATENCION',
];

// Sections that carry the billing signal; the rest (daily evolution notes) is mostly filler.
export const KEY_SECTIONS = ['MOTIVO DE CONSULTA', 'DIAGNOSTICO', 'PROCEDIMIENTOS Y SOPORTES', 'FACTURACION'];

export const normalize = (s) =>
  s.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[ \t]+/g, ' ');

// Split a record into sections using the known headers (robust to OCR blank-line noise)
export function splitSections(text) {
  const lines = normalize(text).split(/\r?\n/);
  const sections = {};
  let current = 'HEADER';
  for (const line of lines) {
    const clean = line.trim().toUpperCase().replace(/[^A-Z ]/g, '').trim();
    const header = HEADERS.find((h) => clean === h || (clean.startsWith(h) && clean.length - h.length <= 8));
    if (header) { current = header; continue; }
    sections[current] = (sections[current] || '') + line + '\n';
  }
  return sections;
}

const CODE_RE = /[A-Z]\d{2}(?:\.\d{1,3})?/g;

// Final discharge diagnosis code written in the DIAGNOSTICO section
export function finalDiagnosisCode(dx) {
  const explains = dx.match(/explica el cuadro es[^(]*\(\s*([A-Z]\d{2}(?:\.\d{1,3})?)\s*\)/i);
  if (explains) return explains[1];
  const documented = dx.match(/documentado como\s+([A-Z]\d{2}(?:\.\d{1,3})?)/i);
  if (documented) return documented[1];
  const codes = dx.match(CODE_RE) || [];
  return codes.length ? codes[codes.length - 1] : null;
}

// Phrases that state a billed service has no supporting document
const MISSING_SUPPORT_RE = new RegExp([
  'no se anexa', 'no se encuentra soporte', 'no registra la nota', 'sin que el expediente documente',
  'sin nota del procedimiento', 'no se adjunt', 'sin soporte', 'no se evidencia (la )?(orden|resultado|nota|soporte)',
].join('|'), 'i');

// Chief-complaint keywords per CIE-10 code, used to detect narrative vs billed-code mismatch
const COMPLAINT_KEYWORDS = {
  'S72.001': ['caida', 'cadera'],
  A09: ['deposiciones liquidas'],
  I10: ['cefalea occipital', 'cifras tensionales'],
  'N39.0': ['disuria', 'polaquiuria'],
  'J44.1': ['expectoracion en paciente con epoc', 'aumento de disnea'],
  'K35.80': ['fosa iliaca', 'periumbilical'],
  'G40.9': ['perdida de conciencia', 'tonico'],
  'R07.9': ['dolor toracico'],
  'K92.1': ['deposiciones negras'],
  'J18.9': ['tos productiva'],
  'E11.9': ['poliuria', 'polidipsia'],
  O80: ['contracciones uterinas'],
};

function complaintCode(motive) {
  const m = motive.toLowerCase();
  for (const [code, words] of Object.entries(COMPLAINT_KEYWORDS)) {
    if (words.some((w) => m.includes(w))) return code;
  }
  return null;
}

export function classify(record, text, tariffs, ocrConfidence = 100) {
  const sections = splitSections(text);
  const dx = sections.DIAGNOSTICO || '';
  const support = sections['PROCEDIMIENTOS Y SOPORTES'] || '';
  const motive = sections['MOTIVO DE CONSULTA'] || '';

  const reasons = [];
  // 1) Tariff check against the contract (no AI needed)
  const tariff = tariffs.eps?.[record.eps]?.[record.procedimiento];
  if (!tariff) reasons.push({ cause: 'tarifa', detail: 'procedure not in EPS contract' });
  else if (tariff.valor_cop !== record.valor_cop) {
    reasons.push({ cause: 'tarifa', detail: `billed ${record.valor_cop} vs contract ${tariff.valor_cop}` });
  }
  // 2) Missing documentary support (searched in the whole record)
  if (MISSING_SUPPORT_RE.test(normalize(text))) {
    reasons.push({ cause: 'soporte', detail: (support.trim() || 'missing-support phrase in record').slice(0, 160) });
  }
  // 3) CIE-10: billed code vs final diagnosis in the record
  const dxCode = finalDiagnosisCode(dx);
  if (dxCode && dxCode !== record.cie10_facturado) {
    reasons.push({ cause: 'cie10', detail: `billed ${record.cie10_facturado} vs record ${dxCode}` });
  }

  // Doubtful signals: not conclusive by rules alone
  const doubts = [];
  if (!dxCode) doubts.push('diagnosis code not found');
  if (/descart/i.test(dx) && dxCode === record.cie10_facturado) doubts.push('discarded diagnosis mentioned');
  const cc = complaintCode(motive);
  if (cc && cc !== record.cie10_facturado && dxCode === record.cie10_facturado) {
    doubts.push(`chief complaint suggests ${cc}`);
  }
  if (ocrConfidence < 70) doubts.push(`low OCR confidence ${ocrConfidence.toFixed(0)}`);

  const risk = reasons.length ? 'revisar' : 'bajo';
  return {
    id: record.id,
    risk,
    cause: reasons[0]?.cause || null,
    reasons,
    doubtful: reasons.length === 0 && doubts.length > 0,
    doubts,
    dxCode,
    keyText: KEY_SECTIONS.map((s) => `${s}\n${(sections[s] || '').trim()}`).join('\n\n'),
  };
}
