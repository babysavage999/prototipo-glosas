// LLM stage (optional): only for doubtful records. Any OpenAI-compatible endpoint works,
// e.g. Ollama (`ollama serve`, model llama3.1:8b) or vLLM on the AWS g6.xlarge of chapter 4.
// Set LLM_URL (e.g. http://localhost:11434/v1) and LLM_MODEL. Extended reasoning is not used.
const LLM_URL = process.env.LLM_URL;
const LLM_MODEL = process.env.LLM_MODEL || 'llama3.1:8b';

export const llmEnabled = () => Boolean(LLM_URL);

const SYSTEM = `You audit Colombian clinical records before billing. Answer ONLY with JSON:
{"risk":"bajo"|"revisar","cause":"cie10"|"soporte"|"tarifa"|null,"evidence":"<short quote>"}.
"revisar" when the billed CIE-10 code does not match the diagnosis that explains the case,
when a billed service lacks supporting documents, or when the value differs from the contract.`;

export async function askLlm(record, keyText) {
  const user = `Billed CIE-10: ${record.cie10_facturado}. EPS: ${record.eps}. ` +
    `Procedure: ${record.procedimiento}. Value: ${record.valor_cop} COP.\n\n${keyText}`;
  const res = await fetch(`${LLM_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: LLM_MODEL,
      temperature: 0,
      messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: user }],
    }),
  });
  const data = await res.json();
  const content = data.choices?.[0]?.message?.content || '{}';
  let parsed;
  try { parsed = JSON.parse(content.match(/\{[\s\S]*\}/)?.[0] || '{}'); } catch { parsed = {}; }
  return {
    risk: parsed.risk === 'bajo' ? 'bajo' : 'revisar', // unparsable answer -> human reviews
    cause: parsed.cause || null,
    evidence: parsed.evidence || '',
    prompt: SYSTEM + '\n' + user,
    completion: content,
    usage: data.usage || null,
  };
}
