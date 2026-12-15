#!/usr/bin/env python3
"""Self-running data updater for the stock-tracker app (no Claude needed).

Runs on GitHub Actions every day. Uses only free sources that need no API key:
  - FRED (St. Louis Fed): S&P 500, Nasdaq, Dow, VIX, oil, bitcoin daily closes
  - SEC EDGAR: quarterly reports (revenue, profit, cash, debt, shares) of US-listed companies
  - RSS: market headlines (Yahoo Finance, CNBC)
Writes everything to auto.json. The app uses auto.json when news.json /
fundamentals.json (written by Claude) are older. Any part that fails is skipped
and reported in auto.json["errors"]; the old values of that part are kept.
Standard library only.
"""
import csv, gzip, io, json, os, re, sys, time, datetime as dt, urllib.request, xml.etree.ElementTree as ET

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, 'auto.json')
UA = 'stock-tracker-app ycohen-markets@users.noreply.github.com'

SEC_UA = 'Yitzchak Cohen ycohen-markets@users.noreply.github.com'  # SEC asks for "name email"

def get(url, timeout=40):
    last = None
    sec = 'sec.gov' in url
    for i in range(3):
        try:
            h = {'User-Agent': SEC_UA if sec else UA, 'Accept-Encoding': 'gzip', 'Accept': '*/*'}
            req = urllib.request.Request(url, headers=h)
            with urllib.request.urlopen(req, timeout=timeout) as r:
                b = r.read()
                return gzip.decompress(b) if r.headers.get('Content-Encoding') == 'gzip' else b
        except Exception as e:
            last = e
            code = getattr(e, 'code', None)
            if code and 400 <= code < 500 and code != 429: break  # refused – retrying won't help
            time.sleep(2 + 3 * i)
    raise RuntimeError(f'{last} ({url[:90]})')

# ---------------- FRED daily series ----------------
FRED = {'SP500': 'SP500', 'NASDAQ': 'NASDAQCOM', 'DOW': 'DJIA', 'VIX': 'VIXCLS', 'OIL': 'DCOILWTICO', 'BTC': 'CBBTCUSD'}

def fred(series, start='2015-01-01'):
    raw = get(f'https://fred.stlouisfed.org/graph/fredgraph.csv?id={series}&cosd={start}').decode('utf-8', 'replace')
    rows = []
    for r in csv.reader(io.StringIO(raw)):
        if len(r) < 2 or not re.match(r'\d{4}-\d{2}-\d{2}', r[0]): continue
        try: rows.append((r[0], float(r[1])))
        except ValueError: pass  # '.' = no value that day
    if len(rows) < 50: raise ValueError(f'{series}: too few rows ({len(rows)})')
    return rows

def pct(a, b): return (b / a - 1) * 100

def market_part(old):
    S = {}
    for k, v in FRED.items():
        try: S[k] = fred(v)
        except Exception:
            if k in ('SP500', 'NASDAQ', 'DOW'): raise  # the core of the update
            S[k] = []  # VIX / oil / bitcoin missing today: the rest still updates
    sp = S['SP500']; nq = dict(S['NASDAQ']); dw = dict(S['DOW']); vx = dict(S['VIX'])
    days = [d for d, _ in sp]
    spd = dict(sp)
    last = days[-1]
    # every trading day's move (S&P / Nasdaq / Dow / VIX)
    moves = {}
    for i in range(1, len(days)):
        d = days[i]
        m = {'sp': pct(spd[days[i - 1]], spd[d])}
        if d in nq and days[i - 1] in nq: m['nq'] = pct(nq[days[i - 1]], nq[d])
        if d in dw and days[i - 1] in dw: m['dw'] = pct(dw[days[i - 1]], dw[d])
        if d in vx: m['vix'] = vx[d]
        if d in vx and days[i - 1] in vx: m['vixc'] = pct(vx[days[i - 1]], vx[d])
        moves[d] = m
    def dramatic(m):
        why = []
        if abs(m.get('sp', 0)) >= 1.5: why.append('sp')
        if abs(m.get('nq', 0)) >= 2: why.append('nq')
        if m.get('vix', 0) > 30 or m.get('vixc', 0) >= 20: why.append('vix')
        return why
    def after(d):
        i = days.index(d); o = {}
        for k, n in (('d1', 1), ('w1', 5), ('m1', 21), ('m3', 63)):
            if i + n < len(days): o[k] = round(pct(spd[d], spd[days[i + n]]), 2)
        return o
    # history of unusual days (last 2 years) with what happened after
    hist = []
    for d in days[-504:]:
        m = moves.get(d)
        if not m: continue
        w = dramatic(m)
        if not w: continue
        hist.append({'date': d, 'dir': 'up' if m['sp'] >= 0 else 'down', 'sp': round(m['sp'], 2),
                     'nq': round(m['nq'], 2) if 'nq' in m else None, 'dw': round(m['dw'], 2) if 'dw' in m else None,
                     'vix': m.get('vix'), 'why': w, 'after': after(d)})
    # "what happened in the past after a similar day" – for the latest day, from all years in the data
    lm = moves[last]; past = None
    if dramatic(lm):
        up = lm['sp'] >= 0; thr = max(1.5, min(abs(lm['sp']), 3) * 0.8)
        sim = [d for d in days[1:-1] if d in moves and (moves[d]['sp'] >= thr if up else moves[d]['sp'] <= -thr)]
        def stat(k):
            v = [after(d).get(k) for d in sim]; v = [x for x in v if x is not None]
            if not v: return None
            v.sort(); med = v[len(v) // 2]
            return {'n': len(v), 'pos': round(sum(1 for x in v if x > 0) / len(v) * 100), 'med': round(med, 2)}
        past = {'dir': 'up' if up else 'down', 'thr': round(thr, 2), 'since': days[0], 'd1': stat('d1'), 'w1': stat('w1'), 'm1': stat('m1'), 'm3': stat('m3')}
    def lastof(rows, on=None):
        if len(rows) < 2: return None
        if on:  # value on the S&P's date, change vs the previous value before it
            rows = [r for r in rows if r[0] <= on]
            if len(rows) < 2 or rows[-1][0] != on: return None
        return {'date': rows[-1][0], 'close': rows[-1][1], 'chg': round(pct(rows[-2][1], rows[-1][1]), 2)}
    oil = lastof(S['OIL'])
    return {
        'date': last,
        'sp': lastof(sp), 'nq': lastof(S['NASDAQ'], last), 'dw': lastof(S['DOW'], last), 'vix': lastof(S['VIX'], last),
        'oil': oil if oil and oil['date'] >= (dt.date.fromisoformat(last) - dt.timedelta(days=7)).isoformat() else None, 'btc': lastof(S['BTC'], last),  # FRED oil lags a few days: keep it (with its own date) if under a week old
        'dramatic': dramatic(lm), 'past': past, 'history': hist[-40:],
    }

# ---------------- headlines (RSS) ----------------
RSS = [
    ('Yahoo Finance', 'https://feeds.finance.yahoo.com/rss/2.0/headline?s=%5EGSPC,%5EIXIC,NVDA&region=US&lang=en-US'),
    ('CNBC', 'https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114'),
    ('MarketWatch', 'https://feeds.content.dowjones.io/public/rss/mw_topstories'),
]

def news_part(old):
    out, errs = [], []
    for src, url in RSS:
        try:
            root = ET.fromstring(get(url, 25))
            for it in root.iter('item'):
                t = (it.findtext('title') or '').strip(); u = (it.findtext('link') or '').strip()
                if t and u.startswith('http'): out.append({'t': t[:200], 'u': u, 'src': src, 'd': (it.findtext('pubDate') or '')[:40]})
        except Exception as e:
            errs.append(f'rss {src}: {e}')
    seen, uniq = set(), []
    for x in out:
        k = x['t'].lower()[:80]
        if k not in seen: seen.add(k); uniq.append(x)
    if not uniq: raise RuntimeError('; '.join(errs) or 'no headlines')
    return uniq[:15], errs

# ---------------- SEC quarterly reports ----------------
REV = ['RevenueFromContractWithCustomerExcludingAssessedTax', 'Revenues', 'SalesRevenueNet', 'RevenueFromContractWithCustomerIncludingAssessedTax']

def days_between(a, b): return (dt.date.fromisoformat(b) - dt.date.fromisoformat(a)).days

def flows(facts, concept):
    """quarterly values (start,end,val) for a duration concept; Q4 derived from the annual figure."""
    try: units = facts['us-gaap'][concept]['units']['USD']
    except KeyError: return []
    best = {}
    for x in units:
        if 'start' not in x or x.get('form', '') not in ('10-Q', '10-K', '10-Q/A', '10-K/A'): continue
        k = (x['start'], x['end'])
        if k not in best or x['filed'] > best[k]['filed']: best[k] = x
    q = {k: v for k, v in best.items() if 80 <= days_between(*k) <= 100}
    ann = {k: v for k, v in best.items() if 350 <= days_between(*k) <= 380}
    for (s, e), a in ann.items():
        inside = sorted([k for k in q if k[0] >= s and k[1] <= e])
        if len(inside) == 3 and not any(k[1] == e for k in q):
            last_end = inside[-1][1]
            ns = (dt.date.fromisoformat(last_end) + dt.timedelta(days=1)).isoformat()
            q[(ns, e)] = {'val': a['val'] - sum(q[k]['val'] for k in inside), 'filed': a['filed'], 'form': a['form']}
    return sorted([(k[0], k[1], v['val'], v['filed']) for k, v in q.items()], key=lambda r: r[1])

def latest_instant(facts, concept, ns='us-gaap', unit='USD', sum_same_date=False):
    try: units = facts[ns][concept]['units'][unit]
    except KeyError: return None
    pts = [x for x in units if 'start' not in x]
    if not pts: return None
    end = max(x['end'] for x in pts)
    same = [x for x in pts if x['end'] == end]
    if sum_same_date:
        filed = max(x['filed'] for x in same)
        return end, sum(x['val'] for x in same if x['filed'] == filed)
    return end, max(same, key=lambda x: x['filed'])['val']

def sec_one(cik):
    facts = json.loads(get(f'https://data.sec.gov/api/xbrl/companyfacts/CIK{cik:010d}.json'))['facts']
    if 'us-gaap' not in facts: return None
    revs = [(c, flows(facts, c)) for c in REV]
    revs = [r for r in revs if r[1]]
    if not revs: return None
    rc, rq = max(revs, key=lambda r: r[1][-1][1])
    def ttm(rows):
        if len(rows) < 4: return None
        last4 = rows[-4:]
        for a, b in zip(last4, last4[1:]):
            if days_between(a[1], b[0]) > 10: return None
        return sum(r[2] for r in last4)
    def yago(rows, end):
        for r in rows:
            if abs(days_between(r[1], end) - 365) <= 20: return r
        return None
    L = rq[-1]
    ni = flows(facts, 'NetIncomeLoss') or flows(facts, 'ProfitLoss')
    op = flows(facts, 'OperatingIncomeLoss')
    gp = flows(facts, 'GrossProfit')
    if not gp:
        cost = flows(facts, 'CostOfGoodsAndServicesSold') or flows(facts, 'CostOfRevenue')
        cm = {r[1]: r[2] for r in cost}
        gp = [(r[0], r[1], r[2] - cm[r[1]], r[3]) for r in rq if r[1] in cm]
    def at(rows, end): return next((r[2] for r in rows if r[1] == end), None)
    rev_ttm = ttm(rq)
    prev = [r for r in rq if days_between(r[1], L[1]) >= 360]
    rev_prev_ttm = ttm(prev) if len(prev) >= 4 else None
    ni_ttm = ttm(ni) if ni and ni[-1][1] == L[1] else None
    op_ttm = ttm(op) if op and op[-1][1] == L[1] else None
    gp_ttm = ttm(gp) if gp and gp[-1][1] == L[1] else None
    ya = yago(rq, L[1])
    cash = 0; cash_end = None
    for c in ('CashAndCashEquivalentsAtCarryingValue', 'CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents'):
        r = latest_instant(facts, c)
        if r: cash_end, cash = r; break
    for c in ('ShortTermInvestments', 'MarketableSecuritiesCurrent', 'AvailableForSaleSecuritiesDebtSecuritiesCurrent'):
        r = latest_instant(facts, c)
        if r and r[0] == cash_end: cash += r[1]; break
    debt = None
    r = latest_instant(facts, 'LongTermDebt')
    if r: debt = r[1]
    else:
        a = latest_instant(facts, 'LongTermDebtNoncurrent'); b = latest_instant(facts, 'LongTermDebtCurrent')
        if a: debt = a[1] + (b[1] if b and b[0] == a[0] else 0)
    for c in ('ShortTermBorrowings', 'CommercialPaper'):
        r = latest_instant(facts, c)
        if r and debt is not None: debt += r[1]
    sh = latest_instant(facts, 'EntityCommonStockSharesOutstanding', ns='dei', unit='shares', sum_same_date=True)
    def r0(x): return None if x is None else round(x)
    out = {
        'cik': cik, 'q_end': L[1], 'filed': L[3], 'rev_concept': rc,
        'q_rev': r0(L[2]), 'q_growth': round(pct(ya[2], L[2]), 1) if ya and ya[2] else None,
        'q_ni': r0(at(ni, L[1])) if ni else None,
        'rev_ttm': r0(rev_ttm), 'ni_ttm': r0(ni_ttm),
        'rev_growth': round(pct(rev_prev_ttm, rev_ttm), 1) if rev_ttm and rev_prev_ttm else None,
        'gm': round(gp_ttm / rev_ttm * 100, 2) if gp_ttm and rev_ttm else None,
        'om': round(op_ttm / rev_ttm * 100, 2) if op_ttm is not None and rev_ttm else None,
        'cash': r0(cash) if cash_end else None, 'debt': r0(debt),
        'shares': r0(sh[1]) if sh else None,
    }
    if out['ni_ttm'] is not None and out['shares']: out['eps'] = round(out['ni_ttm'] / out['shares'], 2)
    return out

def symbols():
    html = open(os.path.join(ROOT, 'index.html'), encoding='utf-8').read()
    syms = set(re.findall(r"\{sym:'([A-Z.]+)'", html)) | set(re.findall(r"\['([A-Z]{1,5})','", html))
    try: syms |= set(json.load(open(os.path.join(ROOT, 'fundamentals.json'), encoding='utf-8'))['stocks'])
    except Exception: pass
    return sorted(s for s in syms if s not in ('SPY', 'QQQ', 'DIA', 'GLD', 'USO', 'EIS') and not s.endswith('.TA'))  # Tel Aviv stocks: see tase_part

CIK = {'NVDA': 1045810, 'MSFT': 789019, 'GOOGL': 1652044, 'AMD': 2488, 'AVGO': 1730168, 'QCOM': 804328, 'INTC': 50863,
       'MU': 723125, 'AMAT': 6951, 'LRCX': 707549, 'VRT': 1674101, 'ETN': 1551182, 'NVT': 1720635, 'ANET': 1596532,
       'CIEN': 936395, 'LITE': 1633978, 'CEG': 1868275, 'DLR': 1297996, 'EQIX': 1101239, 'MSTR': 1050446}

def sec_part(old):
    out, errs = dict(old or {}), []
    cik = dict(CIK)
    try:
        tick = json.loads(get('https://www.sec.gov/files/company_tickers.json'))
        cik.update({v['ticker'].upper(): int(v['cik_str']) for v in tick.values()})
    except Exception as e:
        errs.append(f'sec tickers: {e}')
    blocked = 0
    for s in symbols():
        if s not in cik: continue
        if blocked >= 2: errs.append(f'sec {s}: skipped (SEC refused the last requests)'); continue
        try:
            r = sec_one(cik[s]); time.sleep(0.3)  # SEC asks for <10 requests a second
            if r: out[s] = r
        except Exception as e:
            errs.append(f'sec {s}: {e}')
            if '403' in str(e): blocked += 1
    return out, errs

# ---------------- Financial Modeling Prep (optional; needs a free key in the repo secret FMP_KEY) ----------------
FMP = 'https://financialmodelingprep.com/stable'

def fmp_one(sym, key):
    inc = json.loads(get(f'{FMP}/income-statement?symbol={sym}&period=quarter&limit=8&apikey={key}'))
    if isinstance(inc, dict): raise RuntimeError(str(inc.get('Error Message') or inc)[:160])
    inc = [x for x in inc if x.get('revenue') is not None]
    if not inc: return None
    if (inc[0].get('reportedCurrency') or 'USD') != 'USD': return None  # e.g. ASML (EUR), TSMC (TWD): keep Claude's converted figures
    inc.sort(key=lambda x: x['date'], reverse=True)
    L = inc[0]
    def ttm(k):
        v = [x.get(k) for x in inc[:4]]
        return sum(v) if len(v) == 4 and all(isinstance(a, (int, float)) for a in v) else None
    def prev_ttm(k):
        v = [x.get(k) for x in inc[4:8]]
        return sum(v) if len(v) == 4 and all(isinstance(a, (int, float)) for a in v) else None
    ya = next((x for x in inc[1:] if abs(days_between(x['date'], L['date']) - 365) <= 20), None)  # same quarter a year earlier
    rev, ni, op, gp = ttm('revenue'), ttm('netIncome'), ttm('operatingIncome'), ttm('grossProfit')
    prev = prev_ttm('revenue')
    bal = []
    try:
        bal = json.loads(get(f'{FMP}/balance-sheet-statement?symbol={sym}&period=quarter&limit=1&apikey={key}'))
        if isinstance(bal, dict): bal = []
    except Exception: bal = []
    B = bal[0] if bal else {}
    sh = L.get('weightedAverageShsOutDil') or L.get('weightedAverageShsOut')
    filed = (L.get('filingDate') or L.get('fillingDate') or L.get('acceptedDate') or L['date'])[:10]
    out = {
        'src': 'fmp', 'q_end': L['date'], 'filed': filed,
        'q_rev': L['revenue'], 'q_growth': round(pct(ya['revenue'], L['revenue']), 1) if ya and ya.get('revenue') else None,
        'q_ni': L.get('netIncome'), 'rev_ttm': rev, 'ni_ttm': ni,
        'rev_growth': round(pct(prev, rev), 1) if rev and prev else None,
        'gm': round(gp / rev * 100, 2) if gp is not None and rev else None,
        'om': round(op / rev * 100, 2) if op is not None and rev else None,
        'cash': B.get('cashAndShortTermInvestments'), 'debt': B.get('totalDebt'), 'shares': sh,
    }
    if ni is not None and sh: out['eps'] = round(ni / sh, 2)
    return out

def fmp_part(old):
    key = os.environ.get('FMP_KEY', '').strip()
    if not key: return old, []  # no key yet – nothing to do
    if old and old.get('_t') and time.time() - old['_t'] < 20 * 3600: return old, []  # once a day (free plan: 250 calls/day)
    out, errs = dict(old or {}), []
    for s in symbols():
        try:
            r = fmp_one(s, key); time.sleep(0.5)
            if r: out[s] = r
        except Exception as e:
            errs.append(f'fmp {s}: {str(e).replace(key, "***")}')
            if '401' in str(e) or '403' in str(e) or 'Invalid API' in str(e): break
    out['_t'] = time.time()
    return out, errs

# ---------------- Tel Aviv stocks (the app's free price key does not cover Tel Aviv) ----------------
def ta_symbols():
    html = open(os.path.join(ROOT, 'index.html'), encoding='utf-8').read()
    return sorted(set(re.findall(r"'([A-Z0-9]{2,8}\.TA)'", html)))

def yahoo_chart(sym, rng='5y'):
    last = None
    for host in ('query1', 'query2'):
        try:
            j = json.loads(get(f'https://{host}.finance.yahoo.com/v8/finance/chart/{sym}?range={rng}&interval=1d&includePrePost=false'))
            r = j['chart']['result'][0]
            return r
        except Exception as e: last = e
    raise RuntimeError(f'{sym}: {last}')

def tase_part(old):
    out, errs = dict(old or {}), []
    for sym in ta_symbols():
        try:
            r = yahoo_chart(sym); m = r.get('meta', {})
            div = 100.0 if m.get('currency') == 'ILA' else 1.0  # Tel Aviv prices come in agorot
            off = m.get('gmtoffset') or 0
            q = r['indicators']['quote'][0]; rows = []
            for i, t in enumerate(r.get('timestamp') or []):
                c, h, l = q['close'][i], q['high'][i], q['low'][i]
                if c is None or c <= 0: continue
                d = dt.datetime.fromtimestamp(t + off, dt.timezone.utc).strftime('%Y-%m-%d')
                row = [d, round(c / div, 4), round((h or c) / div, 4), round((l or c) / div, 4)]
                if rows and rows[-1][0] == d: rows[-1] = row
                else: rows.append(row)
            if len(rows) < 30: raise ValueError(f'too few rows ({len(rows)})')
            oldh = ((old or {}).get(sym) or {}).get('hist') or []
            rows += [r for r in oldh if isinstance(r, list) and len(r) >= 2 and r[0] > rows[-1][0]]  # Yahoo sometimes drops the last session for a while – keep it, never go back a day
            last, prev = rows[-1], rows[-2]
            mt = m.get('regularMarketTime')
            out[sym] = {'cur': 'ILS', 'd': last[0], 'close': last[1], 'prev': prev[1], 'chg': round(last[1] - prev[1], 4),
                        'pct': round(pct(prev[1], last[1]), 2), 'high': last[2], 'low': last[3],
                        't': dt.datetime.fromtimestamp(mt, dt.timezone.utc).strftime('%Y-%m-%dT%H:%MZ') if mt else None,
                        'hist': rows}
        except Exception as e: errs.append(f'tase {sym}: {e}')
    return out, errs

# ---------------- backup prices for US stocks/funds the owner holds (in case the live price key has no data for them) ----------------
US_BACKUP = ['COHR', 'BEC', 'BE']  # Coherent, the 2x Bloom Energy fund (new fund, may be missing from the live price service), Bloom Energy

def usq_part(old):
    out, errs = dict(old or {}), []
    for sym in US_BACKUP:
        try:
            r = yahoo_chart(sym, '2y'); m = r.get('meta', {})
            off = m.get('gmtoffset') or 0
            q = r['indicators']['quote'][0]; rows = []
            for i, t in enumerate(r.get('timestamp') or []):
                c, h, l = q['close'][i], q['high'][i], q['low'][i]
                if c is None or c <= 0: continue
                d = dt.datetime.fromtimestamp(t + off, dt.timezone.utc).strftime('%Y-%m-%d')
                row = [d, round(c, 4), round(h or c, 4), round(l or c, 4)]
                if rows and rows[-1][0] == d: rows[-1] = row
                else: rows.append(row)
            if len(rows) < 2: raise ValueError(f'too few rows ({len(rows)})')
            oldh = ((old or {}).get(sym) or {}).get('hist') or []
            rows += [x for x in oldh if isinstance(x, list) and len(x) >= 2 and x[0] > rows[-1][0]]
            last, prev = rows[-1], rows[-2]
            mt = m.get('regularMarketTime')
            out[sym] = {'d': last[0], 'close': last[1], 'prev': prev[1], 'chg': round(last[1] - prev[1], 4),
                        'pct': round(pct(prev[1], last[1]), 2), 'high': last[2], 'low': last[3],
                        't': dt.datetime.fromtimestamp(mt, dt.timezone.utc).strftime('%Y-%m-%dT%H:%MZ') if mt else None,
                        'hist': rows}
        except Exception as e: errs.append(f'usq {sym}: {e}')
    return out, errs

def fx_part(old):
    try:
        r = yahoo_chart('ILS=X', '2y'); q = r['indicators']['quote'][0]; ts = r.get('timestamp') or []
        pts = [(t, c) for t, c in zip(ts, q['close']) if c]
        hist = []
        for t, c in pts:
            d = dt.datetime.fromtimestamp(t, dt.timezone.utc).strftime('%Y-%m-%d')
            if hist and hist[-1][0] == d: hist[-1] = [d, round(c, 4)]
            else: hist.append([d, round(c, 4)])
        m = r.get('meta', {}); live = m.get('regularMarketPrice')
        t, c = pts[-1]
        if live and live > 1: c = live  # the newest quote of the day
        prev = hist[-2][1] if len(hist) >= 2 else None
        return {'usdils': round(c, 4), 'd': dt.datetime.fromtimestamp(t, dt.timezone.utc).strftime('%Y-%m-%d'),
                'prev': prev, 'pct': round(pct(prev, c), 2) if prev else None, 'hist': hist}, []
    except Exception as e: return old, [f'fx: {e}']

# ---------------- main ----------------
def main():
    try: old = json.load(open(OUT, encoding='utf-8'))
    except Exception: old = {}
    res = dict(old); errors = []
    now = dt.datetime.now(dt.timezone.utc)
    try: res['market'] = market_part(old.get('market'))
    except Exception as e: errors.append(f'market: {e}')
    try:
        h, e2 = news_part(old.get('headlines')); res['headlines'] = h; errors += e2
    except Exception as e: errors.append(f'headlines: {e}')
    try:
        s, e3 = sec_part(old.get('sec')); res['sec'] = s; errors += e3
    except Exception as e: errors.append(f'sec: {e}')
    try:
        s, e4 = fmp_part(old.get('fmp')); res['fmp'] = s; errors += e4
    except Exception as e: errors.append(f'fmp: {e}')
    try:
        s, e5 = tase_part(old.get('tase')); res['tase'] = s; errors += e5
    except Exception as e: errors.append(f'tase: {e}')
    try:
        s, e6 = fx_part(old.get('fx')); res['fx'] = s; errors += e6
    except Exception as e: errors.append(f'fx: {e}')
    try:
        s, e7 = usq_part(old.get('usq')); res['usq'] = s; errors += e7
    except Exception as e: errors.append(f'usq: {e}')
    res['run'] = now.strftime('%Y-%m-%dT%H:%MZ'); res['errors'] = errors
    with open(OUT, 'w', encoding='utf-8') as f: json.dump(res, f, ensure_ascii=False, indent=1)
    print('ok' if not errors else 'done with errors:\n' + '\n'.join(errors))
    print('market date:', (res.get('market') or {}).get('date'), '| headlines:', len(res.get('headlines') or []), '| sec:', len(res.get('sec') or {}), '| fmp:', len([k for k in (res.get('fmp') or {}) if k != '_t']))

if __name__ == '__main__':
    main()
