// Descarga las cotizaciones de la página Mercados y las deja en JSON para que el widget las lea.
// La lista de activos sale del propio index.html. Uso: node cotizaciones.mjs carpeta [carpeta-anterior]
import fs from 'node:fs';
import path from 'node:path';

const [out, previous] = process.argv.slice(2);
const html = fs.readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
const source = html.match(/const UNIVERSES = (\{[\s\S]*?\n {12}\});/)[1];
const universes = new Function('return ' + source)();
const DAY = 86400;
const short = v => Number(v.toPrecision(7));

// A veces Yahoo devuelve la historia truncada a un solo día: entonces se pregunta de otra forma,
// y en último caso con velas semanales (fechadas al inicio de la semana, con el precio del viernes)
const QUERIES = ['range=5y&interval=1d', 'range=10y&interval=1d', 'range=5y&interval=1wk', 'range=10y&interval=1wk'];

// Futuro continuo sin historia: se usa el contrato al que apunta ("Cocoa May 27" -> CCK27.NYB)
function contractOf(symbol, meta) {
    const root = symbol.match(/^(\w+)=F$/)?.[1];
    const date = meta.shortName?.match(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\w*[ -]+(?:20)?(\d\d)\b/);
    if (!root || !date) return null;
    const month = 'FGHJKMNQUVXZ'['Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ').indexOf(date[1])];
    return `${root}${month}${date[2]}.${meta.exchangeName}`;
}

async function download(symbol) {
    let truncated = null;
    for (let attempt = 0; ; attempt++) {
        const query = QUERIES[attempt % QUERIES.length];
        try {
            const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?${query}`;
            const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(12000) });
            if (!res.ok) throw new Error('HTTP ' + res.status);
            const r = (await res.json()).chart.result[0];
            if (!(r.timestamp?.length >= 30)) {
                truncated = r.meta;
                throw new Error('historia truncada');
            }
            if (query.endsWith('1wk')) r.timestamp = r.timestamp.map(t => Math.min(t + 4.3 * DAY, Date.now() / 1000));
            return r;
        } catch (err) {
            if (attempt === 7) {
                const contract = truncated && contractOf(symbol, truncated);
                if (contract) return await download(contract);
                throw err;
            }
            await new Promise(r => setTimeout(r, 1000));
        }
    }
}

function summarize(symbol, r, adjusted) {
    const { meta } = r;
    const q = r.indicators.quote[0];
    const adj = adjusted && r.indicators.adjclose?.[0].adjclose;
    const bars = r.timestamp
        .map((t, i) => {
            // En fondos se descuentan los repartos de dividendos: si no, parecerían desplomes
            const k = adj && adj[i] > 0 && q.close[i] > 0 ? adj[i] / q.close[i] : 1;
            return { t, c: q.close[i] * k, h: (q.high[i] || q.close[i]) * k, l: (q.low[i] || q.close[i]) * k };
        })
        .filter(b => b.c > 0);
    const last = bars[bars.length - 1];
    const t = meta.regularMarketTime > 0 ? meta.regularMarketTime : last.t;
    const p = meta.regularMarketPrice > 0 ? meta.regularMarketPrice : last.c;
    const since = days => bars.filter(b => b.t >= t - days * DAY);
    const range = days => since(days).reduce(([hi, lo], b) => [Math.max(hi, b.h), Math.min(lo, b.l)], [p, p]).map(short);
    // Último cierre en o antes de la fecha; null si el activo no tiene tanta historia
    const ref = days => {
        const b = bars.filter(x => x.t <= t - days * DAY).pop();
        return b ? [b.t, short(b.c)] : null;
    };
    const year = since(366);
    const returns = year.slice(1).map((b, i) => Math.log(b.c / year[i].c));
    const mean = returns.reduce((s, x) => s + x, 0) / returns.length;
    const last200 = bars.slice(-200);
    // Una vela por semana (la última sesión de cada una) para los gráficos largos
    const week = b => Math.floor((b.t / DAY + 3) / 7);
    const weekly = since(1125).filter((b, i, a) => i === a.length - 1 || week(b) !== week(a[i + 1]));
    const pair = b => [b.t, short(b.c)];
    return {
        s: symbol, c: meta.currency, x: meta.exchangeName, p, t,
        // Cambio del día según la bolsa: en futuros compara el mismo contrato aunque el historial haya saltado de uno a otro
        y: !adjusted && Number.isFinite(meta.regularMarketChangePercent) ? meta.regularMarketChangePercent : null,
        r1: ref(365), r3: ref(1095), h1: range(366), h3: range(1098),
        sma: last200.length === 200 && meta.dataGranularity === '1d' ? short((p / (last200.reduce((s, b) => s + b.c, 0) / 200) - 1) * 100) : null,
        vol: returns.length > 60 ? short(Math.sqrt(returns.reduce((s, x) => s + (x - mean) ** 2, 0) / (returns.length - 1) * 252) * 100) : null,
        w: weekly.map(pair), d: since(190).map(pair)
    };
}

fs.mkdirSync(out, { recursive: true });
let failures = 0, total = 0;
for (const [id, group] of Object.entries(universes)) {
    if (group.engine === 'binance') continue; // Cripto se lee en directo desde el navegador
    let old = [];
    try { old = JSON.parse(fs.readFileSync(path.join(previous, id + '.json'), 'utf8')).rows; } catch { /* primera vez */ }
    const queue = group.assets.map(a => a.symbol);
    const rows = [];
    let fresh = 0;
    total += queue.length;
    await Promise.all(Array.from({ length: 4 }, async () => {
        while (queue.length) {
            const symbol = queue.shift();
            try {
                rows.push(summarize(symbol, await download(symbol), id === 'funds'));
                fresh++;
            } catch (err) {
                failures++;
                console.log(`${symbol}: ${err.message}`);
                const kept = old.find(r => r.s === symbol);
                if (kept && kept.w.length >= 30) rows.push(kept);
            }
        }
    }));
    if (!fresh) throw new Error(`Sin datos nuevos para ${id}: se conservan los anteriores`);
    fs.writeFileSync(path.join(out, id + '.json'), JSON.stringify({ at: Date.now(), rows }));
}
console.log(`${total - failures} de ${total} activos actualizados`);
