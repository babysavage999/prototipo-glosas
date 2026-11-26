// Pipeline of chapter 1 applied to the 300 sample records:
// download -> OCR (scanned) -> small model (rules) -> LLM (doubtful only, optional) -> submit.
// Usage:
//   API_TOKEN=... node src/run.js            # dry run: builds out/predictions.json, no submission
//   API_TOKEN=... node src/run.js --submit   # also submits (max 20 submissions per day)
import fs from 'node:fs';
import path from 'node:path';
import llama3Tokenizer from 'llama3-tokenizer-js';
import { listRecords, getRecord, getImage, getTariffs, submitPrioritization, sleep } from './api.js';
import { initOcr, ocrImage, closeOcr } from './ocr.js';
import { classify } from './classifier.js';
import { llmEnabled, askLlm } from './llm.js';

const SUBMIT = process.argv.includes('--submit');
const DATA = 'data';
const OUT = 'out';
for (const dir of [DATA, path.join(DATA, 'img'), path.join(DATA, 'ocr'), OUT]) fs.mkdirSync(dir, { recursive: true });

const countTokens = (s) => llama3Tokenizer.encode(s, { bos: false, eos: false }).length;
const countWords = (s) => s.split(/\s+/).filter(Boolean).length;

function cached(file, producer) {
  if (fs.existsSync(file)) return Promise.resolve(JSON.parse(fs.readFileSync(file, 'utf8')));
  return producer().then((v) => { fs.writeFileSync(file, JSON.stringify(v, null, 1)); return v; });
}

async function main() {
  console.log('1/5 Downloading list, records and tariffs...');
  const list = await cached(path.join(DATA, 'list.json'), listRecords);
  const tariffs = await cached(path.join(DATA, 'tariffs.json'), getTariffs);
  const records = [];
  for (const item of list) {
    records.push(await cached(path.join(DATA, `record-${item.id}.json`), () => getRecord(item.id)));
    await sleep(60);
  }
  console.log(`   ${records.length} records, ${records.filter((r) => r.escaneada).length} scanned`);

  console.log('2/5 OCR of scanned records (first run takes a few minutes)...');
  await initOcr();
  const texts = {};
  const ocrConf = {};
  for (const r of records) {
    if (!r.escaneada) { texts[r.id] = r.texto; continue; }
    const ocrFile = path.join(DATA, 'ocr', `${r.id}.json`);
    const result = await cached(ocrFile, async () => {
      const imgFile = path.join(DATA, 'img', `${r.id}.png`);
      if (!fs.existsSync(imgFile)) fs.writeFileSync(imgFile, await getImage(r.id));
      return ocrImage(fs.readFileSync(imgFile));
    });
    texts[r.id] = result.text;
    ocrConf[r.id] = result.confidence;
    process.stdout.write('.');
  }
  await closeOcr();
  console.log('');

  console.log('3/5 Small model (rules: tariff, support, CIE-10)...');
  const results = records.map((r) => classify(r, texts[r.id], tariffs, ocrConf[r.id] ?? 100));

  console.log('4/5 LLM stage for doubtful records...');
  let llmIn = 0;
  let llmOut = 0;
  for (const res of results.filter((x) => x.doubtful)) {
    const record = records.find((r) => r.id === res.id);
    if (llmEnabled()) {
      const ans = await askLlm(record, res.keyText);
      res.risk = ans.risk;
      res.cause = ans.cause || 'cie10';
      res.llm = ans.evidence;
      llmIn += ans.usage?.prompt_tokens ?? countTokens(ans.prompt);
      llmOut += ans.usage?.completion_tokens ?? countTokens(ans.completion);
    } else {
      // Iteration 2: without an LLM the final discharge diagnosis prevails (it matches the
      // billed code), so the record stays "bajo"; weak hints alone produced 9 false positives.
      res.risk = 'bajo';
    }
  }

  // Token accounting (Llama 3 tokenizer): what the pipeline actually read and wrote
  const predictions = results.map((r) => ({ id: r.id, historia_id: r.id, riesgo: r.risk, prediccion: r.risk, clasificacion: r.risk, causa: r.cause }));
  const smallIn = results.reduce((s, r) => s + countTokens(r.keyText), 0);
  const smallOut = countTokens(JSON.stringify(predictions));
  const tokensIn = smallIn + llmIn;
  const tokensOut = smallOut + llmOut;

  // Measurement for chapter 2: tokens per Spanish word on full text records (not OCR)
  const stats = {};
  for (const tipo of ['corta', 'hospitalizacion']) {
    const sample = records.filter((r) => !r.escaneada && r.tipo === tipo);
    const words = sample.reduce((s, r) => s + countWords(r.texto), 0);
    const toks = sample.reduce((s, r) => s + countTokens(r.texto), 0);
    const keyWords = results.filter((x) => sample.some((r) => r.id === x.id))
      .reduce((s, x) => s + countWords(x.keyText), 0);
    stats[tipo] = {
      records: sample.length, avg_words: Math.round(words / sample.length),
      tokens_per_word: +(toks / words).toFixed(3),
      key_sections_share_of_words: +(keyWords / words).toFixed(3),
    };
  }

  const summary = {
    total: results.length,
    revisar: results.filter((r) => r.risk === 'revisar').length,
    by_cause: results.reduce((a, r) => { if (r.cause) a[r.cause] = (a[r.cause] || 0) + 1; return a; }, {}),
    doubtful: results.filter((r) => r.doubtful).length,
    scanned_ocr: Object.keys(ocrConf).length,
    ocr_avg_confidence: +(Object.values(ocrConf).reduce((s, c) => s + c, 0) / Object.keys(ocrConf).length).toFixed(1),
    llm_used: llmEnabled(),
    tokens: { small_model_in: smallIn, small_model_out: smallOut, llm_in: llmIn, llm_out: llmOut, total_in: tokensIn, total_out: tokensOut },
    tokenizer_stats: stats,
  };
  fs.writeFileSync(path.join(OUT, 'predictions.json'), JSON.stringify(results.map(({ keyText, ...r }) => r), null, 1));
  fs.writeFileSync(path.join(OUT, 'summary.json'), JSON.stringify(summary, null, 1));
  console.log(JSON.stringify(summary, null, 1));

  if (!SUBMIT) { console.log('\n5/5 Dry run: nothing submitted. Use --submit to send.'); return; }

  console.log('5/5 Submitting the 300 predictions...');
  const payload = { predicciones: predictions, tokens_entrada: tokensIn, tokens_salida: tokensOut };
  const { status, data } = await submitPrioritization(payload);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  fs.writeFileSync(path.join(OUT, `submission-${stamp}.json`), JSON.stringify({ status, response: data, summary }, null, 1));
  console.log(`HTTP ${status}`);
  console.log(JSON.stringify(data, null, 1));
}

main().catch((e) => { console.error(e); process.exit(1); });
