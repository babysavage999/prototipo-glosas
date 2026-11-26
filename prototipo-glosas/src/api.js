// Thin client for the clinic API (labs.proyectoasur.org/api/clinica)
const BASE = process.env.API_BASE || 'https://labs.proyectoasur.org';
const TOKEN = process.env.API_TOKEN;

if (!TOKEN) {
  console.error('Missing API_TOKEN. Run: API_TOKEN=<your token> node src/run.js');
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function request(path, { method = 'GET', body, raw = false } = {}) {
  for (let attempt = 1; attempt <= 5; attempt++) {
    const res = await fetch(BASE + path, {
      method,
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    // Retry only on throttling / transient server errors, never on POST validation errors
    if ((res.status === 429 || res.status >= 500) && method === 'GET') {
      await sleep(1500 * attempt);
      continue;
    }
    if (raw) return res;
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data };
  }
  throw new Error(`Request failed after retries: ${path}`);
}

export async function listRecords() {
  const all = [];
  for (let page = 1; ; page++) {
    const { status, data } = await request(`/api/clinica/historias?pagina=${page}&tam=100`);
    if (status !== 200) throw new Error(`List failed (${status}): ${JSON.stringify(data)}`);
    all.push(...data.historias);
    if (page >= data.paginas) break;
  }
  return all;
}

export async function getRecord(id) {
  const { status, data } = await request(`/api/clinica/historias/${id}`);
  if (status !== 200) throw new Error(`Record ${id} failed (${status})`);
  return data;
}

export async function getImage(id) {
  const res = await request(`/api/clinica/historias/${id}/imagen`, { raw: true });
  if (!res.ok) throw new Error(`Image ${id} failed (${res.status})`);
  return Buffer.from(await res.arrayBuffer());
}

export async function getTariffs() {
  const { status, data } = await request('/api/clinica/tarifas');
  if (status !== 200) throw new Error(`Tariffs failed (${status})`);
  return data;
}

export async function submitPrioritization(payload) {
  return request('/api/clinica/priorizacion', { method: 'POST', body: payload });
}

export { sleep };
