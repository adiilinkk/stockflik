require('dotenv').config();

const axios = require('axios');

// ── NSE Headers ───────────────────────────────────────────────────────────────

const NSE_HEADERS = {
  'User-Agent':      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
  'Accept':          'application/json, text/plain, */*',
  'Accept-Language': 'en-US,en;q=0.9',
  'Accept-Encoding': 'gzip, deflate, br',
  'Connection':      'keep-alive',
  'Referer':         'https://www.nseindia.com/',
  'Cookie':          '',
};

// ── getNSECookies ─────────────────────────────────────────────────────────────

async function getNSECookies() {
  console.log('[marketData] Step 1: Fetching NSE session cookies...');
  try {
    const res = await axios.get('https://www.nseindia.com', {
      headers: NSE_HEADERS,
      timeout: 15000,
    });

    const rawCookies = res.headers['set-cookie'];
    if (!rawCookies || rawCookies.length === 0) {
      console.log('[marketData] Step 1: No cookies returned — continuing with empty cookie string');
      return '';
    }

    const cookieString = rawCookies.map((c) => c.split(';')[0]).join('; ');
    console.log(`[marketData] Step 1: Cookies acquired (${rawCookies.length} cookies)`);
    return cookieString;
  } catch (err) {
    console.log(`[marketData] Step 1: Cookie fetch failed — ${err.message}. Continuing without cookies.`);
    return '';
  }
}

// ── NSE GET helper ────────────────────────────────────────────────────────────

async function nseGet(url, cookies) {
  const { data } = await axios.get(url, {
    headers: { ...NSE_HEADERS, Cookie: cookies },
    timeout: 15000,
  });
  return data;
}

// ── Yahoo Finance helper ──────────────────────────────────────────────────────

function parseYahoo(data) {
  try {
    const result = data?.chart?.result?.[0];
    const meta   = result?.meta;
    if (!meta) return null;

    const price        = meta.regularMarketPrice       ?? null;
    const prevClose    = meta.chartPreviousClose       ?? meta.previousClose ?? null;
    const changePct    = (price != null && prevClose != null && prevClose !== 0)
                           ? parseFloat((((price - prevClose) / prevClose) * 100).toFixed(2))
                           : null;

    return {
      price,
      change_pct: changePct,
      as_of: Number.isFinite(Number(meta.regularMarketTime)) ? new Date(Number(meta.regularMarketTime) * 1000).toISOString() : null,
      source: 'Yahoo Finance chart API',
    };
  } catch {
    return null;
  }
}

async function yahooGet(url) {
  const { data } = await axios.get(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0',
      Accept: 'application/json',
    },
    timeout: 12000,
  });
  return data;
}

// ── fetchMarketData ───────────────────────────────────────────────────────────

async function fetchMarketData() {
  const result = {
    nifty: {
      prev_close:  null,
      pre_open:    null,
      change:      null,
      change_pct:  null,
    },
    global: {
      sp500:      { price: null, change_pct: null },
      nasdaq:     { price: null, change_pct: null },
      nikkei:     { price: null, change_pct: null },
      gift_nifty: { price: null, change_pct: null },
    },
    gainers:    [],
    losers:     [],
    vix:        null,
    fetched_at: null,
    sources: ['NSE India public endpoints', 'Yahoo Finance chart API'],
    fii_dii: null,
  };

  // ── Step 1: NSE Cookies ─────────────────────────────────────────────────────

  const cookies = await getNSECookies();

  // ── Step 2: Nifty Pre-Open ──────────────────────────────────────────────────

  console.log('[marketData] Step 2: Fetching Nifty pre-open data...');
  try {
    const data = await nseGet(
      'https://www.nseindia.com/api/market-data-pre-open?key=NIFTY',
      cookies
    );

    // The response has a `data` array; find the NIFTY index entry
    const entries = data?.data ?? [];
    const niftyRow = entries.find(
      (e) =>
        e?.metadata?.symbol === 'NIFTY' ||
        e?.metadata?.identifier === 'NIFTY' ||
        e?.metadata?.indexName === 'Nifty 50'
    );

    if (niftyRow) {
      const meta = niftyRow.metadata ?? niftyRow;
      result.nifty.prev_close = meta.previousClose   ?? meta.prevClose ?? null;
      result.nifty.pre_open   = meta.lastPrice       ?? meta.last      ?? null;
      result.nifty.change     = meta.change          ?? null;
      result.nifty.change_pct = meta.pChange         ?? meta.perChange ?? null;
      result.nifty.as_of = meta.lastUpdateTime ?? meta.timestamp ?? null;
      result.nifty.source = 'NSE India pre-open endpoint';
      console.log(
        `[marketData] Step 2: Nifty pre-open = ${result.nifty.pre_open}, ` +
        `change = ${result.nifty.change_pct}%`
      );
    } else {
      // Fallback: some responses embed the index summary at top level
      const summary = data?.Indicatives ?? data?.indexClose;
      if (summary) {
        result.nifty.prev_close = summary.previousClose ?? null;
        result.nifty.pre_open   = summary.lastPrice     ?? null;
        result.nifty.change     = summary.change        ?? null;
        result.nifty.change_pct = summary.pChange       ?? null;
        console.log('[marketData] Step 2: Nifty data extracted from summary field');
      } else {
        console.log('[marketData] Step 2: NIFTY row not found in pre-open response');
      }
    }
  } catch (err) {
    console.log(`[marketData] Step 2: Failed — ${err.message}`);
  }

  // ── Step 3: Top Gainers ─────────────────────────────────────────────────────

  console.log('[marketData] Step 3: Fetching top gainers...');
  try {
    const data = await nseGet(
      'https://www.nseindia.com/api/live-analysis-variations?index=gainers',
      cookies
    );

    const rawG = data?.data?.data ?? data?.data ?? data ?? [];
    const rows = Array.isArray(rawG) ? rawG : [];
    result.gainers = rows
      .filter((s) => s && typeof s.symbol === 'string' && Number.isFinite(Number(s.perChange ?? s.pChange)))
      .sort((a, b) => Number(b.perChange ?? b.pChange) - Number(a.perChange ?? a.pChange))
      .slice(0, 5)
      .map((s) => {
        return { symbol: s.symbol, change_pct: Number(s.perChange ?? s.pChange), as_of: data?.timestamp ?? data?.data?.timestamp ?? null, source: 'NSE India live-analysis endpoint' };
      });

    console.log(`[marketData] Step 3: Gainers — ${result.gainers.map((row) => row.symbol).join(', ')}`);
  } catch (err) {
    console.log(`[marketData] Step 3: Failed — ${err.message}`);
  }

  // ── Step 4: Top Losers ──────────────────────────────────────────────────────

  console.log('[marketData] Step 4: Fetching top losers...');
  try {
    const data = await nseGet(
      'https://www.nseindia.com/api/live-analysis-variations?index=losers',
      cookies
    );

    const rawL = data?.data?.data ?? data?.data ?? data ?? [];
    const rows = Array.isArray(rawL) ? rawL : [];
    result.losers = rows
      .filter((s) => s && typeof s.symbol === 'string' && Number.isFinite(Number(s.perChange ?? s.pChange)))
      .sort((a, b) => Number(a.perChange ?? a.pChange) - Number(b.perChange ?? b.pChange))
      .slice(0, 5)
      .map((s) => {
        return { symbol: s.symbol, change_pct: Number(s.perChange ?? s.pChange), as_of: data?.timestamp ?? data?.data?.timestamp ?? null, source: 'NSE India live-analysis endpoint' };
      });

    console.log(`[marketData] Step 4: Losers — ${result.losers.map((row) => row.symbol).join(', ')}`);
  } catch (err) {
    console.log(`[marketData] Step 4: Failed — ${err.message}`);
  }

  // ── Step 5: Global Markets (Yahoo Finance) ──────────────────────────────────

  console.log('[marketData] Step 5: Fetching global markets from Yahoo Finance...');

  const yahooTargets = [
    { key: 'sp500',      url: 'https://query1.finance.yahoo.com/v8/finance/chart/%5EGSPC?interval=1d&range=2d',  label: 'S&P 500'    },
    { key: 'nasdaq',     url: 'https://query1.finance.yahoo.com/v8/finance/chart/%5EIXIC?interval=1d&range=2d',  label: 'Nasdaq'     },
    { key: 'nikkei',     url: 'https://query1.finance.yahoo.com/v8/finance/chart/%5EN225?interval=1d&range=2d',  label: 'Nikkei'     },
    // Yahoo symbol ^NSEI is Nifty 50, not GIFT Nifty. Leave GIFT Nifty unavailable.
  ];

  for (const target of yahooTargets) {
    try {
      const raw    = await yahooGet(target.url);
      const parsed = parseYahoo(raw);

      if (parsed) {
        result.global[target.key] = parsed;
        console.log(
          `[marketData] Step 5: ${target.label} = ${parsed.price} (${parsed.change_pct}%)`
        );
      } else {
        console.log(`[marketData] Step 5: ${target.label} — could not parse response`);
      }
    } catch (err) {
      console.log(`[marketData] Step 5: ${target.label} failed — ${err.message}`);
    }
  }

  // ── Step 6: India VIX ───────────────────────────────────────────────────────

  console.log('[marketData] Step 6: Fetching India VIX...');
  try {
    const data = await nseGet(
      'https://www.nseindia.com/api/allIndices',
      cookies
    );

    const vixEntry = (data?.data ?? []).find(
      (e) => e.indexSymbol === 'INDIA VIX' || e.index === 'INDIA VIX'
    );

    if (vixEntry) {
      result.vix = { value: vixEntry.lastPrice ?? vixEntry.last ?? null, as_of: vixEntry.lastUpdateTime ?? vixEntry.timestamp ?? null, source: 'NSE India all-indices endpoint' };
      console.log(`[marketData] Step 6: India VIX = ${result.vix.value}`);
    } else {
      console.log('[marketData] Step 6: INDIA VIX entry not found in allIndices response');
    }
  } catch (err) {
    console.log(`[marketData] Step 6: Failed — ${err.message}`);
  }

  // ── Done ────────────────────────────────────────────────────────────────────

  result.fetched_at = new Date().toISOString();
  console.log('[marketData] All steps complete. Returning market data.');
  return result;
}

module.exports = { fetchMarketData, parseYahoo };
