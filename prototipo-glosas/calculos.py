"""Calculations for chapters 2, 3 and 5 (Clinica Caribe Salud Integral).
Every input comes from the case data (section 2) or from a dated price source.
Run: python3 calculos.py [ratio_llama3] [ratio_o200k]
"""
import json, sys

# ---------- Case data (section 2) ----------
SHORT_N, HOSP_N = 12_000, 3_000
SHORT_WORDS, HOSP_WORDS = 1_500, 15_000
BILLING_COP = 18_000e6
FINAL_LOSS = 0.04
CAUSES = {"cie10": 0.45, "support": 0.30, "tariff": 0.25}
PEAK_SHARE, PEAK_DAYS = 0.60, 5
DAYS_MONTH = 30

# ---------- Measured tokenizer ratios (tokens per Spanish word) ----------
R_LLAMA = float(sys.argv[1]) if len(sys.argv) > 1 else 2.0
R_O200K = float(sys.argv[2]) if len(sys.argv) > 2 else 1.64

# ---------- Flow split (chapter 1) ----------
SPLIT = {  # share of each type: low risk / review directly / doubtful -> LLM
    "short": {"low": 0.60, "review": 0.25, "llm": 0.15},
    "hosp": {"low": 0.30, "review": 0.40, "llm": 0.30},
}
PROMPT_TOKENS = 800      # instructions + EPS rules + output schema
OUTPUT_TOKENS = 400      # JSON: risk, cause, suggested CIE-10, evidence quotes

# ---------- Prices (consulted 2026-11-26) ----------
TRM = 3_309.55           # COP per USD, TRM 18-nov-2026
G6_XL_HOUR = 0.8048      # USD/h on-demand us-east-1 (1x L4 24 GB)
G6_HOURS = 8 * DAYS_MONTH  # scheduled 8 h/day
EBS_GB, EBS_PRICE = 100, 0.08
VPN_HOUR, HOURS_MONTH = 0.05, 730
S3_GB, S3_PRICE = 50, 0.023
API_IN, API_OUT = 0.10, 0.50   # Claude Haiku 5.5, USD per million tokens (<=100K prompt)

# ---------- Throughput assumptions for Llama 3.1 8B FP8 on one L4 ----------
PREFILL_TPS, DECODE_TPS = 3_000, 300


def tokens():
    rows = {}
    for kind, n, words in (("short", SHORT_N, SHORT_WORDS), ("hosp", HOSP_N, HOSP_WORDS)):
        n_llm = n * SPLIT[kind]["llm"]
        tin = n_llm * (words * R_LLAMA + PROMPT_TOKENS)
        tout = n_llm * OUTPUT_TOKENS
        rows[kind] = {"histories_llm": n_llm, "input": tin, "output": tout,
                      "tokens_per_history": words * R_LLAMA + PROMPT_TOKENS}
    tin = sum(r["input"] for r in rows.values())
    tout = sum(r["output"] for r in rows.values())
    avg_day = 1 / DAYS_MONTH
    peak_day = PEAK_SHARE / PEAK_DAYS
    all_words = SHORT_N * SHORT_WORDS + HOSP_N * HOSP_WORDS
    return {
        "rows": rows, "input_month": tin, "output_month": tout,
        "input_avg_day": tin * avg_day, "input_peak_day": tin * peak_day,
        "output_avg_day": tout * avg_day, "output_peak_day": tout * peak_day,
        "peak_factor": peak_day / avg_day,
        "words_month": all_words,
        "small_model_tokens_month": all_words * R_LLAMA,
        "all_via_api_input": all_words * R_O200K + (SHORT_N + HOSP_N) * PROMPT_TOKENS,
    }


def costs(t):
    gpu_compute_h = t["input_month"] / PREFILL_TPS / 3600 + t["output_month"] / DECODE_TPS / 3600
    gpu = {
        "g6_xlarge": G6_XL_HOUR * G6_HOURS,
        "ebs": EBS_GB * EBS_PRICE,
        "vpn": VPN_HOUR * HOURS_MONTH,
        "s3": S3_GB * S3_PRICE,
    }
    gpu_total = sum(gpu.values())
    # API with same volume (input tokens re-measured with o200k-like ratio is not
    # applicable to Claude; we use the Llama count as conservative upper bound)
    api_llm = t["input_month"] / 1e6 * API_IN + t["output_month"] / 1e6 * API_OUT
    api_total = api_llm + gpu["vpn"] + gpu["s3"]
    return {"gpu_compute_hours": gpu_compute_h, "gpu_items": gpu, "gpu_total_usd": gpu_total,
            "gpu_24x7_usd": G6_XL_HOUR * HOURS_MONTH,
            "api_llm_usd": api_llm, "api_total_usd": api_total,
            "gpu_total_cop": gpu_total * TRM, "api_total_cop": api_total * TRM}


def memory():
    params = 8.03e9
    layers, kv_heads, head_dim = 32, 8, 128
    kv_per_token = 2 * layers * kv_heads * head_dim * 2  # K and V, fp16 bytes
    ctx = HOSP_WORDS * R_LLAMA + PROMPT_TOKENS + OUTPUT_TOKENS
    ctx_alloc = 32_768
    out = {}
    for name, bytes_per_w in (("FP16", 2), ("FP8/INT8", 1), ("INT4", 0.5)):
        w = params * bytes_per_w / 2**30
        kv = kv_per_token * ctx_alloc / 2**30
        overhead = 1.5
        out[name] = {"weights_gib": w, "kv_32k_gib": kv, "overhead_gib": overhead,
                     "total_gib": w + kv + overhead}
    return {"kv_bytes_per_token": kv_per_token, "hosp_context_tokens": ctx,
            "ctx_alloc": ctx_alloc, "by_quant": out, "l4_usable_gib": 22.35}


# ---------- ROI (chapter 5) ----------
MONTHLY_OTHER_COP = {"support_contract": 8_000_000, "backup_isp": 350_000}
INITIAL_COP = {"development_integration": 120_000_000, "labeling_overtime": 12_000_000,
               "it_training": 8_000_000}
# (attackable share, detection by the platform, correction before billing)
BASE = {
    "cie10": (0.70, 0.70, 0.90),    # real coding mismatch vs EPS disagreement
    "support": (0.60, 0.70, 0.80),  # document exists but was not attached
    "tariff": (0.50, 0.80, 0.90),   # clinic-side error; rules engine vs GET /tarifas
}


def roi(platform_cop):
    loss = BILLING_COP * FINAL_LOSS
    monthly_cost = platform_cop + sum(MONTHLY_OTHER_COP.values())
    initial = sum(INITIAL_COP.values())
    attackable = sum(loss * CAUSES[k] * v[0] for k, v in BASE.items())
    res = {"loss_month": loss, "attackable": attackable, "monthly_cost": monthly_cost, "initial": initial}
    for scen, factor in (("base", 1.0), ("pesimista", 0.5)):
        items = {}
        for cause, (att, det, corr) in BASE.items():
            items[cause] = loss * CAUSES[cause] * att * det * factor * corr
        saving = sum(items.values())
        net = saving - monthly_cost
        res[scen] = {"items": items, "saving": saving, "net": net,
                     "payback_months": initial / net if net > 0 else None,
                     "share_of_loss": saving / loss}
    return res


if __name__ == "__main__":
    t = tokens(); c = costs(t); m = memory(); r = roi(c["gpu_total_cop"])
    print(json.dumps({"ratios": [R_LLAMA, R_O200K], "tokens": t, "costs": c,
                      "memory": m, "roi": r}, indent=1, default=float))
