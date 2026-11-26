# Prototipo — Priorización de glosas (Clínica Caribe Salud Integral)

Proyecto de Aula, Corte 3 · Arquitectura en la Nube · CUC 2026-2 · Equipo **Caribe-Glosas**

Aplica el flujo del Capítulo 1 a la muestra de 300 historias ficticias de la API del curso:

1. **Descarga** la lista, las 300 historias y las tarifas (`GET /api/clinica/...`). Todo queda en caché en `data/`.
2. **OCR** (Tesseract, modelo en español, en CPU) de las 60 historias escaneadas (`/imagen`).
3. **Modelo pequeño** (reglas, en `src/classifier.js`):
   - tarifa: compara `valor_cop` con el contrato de la EPS (`GET /tarifas`);
   - soporte: detecta frases de procedimiento facturado sin orden, nota o resultado;
   - CIE-10: compara el código facturado con el diagnóstico de egreso que explica el cuadro.
4. **LLM** (opcional, en `src/llm.js`) solo para las historias dudosas. Sirve cualquier endpoint compatible con OpenAI (Ollama o vLLM). Si no hay LLM configurado, la historia dudosa se marca `revisar` y la revisa el auditor.
5. **Envío** de las 300 predicciones juntas a `POST /api/clinica/priorizacion`, con los tokens de entrada y salida.

El auditor humano firma siempre; el prototipo solo ordena la cola de revisión.

## Requisitos

- Node.js 18 o superior
- Conexión a Internet (la primera ejecución descarga el modelo de OCR en español)

## Uso (Windows PowerShell)

```powershell
npm install
$env:API_TOKEN="<token del equipo>"
node src/run.js            # prueba: genera out/predictions.json y out/summary.json, no envía nada
node src/run.js --submit   # envía las 300 predicciones (máximo 20 envíos al día)
```

En Linux o macOS: `API_TOKEN=<token> node src/run.js --submit`

Con LLM local (opcional): `ollama pull llama3.1:8b`, y luego
`$env:LLM_URL="http://localhost:11434/v1"; $env:LLM_MODEL="llama3.1:8b"`.

## Salidas

- `out/summary.json`: conteos, confianza del OCR, tokens (tokenizador de Llama 3) y la medición de tokens por palabra en español.
- `out/predictions.json`: predicción, causa y evidencia por historia.
- `out/submission-<fecha>.json`: respuesta de la API (métricas, `envio_id`, `recibido_en` y código de verificación).

No subas el token al repositorio. `data/` y `out/` están en `.gitignore`.
