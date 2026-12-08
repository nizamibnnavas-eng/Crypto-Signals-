// Crypto signals (Expo / React Native, Android + iOS)
// Educational tool: signals are not financial advice.
import { useEffect, useState } from 'react';
import {
  FlatList,
  Image,
  Linking,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';

const COINS = ['BTCUSDT', 'ETHUSDT'];
const FRAMES = ['15m', '1h', '4h', '1d'];
const FEEDS = [
  ['CoinDesk', 'https://www.coindesk.com/arc/outboundfeeds/rss/'],
  ['Cointelegraph', 'https://cointelegraph.com/rss'],
];

const FRAME_CONFIG = {
  '15m': { candles: 2500, horizon: 8, warmup: 60 },
  '1h':  { candles: 1800, horizon: 6, warmup: 60 },
  '4h':  { candles: 1000, horizon: 5, warmup: 60 },
  '1d':  { candles: 900,  horizon: 3, warmup: 60 },
};

const clamp = (x, min, max) => Math.max(min, Math.min(max, x));

// Pre-computes EMA series in O(n)
function calcEmaSeries(values, period) {
  const k = 2 / (period + 1);
  const out = new Array(values.length);
  out[0] = values[0];
  for (let i = 1; i < values.length; i++) {
    out[i] = values[i] * k + out[i - 1] * (1 - k);
  }
  return out;
}

// Pre-computes Wilder-smoothed RSI series in O(n)
function calcRsiSeries(values, period = 14) {
  const out = new Array(values.length).fill(50);
  let up = 0;
  let down = 0;
  for (let i = 1; i < values.length; i++) {
    const d = values[i] - values[i - 1];
    const w = i <= period ? i : period;
    up += (Math.max(d, 0) - up) / w;
    down += (Math.max(-d, 0) - down) / w;
    out[i] = up + down ? (100 * up) / (up + down) : 50;
  }
  return out;
}

// Pre-computes all indicator arrays once so backtesting avoids array slicing
function precomputeIndicators(closes, volumes) {
  const n = closes.length;
  const ema9 = calcEmaSeries(closes, 9);
  const ema21 = calcEmaSeries(closes, 21);
  const ema12 = calcEmaSeries(closes, 12);
  const ema26 = calcEmaSeries(closes, 26);

  const macd = new Array(n);
  for (let i = 0; i < n; i++) macd[i] = ema12[i] - ema26[i];
  const sigLine = calcEmaSeries(macd, 9);
  const hist = new Array(n);
  for (let i = 0; i < n; i++) hist[i] = macd[i] - sigLine[i];

  const rsiArr = calcRsiSeries(closes, 14);

  const sma20 = new Array(n).fill(0);
  const sd20 = new Array(n).fill(1);
  const avgVol20 = new Array(n).fill(1);

  for (let i = 19; i < n; i++) {
    let sum = 0;
    for (let j = i - 19; j <= i; j++) sum += closes[j];
    const mean = sum / 20;
    sma20[i] = mean;

    let sqSum = 0;
    for (let j = i - 19; j <= i; j++) sqSum += (closes[j] - mean) ** 2;
    sd20[i] = Math.sqrt(sqSum / 20) || 1;

    if (i >= 20) {
      let vSum = 0;
      for (let j = i - 20; j < i; j++) vSum += volumes[j];
      avgVol20[i] = vSum / 20 || 1;
    }
  }

  return { closes, volumes, ema9, ema21, hist, rsiArr, sma20, sd20, avgVol20 };
}

// Evaluates signal direction and 1-10 strength at candle index `i` in O(1)
function evaluateAt(i, ind) {
  const price = ind.closes[i];
  const zScore = (price - ind.sma20[i]) / ind.sd20[i];
  const r = ind.rsiArr[i];
  const mom5 = (price - ind.closes[i - 5]) / ind.closes[i - 5];
  const volRatio = clamp(ind.volumes[i] / ind.avgVol20[i], 0.5, 2.0);
  const prevHist = i > 0 ? ind.hist[i - 1] : ind.hist[i];

  const sTrend = clamp(((ind.ema9[i] - ind.ema21[i]) / ind.ema21[i]) * 120, -1, 1);
  const sMacd = clamp(
    ((ind.hist[i] - prevHist) / (price * 0.0015)) * 0.6 + Math.sign(ind.hist[i]) * 0.4,
    -1,
    1
  );
  const sRsi = clamp((50 - r) / 25, -1, 1);
  const sBoll = clamp(-zScore / 2.2, -1, 1);
  const sMom = clamp(mom5 * 45 * (volRatio > 1.1 ? 1.2 : 0.85), -1, 1);

  const raw =
    sTrend * 0.25 +
    sMacd * 0.25 +
    sRsi * 0.20 +
    sBoll * 0.15 +
    sMom * 0.15;

  const strength = clamp(Math.round(Math.abs(raw) * 12), 1, 10);

  let action = 'HOLD / WAIT';
  let direction = 0;
  if (raw >= 0.15) {
    action = strength >= 7 ? 'STRONG BUY' : 'BUY';
    direction = 1;
  } else if (raw <= -0.15) {
    action = strength >= 7 ? 'STRONG SELL' : 'SELL';
    direction = -1;
  }

  return {
    price,
    raw,
    strength,
    action,
    direction,
    factors: [
      { name: 'Short Trend (EMA 9/21)', score: sTrend },
      { name: 'MACD Momentum', score: sMacd },
      { name: `RSI (${r.toFixed(0)})`, score: sRsi },
      { name: 'Bollinger Position', score: sBoll },
      { name: `5-Candle Vol Flow (${volRatio.toFixed(1)}x)`, score: sMom },
    ],
  };
}

// Fast backtest over all pre-computed historical candles
function computeProbability(ind, currentDir, currentStrength, config) {
  const { horizon, warmup } = config;
  if (currentDir === 0) {
    return { probability: null, samples: 0, horizon, totalCandles: ind.closes.length };
  }

  const fee = 0.002; // 0.1% entry + 0.1% exit
  const matches = [];

  for (let i = warmup; i < ind.closes.length - horizon; i++) {
    const past = evaluateAt(i, ind);
    if (past.direction === currentDir) {
      const entry = ind.closes[i];
      const exit = ind.closes[i + horizon];
      const netReturn =
        currentDir === 1
          ? (exit - entry) / entry - fee
          : (entry - exit) / entry - fee;
      matches.push({ strength: past.strength, win: netReturn > 0 });
    }
  }

  const similar = matches.filter(m => m.strength >= Math.max(4, currentStrength - 1));
  const pool = similar.length >= 12 ? similar : matches;

  if (!pool.length) {
    return { probability: 50, samples: 0, horizon, totalCandles: ind.closes.length };
  }

  const wins = pool.filter(m => m.win).length;
  return {
    probability: Math.round((wins / pool.length) * 100),
    samples: pool.length,
    horizon,
    totalCandles: ind.closes.length,
  };
}

// Paginated kline fetcher to support >1000 candles on 15m and 1h timeframes
async function fetchCandles(symbol, interval, totalNeeded) {
  let all = [];
  let endTime;

  while (all.length < totalNeeded) {
    const batchSize = Math.min(1000, totalNeeded - all.length);
    const url =
      `https://data-api.binance.vision/api/v3/klines?symbol=${symbol}&interval=${interval}&limit=${batchSize}` +
      (endTime ? `&endTime=${endTime}` : '');

    const res = await fetch(url);
    if (!res.ok) throw new Error('Network error');
    const rows = await res.json();
    if (!rows.length) break;

    all = [...rows, ...all];
    endTime = rows[0][0] - 1;
  }

  // Drop the currently open candle
  return all.slice(0, -1);
}

const colour = n => (n > 0.15 ? '#0a7d55' : n < -0.15 ? '#c0362c' : '#667085');

function Chips({ items, value, onPick }) {
  return (
    <View style={s.row}>
      {items.map(i => (
        <Pressable key={i} onPress={() => onPick(i)} style={[s.chip, i === value && s.chipOn]}>
          <Text style={i === value ? s.chipText : s.chipTextOff}>{i.replace('USDT', '')}</Text>
        </Pressable>
      ))}
    </View>
  );
}

function StrengthMeter({ strength, direction }) {
  const activeColor = direction > 0 ? '#0a7d55' : direction < 0 ? '#c0362c' : '#667085';
  return (
    <View style={s.meterWrap}>
      <View style={s.meterHeader}>
        <Text style={s.meterLabel}>Signal Strength</Text>
        <Text style={[s.meterValue, { color: activeColor }]}>{strength} / 10</Text>
      </View>
      <View style={s.meterBar}>
        {Array.from({ length: 10 }, (_, idx) => (
          <View
            key={idx}
            style={[
              s.meterSeg,
              { backgroundColor: idx < strength ? activeColor : '#e2e8f0' },
            ]}
          />
        ))}
      </View>
    </View>
  );
}

function Signals() {
  const [coin, setCoin] = useState(COINS[0]);
  const [frame, setFrame] = useState('1h');
  const [data, setData] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let live = true;
    setData(null);
    setError('');
    const cfg = FRAME_CONFIG[frame];

    const load = async () => {
      try {
        const closed = await fetchCandles(coin, frame, cfg.candles);
        const closes = closed.map(k => Number(k[4]));
        const volumes = closed.map(k => Number(k[5]));

        if (live) {
          const ind = precomputeIndicators(closes, volumes);
          const current = evaluateAt(closes.length - 1, ind);
          const stats = computeProbability(ind, current.direction, current.strength, cfg);
          setData({ ...current, ...stats });
          setError('');
        }
      } catch {
        if (live) {
          setData(null);
          setError('Prices could not load. Check your connection.');
        }
      }
    };

    load();
    const timer = setInterval(load, 30000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [coin, frame]);

  return (
    <ScrollView style={s.page} contentContainerStyle={s.pageContent}>
      <Chips items={COINS} value={coin} onPick={setCoin} />
      <Chips items={FRAMES} value={frame} onPick={setFrame} />

      {!data ? (
        <Text style={s.status}>
          {error || `Fetching ${FRAME_CONFIG[frame].candles} candles & running backtest…`}
        </Text>
      ) : (
        <>
          <View style={s.card}>
            <Text style={[s.signal, { color: colour(data.raw) }]}>{data.action}</Text>
            <Text style={s.price}>Last close: ${data.price.toLocaleString()} USDT</Text>

            <StrengthMeter strength={data.strength} direction={data.direction} />

            <View style={s.probBox}>
              <Text style={s.probLabel}>Historical Success Probability</Text>
              <Text style={s.probValue}>
                {data.probability !== null ? `${data.probability}%` : 'N/A (Wait)'}
              </Text>
              <Text style={s.probSub}>
                {data.probability !== null
                  ? `Tested across ${data.totalCandles.toLocaleString()} ${frame} candles (${data.samples} matching setups, ${data.horizon}-candle window, net of 0.2% fee)`
                  : 'Market momentum is mixed; wait for a clearer setup.'}
              </Text>
            </View>
          </View>

          <Text style={s.sectionTitle}>Indicator Breakdown</Text>
          {data.factors.map(f => (
            <View key={f.name} style={s.line}>
              <Text style={s.factorName}>{f.name}</Text>
              <Text style={{ color: colour(f.score), fontWeight: '600' }}>
                {f.score > 0.15 ? 'Bullish' : f.score < -0.15 ? 'Bearish' : 'Neutral'} (
                {Math.round(Math.abs(f.score) * 10)}/10)
              </Text>
            </View>
          ))}

          <Text style={s.disclaimer}>
            Educational tool only. Past win rates do not guarantee future results.
          </Text>
        </>
      )}
    </ScrollView>
  );
}

const tag = (xml, name) =>
  (xml.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`))?.[1] || '')
    .replace(/<!\[CDATA\[|\]\]>/g, '')
    .replace(/&amp;/g, '&')
    .trim();

function News({ expertsOnly }) {
  const [items, setItems] = useState(null);

  useEffect(() => {
    let live = true;
    const load = async () => {
      const results = await Promise.allSettled(
        FEEDS.map(async ([source, url]) => {
          const xml = await (await fetch(url)).text();
          return xml.split('<item>').slice(1).map(x => {
            const parsed = Date.parse(tag(x, 'pubDate'));
            return {
              source,
              title: tag(x, 'title'),
              link: tag(x, 'link'),
              ts: Number.isNaN(parsed) ? 0 : parsed,
            };
          });
        })
      );
      if (live) {
        setItems(results.flatMap(r => r.value || []).sort((a, b) => b.ts - a.ts));
      }
    };
    load();
    const timer = setInterval(load, 120000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, []);

  const shown = expertsOnly
    ? items?.filter(i => /analy|predict|forecast|outlook|strategist|says/i.test(i.title))
    : items;

  return (
    <FlatList
      style={s.page}
      data={shown || []}
      keyExtractor={(i, n) => i.link + n}
      ListEmptyComponent={<Text style={s.status}>{items ? 'No stories found.' : 'Loading…'}</Text>}
      renderItem={({ item }) => (
        <Pressable style={s.story} onPress={() => Linking.openURL(item.link)}>
          <Text style={s.title}>{item.title}</Text>
          <Text style={s.muted}>
            {item.source}
            {item.ts ? ` • ${new Date(item.ts).toLocaleString()}` : ''}
          </Text>
        </Pressable>
      )}
    />
  );
}

export default function App() {
  const [tab, setTab] = useState('Signals');
  return (
    <SafeAreaProvider>
      <SafeAreaView style={s.app}>
        <View style={s.header}>
          <Image source={require('./assets/logo.png')} style={s.logo} />
          <Text style={s.appName}>Crypto Signals</Text>
        </View>
        {tab === 'Signals' ? <Signals /> : <News key={tab} expertsOnly={tab === 'Expert views'} />}
        <Chips items={['Signals', 'News', 'Expert views']} value={tab} onPick={setTab} />
      </SafeAreaView>
    </SafeAreaProvider>
  );
}

const s = StyleSheet.create({
  app: { flex: 1, backgroundColor: '#f8fafc' },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderColor: '#e2e8f0',
    backgroundColor: '#fff',
  },
  logo: { width: 28, height: 28, borderRadius: 6 },
  appName: { fontSize: 17, fontWeight: '700', color: '#17365d' },
  page: { flex: 1, paddingHorizontal: 16 },
  pageContent: { paddingTop: 8, paddingBottom: 24 },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, paddingVertical: 6, justifyContent: 'center' },
  chip: { paddingVertical: 8, paddingHorizontal: 14, borderRadius: 8, backgroundColor: '#e2e8f0' },
  chipOn: { backgroundColor: '#17365d' },
  chipText: { color: '#fff', fontWeight: '600' },
  chipTextOff: { color: '#1e293b' },
  status: { textAlign: 'center', marginTop: 40, color: '#64748b' },
  card: {
    backgroundColor: '#fff',
    borderRadius: 14,
    padding: 16,
    marginTop: 12,
    borderWidth: 1,
    borderColor: '#e2e8f0',
  },
  signal: { fontSize: 34, fontWeight: '800' },
  price: { color: '#475569', fontSize: 15, marginTop: 2 },
  meterWrap: { marginTop: 16 },
  meterHeader: { flexDirection: 'row', justifyContent: 'space-between', marginBottom: 6 },
  meterLabel: { fontSize: 13, fontWeight: '600', color: '#334155' },
  meterValue: { fontSize: 14, fontWeight: '700' },
  meterBar: { flexDirection: 'row', gap: 4 },
  meterSeg: { flex: 1, height: 8, borderRadius: 4 },
  probBox: {
    marginTop: 16,
    padding: 12,
    borderRadius: 10,
    backgroundColor: '#f1f5f9',
  },
  probLabel: { fontSize: 12, fontWeight: '600', color: '#475569', textTransform: 'uppercase' },
  probValue: { fontSize: 24, fontWeight: '800', color: '#0f172a', marginVertical: 2 },
  probSub: { fontSize: 12, color: '#64748b' },
  sectionTitle: { fontSize: 14, fontWeight: '700', color: '#334155', marginTop: 18, marginBottom: 4 },
  line: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderColor: '#e2e8f0',
  },
  factorName: { color: '#1e293b', fontSize: 14 },
  story: { paddingVertical: 12, borderBottomWidth: 1, borderColor: '#e2e8f0' },
  title: { fontSize: 15, fontWeight: '500', color: '#0f172a' },
  muted: { color: '#64748b', fontSize: 12, marginTop: 4 },
  disclaimer: { color: '#64748b', fontSize: 12, marginTop: 16, textAlign: 'center' },
});
