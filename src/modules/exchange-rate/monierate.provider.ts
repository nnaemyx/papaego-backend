/**
 * Monierate Market Rate Provider
 * ─────────────────────────────────────────────────────────────────────────────
 * Fetches live parallel-market FX rates from Monierate API:
 *   GET https://api.monierate.com/core/rates/latest.json
 *   Header: api_key: <MONIERATE_API_KEY>
 *
 * Docs: https://docs.monierate.com/concepts/markets
 * ─────────────────────────────────────────────────────────────────────────────
 */

const MONIERATE_BASE_URL = (process.env.MONIERATE_BASE_URL || "https://api.monierate.com").replace(/\/$/, "");
const MONIERATE_API_KEY =
    process.env.MONIERATE_API_KEY ||
    "3a2bda3a099516386b43618d23411ea5ed34433879233e73d34504ec63660d10";
const MONIERATE_MARKET = process.env.MONIERATE_MARKET || "parallel";

export interface MonierateRateResult {
    baseCurrency: string;
    quoteCurrency: string;
    bid: number;
    ask: number;
    mid: number;
    rateType: string;
    direction: "BASE_PER_QUOTE" | "QUOTE_PER_BASE";
    fetchedAt: Date;
    validUntil: Date;
    isStub: boolean;
    raw?: any;
}

interface CachedRatesPayload {
    fetchedAt: number;
    rates: Record<string, number>;
    market: string;
    timestamp: number;
}

let cachedPayload: CachedRatesPayload | null = null;
const CACHE_TTL_MS = 60_000; // 60 seconds

async function fetchLatestMonierateTable(): Promise<CachedRatesPayload> {
    if (cachedPayload && Date.now() - cachedPayload.fetchedAt < CACHE_TTL_MS) {
        return cachedPayload;
    }

    const url = `${MONIERATE_BASE_URL}/core/rates/latest.json`;
    const res = await fetch(url, {
        method: "GET",
        headers: {
            "api_key": MONIERATE_API_KEY,
            "Accept": "application/json",
        },
        signal: AbortSignal.timeout(10_000),
    });

    if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw new Error(`Monierate API HTTP ${res.status}: ${body || res.statusText}`);
    }

    const json: any = await res.json();
    const rates: Record<string, number> | undefined = json?.data?.rates;
    if (!rates || typeof rates !== "object") {
        throw new Error(`Unexpected Monierate response shape: ${JSON.stringify(json).slice(0, 200)}`);
    }

    cachedPayload = {
        fetchedAt: Date.now(),
        rates,
        market: json?.data?.market || MONIERATE_MARKET,
        timestamp: json?.data?.timestamp || Date.now(),
    };
    return cachedPayload;
}

const USD_STABLECOINS = new Set(["USDT", "USDC", "PYUSD", "DAI", "BUSD"]);
let cachedLunoUsdtNgn: { fetchedAt: number; bid: number; ask: number; mid: number } | null = null;

async function fetchLunoUsdtNgnFallback(): Promise<{ fetchedAt: number; bid: number; ask: number; mid: number }> {
    if (cachedLunoUsdtNgn && Date.now() - cachedLunoUsdtNgn.fetchedAt < CACHE_TTL_MS) {
        return cachedLunoUsdtNgn;
    }

    const res = await fetch("https://api.luno.com/api/1/ticker?pair=USDTNGN", {
        method: "GET",
        headers: { "Accept": "application/json" },
        signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
        throw new Error(`Luno API HTTP ${res.status}`);
    }
    const json: any = await res.json();
    const bid = Number(json?.bid);
    const ask = Number(json?.ask);
    const last = Number(json?.last_trade);
    const mid = Number.isFinite(bid) && Number.isFinite(ask) && bid > 0 && ask > 0
        ? parseFloat(((bid + ask) / 2).toFixed(4))
        : last;

    if (!mid || !Number.isFinite(mid) || mid <= 0) {
        throw new Error(`Luno returned invalid USDTNGN ticker: ${JSON.stringify(json)}`);
    }

    cachedLunoUsdtNgn = {
        fetchedAt: Date.now(),
        bid: Number.isFinite(bid) && bid > 0 ? bid : mid,
        ask: Number.isFinite(ask) && ask > 0 ? ask : mid,
        mid,
    };
    return cachedLunoUsdtNgn;
}

/**
 * Compute pair rate (how many `baseCurrency` per 1 `quoteCurrency`, e.g. NGN/USD = ~1505).
 * Monierate returns `rates[CODE]` = how many `CODE` per 1 USD.
 * Falls back to Luno USDT/NGN for NGN stablecoin pairs if Monierate is unavailable.
 */
export async function getMonierateRate(
    baseCurrency: string,
    quoteCurrency: string
): Promise<MonierateRateResult> {
    const base = baseCurrency.toUpperCase();
    const quote = quoteCurrency.toUpperCase();

    // Monierate indexes Chinese Yuan as "CNY" even when displayed as "RMB"
    const mapMonierateCode = (c: string) => (c === "RMB" ? "CNY" : c);
    const moniBase = mapMonierateCode(base);
    const moniQuote = mapMonierateCode(quote);

    try {
        const table = await fetchLatestMonierateTable();
        const basePerUsd = moniBase === "USD" ? 1 : Number(table.rates[moniBase]);
        const quotePerUsd = moniQuote === "USD" ? 1 : Number(table.rates[moniQuote]);

        if (!basePerUsd || !Number.isFinite(basePerUsd) || basePerUsd <= 0) {
            throw new Error(`Monierate missing rate for base currency: ${base}`);
        }
        if (!quotePerUsd || !Number.isFinite(quotePerUsd) || quotePerUsd <= 0) {
            throw new Error(`Monierate missing rate for quote currency: ${quote}`);
        }

        // e.g. NGN/USD = 1504.94 / 1 = 1504.94; NGN/CNY = 1504.94 / 6.7 = 224.62
        const mid = parseFloat((basePerUsd / quotePerUsd).toFixed(4));
        const fetchedAt = new Date(table.fetchedAt);
        const validUntil = new Date(table.fetchedAt + CACHE_TTL_MS);

        return {
            baseCurrency: base,
            quoteCurrency: quote,
            bid: mid,
            ask: mid,
            mid,
            rateType: `MONIERATE_${table.market.toUpperCase()}`,
            direction: "BASE_PER_QUOTE",
            fetchedAt,
            validUntil,
            isStub: false,
            raw: { market: table.market, timestamp: table.timestamp, basePerUsd, quotePerUsd },
        };
    } catch (moniErr: any) {
        if (base === "NGN" && USD_STABLECOINS.has(quote)) {
            console.warn(`⚠️  [Monierate] Failed for ${base}/${quote} (${moniErr.message}) — falling back to Luno USDTNGN`);
            const luno = await fetchLunoUsdtNgnFallback();
            return {
                baseCurrency: base,
                quoteCurrency: quote,
                bid: luno.bid,
                ask: luno.ask,
                mid: luno.mid,
                rateType: "LUNO_USDTNGN_FALLBACK",
                direction: "BASE_PER_QUOTE",
                fetchedAt: new Date(luno.fetchedAt),
                validUntil: new Date(luno.fetchedAt + CACHE_TTL_MS),
                isStub: false,
                raw: { source: "luno", ...luno },
            };
        }
        throw moniErr;
    }
}
