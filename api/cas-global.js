'use strict';
/**
 * Cherry #cas — EU · 미국 · 일본 · 중국 0원 공식 규제 데이터 서버사이드 프록시 (Vercel Serverless Function).
 *
 *   GET /api/cas-global?cas=79-01-6
 *     → { cas, checkedAt, nite, us, eu, jp, cn }
 *
 * 사용하는 0원 · 무키 공개 소스
 *  - 미국  : EPA SRS REST Web Services (Substance Registry Services) — 키 없음
 *            https://cdxapps.epa.gov/oms-substance-registry-services/rest-api/substance/cas/{CAS}
 *            → 이 물질을 추적/규제하는 EPA 목록(TSCA Inventory, TSCA 6, TRI, CERCLA, CAA, CWA, RCRA …)과 목록별 명칭
 *  - 일본/EU/중국/미국 TSCA : NITE-CHRIP (일본 NITE 화학물질종합정보제공시스템) 공개 조회 — 키 없음
 *            https://www.chem-info.nite.go.jp/chem/chrip/chrip_search/srhChripIdLst?txNumSh={CAS}
 *            → 일본 化審法·安衛法·化管法(PRTR)·毒劇法 … + EU REACH/SVHC(후보·허가)/CLP 조화분류/제한조항
 *              + 중국 위험화학품 목록(2015) + 미국 TSCA Inventory/SNUR
 *
 * - ECHA(echa.europa.eu / chem.echa.europa.eu) 직접 호출은 Azure WAF 403 으로 차단되어,
 *   EU 정보는 ECHA 목록을 NITE-CHRIP이 수록한 값을 그대로 사용한다(출처를 화면에 명시).
 * - EU CLP 조화분류(Annex VI) 세부값(신호어·그림문자·H코드)은 EU 출판청 CELLAR의 CLP 통합본
 *   (CELEX 02008R1272-20260701) Annex VI Part 3 표를 빌드 타임에 추출한
 *   api/eu-clp-annex6.json (4,419개 항목)을 조회해 eu.annexVI 로 돌려준다 — 공식 EU 법령 원문.
 * - 데이터를 지어내지 않는다: 소스가 응답하지 못하면 그 국가는 status 'wait'(실시간 연동 대기).
 * - 어떤 키도 사용/저장/노출하지 않는다.
 */

const https = require('https');

const UA = 'Cherry-CAS-Global/1.0 (+https://rpc1-cherry.vercel.app/)';
const NITE_HOST = 'https://www.chem-info.nite.go.jp';
const NITE_SEARCH = NITE_HOST + '/chem/chrip/chrip_search/srhChripIdLst';
const NITE_PAGE = NITE_HOST + '/chem/chrip/chrip_search/cmpInfDsp';
const SRS_BASE = 'https://cdxapps.epa.gov/oms-substance-registry-services/rest-api/substance/cas/';

/* ── EU CLP Annex VI 조화분류 (EU 공식 통합본 스냅샷) ─────────
 * chem-newsletter/scripts/build_eu_clp_annex6.py 가 CELLAR(CLP 통합본 CELEX 02008R1272-20260701)
 * Annex VI Part 3 표에서 기계 추출한 api/eu-clp-annex6.json 을 조회한다. */
let ANNEX6 = null;
try { ANNEX6 = require('./eu-clp-annex6.json'); } catch (e) { ANNEX6 = null; }
const ANNEX6_BY_CAS = new Map();
const ANNEX6_BY_IDX = new Map();
if (ANNEX6 && Array.isArray(ANNEX6.entries)) {
  for (let i = 0; i < ANNEX6.entries.length; i++) {
    const e = ANNEX6.entries[i];
    if (!e || !e.i) continue;
    ANNEX6_BY_IDX.set(e.i, e);
    const m = String(e.c || '').match(/\d{2,7}-\d{2}-\d/g) || [];
    for (let k = 0; k < m.length; k++) {
      if (!ANNEX6_BY_CAS.has(m[k])) ANNEX6_BY_CAS.set(m[k], []);
      const arr = ANNEX6_BY_CAS.get(m[k]);
      if (arr.indexOf(e) === -1) arr.push(e);
    }
  }
}

/* ── 중국(MEE·MEM·공안부) 규제 고시 DB — build_cn_regulations.py 스냅샷 ──
 * 危险化学品目录(2015+2026年第3号), 重点管控新污染物(2023), 严格限制的有毒化学品(2023),
 * 优先控制化学品(제1·2차), 易制爆(2017), 易制毒(2025) 를 CAS 로 조회한다. */
let CN_REG = null;
try { CN_REG = require('./cn-regulations.json'); } catch (e) { CN_REG = null; }
const CN_BY_CAS = new Map();
if (CN_REG && Array.isArray(CN_REG.entries)) {
  for (let i = 0; i < CN_REG.entries.length; i++) {
    const e = CN_REG.entries[i];
    if (!e || !e.cas) continue;
    if (!CN_BY_CAS.has(e.cas)) CN_BY_CAS.set(e.cas, []);
    CN_BY_CAS.get(e.cas).push(e);
  }
}

/* ── 일본(NITE-CHRIP) 한일 병기 사전 — build_jp_ko_glossary.py 스냅샷 ── */
let JP_KO = null;
try { JP_KO = require('./jp-ko-glossary.json'); } catch (e) { JP_KO = null; }
function jpTitleKo(t) {
  if (!JP_KO || !t) return '';
  const ex = (JP_KO.titles || {})[t];
  if (ex) return ex;
  const pf = JP_KO.prefixes || [];
  for (let i = 0; i < pf.length; i++) {
    if (String(t).indexOf(pf[i][0]) === 0) return pf[i][1] + String(t).slice(pf[i][0].length);
  }
  return '';
}
function jpKeyKo(k) { return (JP_KO && JP_KO.keys && JP_KO.keys[k]) || ''; }
function jpValKo(v) { return (JP_KO && JP_KO.values && JP_KO.values[v]) || ''; }

/* ── 전세계 고시 메타 DB(regulation_notice) — build_notice_db.py 스냅샷 ── */
let NOTICE_DB = null;
try { NOTICE_DB = require('./notice-db-data.json'); } catch (e) { NOTICE_DB = null; }
const NOTICE_BY_ID = new Map();
if (NOTICE_DB && Array.isArray(NOTICE_DB.notices)) {
  for (let i = 0; i < NOTICE_DB.notices.length; i++) NOTICE_BY_ID.set(NOTICE_DB.notices[i].notice_id, NOTICE_DB.notices[i]);
}
function noticeBrief(id) {
  const n = NOTICE_BY_ID.get(id);
  if (!n) return null;
  return {
    notice_id: n.notice_id, jurisdiction: n.jurisdiction, authority: n.authority,
    notice_name: n.notice_name, notice_no: n.notice_no, notice_type: n.notice_type,
    issued_at: n.issued_at, effective_from: n.effective_from, status: n.status,
    source_url: n.source_url, db_reflected_at: n.db_reflected_at, row_count: n.row_count,
  };
}
function noticesOf(jurisdiction) {
  if (!NOTICE_DB || !Array.isArray(NOTICE_DB.notices)) return [];
  return NOTICE_DB.notices.filter((x) => x.jurisdiction === jurisdiction).map((x) => noticeBrief(x.notice_id));
}
function primaryNotice(jurisdiction) {
  if (!NOTICE_DB || !NOTICE_DB.meta || !NOTICE_DB.meta.latest_by_jurisdiction) return null;
  const p = NOTICE_DB.meta.latest_by_jurisdiction[jurisdiction];
  return p ? noticeBrief(p.primary_notice_id) : null;
}
function noticeMetaFor(jurisdiction) {
  return { notice: primaryNotice(jurisdiction), notices: noticesOf(jurisdiction), noticeDb: NOTICE_DB && NOTICE_DB.meta ? { retrieved_at: NOTICE_DB.meta.retrieved_at, db_reflected_at: NOTICE_DB.meta.db_reflected_at, count: NOTICE_DB.meta.count } : null };
}

function annex6Item(e) {
  const o = {
    index: e.i, name: e.n || '', ec: e.e || '', cas: e.c || '',
    cls: e.cl || [], h: e.h || [], pictos: e.p || [], signal: e.s || '',
  };
  if (e.lh) o.labelH = e.lh;
  if (e.sup) o.sup = e.sup;
  if (e.scl) o.scl = e.scl.slice(0, 8).map((x) => (String(x).length > 160 ? String(x).slice(0, 159) + '…' : String(x)));
  if (e.nt) o.notes = e.nt;
  return o;
}

function lookupAnnex6(cas, clpList) {
  const meta = (ANNEX6 && ANNEX6.meta) || {};
  const out = {
    status: 'missing', matchedBy: '',
    source: meta.source || 'EU Publications Office CELLAR · EUR-Lex 통합본',
    celex: meta.celex || '', retrieved: meta.retrieved || '', entries: meta.entries || 0,
    items: [],
  };
  if (!ANNEX6) { out.status = 'unavailable'; return out; }
  const hits = (ANNEX6_BY_CAS.get(cas) || []).slice();
  let by = hits.length ? 'cas' : '';
  if (!hits.length && Array.isArray(clpList)) {
    for (let i = 0; i < clpList.length; i++) {
      const idx = clpList[i] && clpList[i].index;
      if (idx && ANNEX6_BY_IDX.has(idx)) { hits.push(ANNEX6_BY_IDX.get(idx)); by = 'index'; }
    }
  }
  if (hits.length) { out.status = 'official'; out.matchedBy = by; out.items = hits.slice(0, 3).map(annex6Item); }
  return out;
}

/* ── HTTP ─────────────────────────────────────────────── */
function requestOnce(urlStr, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    let timer = null;
    let req = null;
    try {
      const u = new URL(urlStr);
      const ac = new AbortController();
      timer = setTimeout(() => { try { ac.abort(); } catch (e) {} }, Math.max(500, timeoutMs));
      req = https.get(
        u,
        { headers: { 'User-Agent': UA, Accept: '*/*', 'Accept-Language': 'ja,en;q=0.8' }, signal: ac.signal },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            if (timer) clearTimeout(timer);
            done({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') });
          });
          res.on('error', (e) => {
            if (timer) clearTimeout(timer);
            done({ status: null, err: (e && (e.code || e.name)) || 'res-error' });
          });
        }
      );
      req.on('error', (e) => {
        if (timer) clearTimeout(timer);
        done({ status: null, err: (e && (e.code || e.name || e.message)) || 'network-error' });
      });
    } catch (e) {
      if (timer) clearTimeout(timer);
      done({ status: null, err: 'bad-url' });
    }
  });
}

async function httpGetFollow(urlStr, timeoutMs, maxHops) {
  const deadline = Date.now() + timeoutMs;
  let url = urlStr;
  const hops = maxHops == null ? 3 : maxHops;
  for (let i = 0; i <= hops; i++) {
    const remain = deadline - Date.now();
    if (remain <= 0) return { status: null, err: 'timeout', finalUrl: url };
    const r = await requestOnce(url, remain);
    if (r.status == null) return { status: null, err: r.err, finalUrl: url };
    if ([301, 302, 303, 307, 308].indexOf(r.status) !== -1 && r.headers && r.headers.location && i < hops) {
      try { url = new URL(r.headers.location, url).toString(); } catch (e) { return { status: null, err: 'bad-location', finalUrl: url }; }
      continue;
    }
    r.finalUrl = url;
    return r;
  }
  return { status: null, err: 'too-many-redirects', finalUrl: url };
}

/* ── NITE-CHRIP ───────────────────────────────────────── */
async function fetchNitePage(cid, timeoutMs) {
  const url = NITE_PAGE + '?cid=' + encodeURIComponent(cid) + '&bcPtn=5';
  let r = await httpGetFollow(url, timeoutMs, 1);
  // 가끔 503 'Access denied' 를 돌려주므로 한 번 더 시도
  if (r.status == null || r.status >= 500 || /Access denied/i.test(r.body || '')) {
    await new Promise((ok) => setTimeout(ok, 600));
    const remain = Math.max(1500, timeoutMs - 600);
    r = await httpGetFollow(url, remain, 1);
  }
  return r;
}

async function fetchNite(cas, timeoutMs) {
  const out = { ok: false, found: false, http: null, ms: 0, error: null, chripId: null, page: null };
  const t0 = Date.now();
  const b64 = encodeURIComponent(Buffer.from(String(cas), 'utf8').toString('base64'));
  const url = NITE_SEARCH + '?_e_trans=&shMd=0&txNumSh=' + b64 + '&ltNumTp=1&bcPtn=5';
  let r = await httpGetFollow(url, timeoutMs, 3);
  out.http = r.status == null ? null : r.status;
  if (r.status == null) { out.ms = Date.now() - t0; out.error = r.err || 'network-error'; return out; }
  if (r.status >= 400) { out.ms = Date.now() - t0; out.error = 'http-' + r.status; return out; }

  const fu = String(r.finalUrl || '');
  if (/srhInput/.test(fu) || /err=EA0003/.test(fu)) {
    out.ok = true; out.found = false; out.ms = Date.now() - t0; return out;
  }
  let mCid = /cmpInfDsp\?cid=(C\d{3}-\d{3}-\d{2}[A-Z])/.exec(fu);
  if (!mCid) {
    // 중간 검색결과(후보 여러 건) 페이지일 수 있다 → 첫 후보 CHRIP_ID 로 이동
    const m2 = /(?:cmpInfDsp\?cid=|changeChrip\(')(C\d{3}-\d{3}-\d{2}[A-Z])/.exec(r.body || '');
    if (m2) {
      const remain = Math.max(3000, timeoutMs - (Date.now() - t0));
      const r2 = await fetchNitePage(m2[1], remain);
      out.http = r2.status == null ? null : r2.status;
      if (r2.status == null || r2.status >= 400) { out.ms = Date.now() - t0; out.error = r2.err || ('http-' + r2.status); return out; }
      out.ok = true; out.found = true; out.chripId = m2[1]; out.page = r2.body; out.ms = Date.now() - t0; return out;
    }
    // 데이터 없음 문구
    if (/対象データがありません|該当するデータがありません/.test(r.body || '')) {
      out.ok = true; out.found = false; out.ms = Date.now() - t0; return out;
    }
    out.ok = true; out.found = false; out.ms = Date.now() - t0; return out;
  }

  out.chripId = mCid[1];
  if (/Access denied/i.test(r.body || '') || !r.body || r.body.length < 5000) {
    const remain = Math.max(3000, timeoutMs - (Date.now() - t0));
    const r2 = await fetchNitePage(out.chripId, remain);
    out.http = r2.status == null ? null : r2.status;
    if (r2.status == null || r2.status >= 400 || /Access denied/i.test(r2.body || '')) {
      out.ms = Date.now() - t0; out.error = r2.err || ('http-' + r2.status); return out;
    }
    out.page = r2.body;
  } else {
    out.page = r.body;
  }
  out.ok = true; out.found = true; out.ms = Date.now() - t0;
  return out;
}

function htmlDecode(s) {
  return String(s)
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&amp;/g, '&');
}
function cellText(s) {
  return htmlDecode(String(s).replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}
function cap(s, n) {
  s = String(s == null ? '' : s);
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

/** NITE-CHRIP 물질 페이지 HTML → { general, sections:[{g,t,tables:[[[k,v],...],...]}] } */
function parseNitePage(html) {
  const out = { general: {}, sections: [] };
  if (!html) return out;

  // 최상위 분류(一般情報 / 国内法規制情報 / 外国法規制情報 / 有害性・リスク評価情報 / 試験結果・試験報告書)
  const groups = [];
  const re1 = /<div class="ac-node1[^"]*"[^>]*>([\s\S]*?)<\/div>/g;
  let m;
  while ((m = re1.exec(html))) {
    const t = cellText(m[1]);
    let g = 'other';
    if (/国内法規制/.test(t)) g = 'domestic';
    else if (/外国法規制/.test(t)) g = 'foreign';
    else if (/有害性/.test(t)) g = 'hazard';
    else if (/試験結果/.test(t)) g = 'test';
    else if (/一般情報/.test(t)) g = 'general';
    groups.push({ at: m.index, g });
  }
  function groupAt(idx) {
    let g = 'other';
    for (let i = 0; i < groups.length; i++) { if (groups[i].at <= idx) g = groups[i].g; else break; }
    return g;
  }

  // ac-node4 = 개별 정보원(법령) 노드
  const marks = [];
  const re4 = /<div class="ac-node4[^"]*"[^>]*>/g;
  while ((m = re4.exec(html))) marks.push({ at: m.index, end: re4.lastIndex });

  for (let i = 0; i < marks.length; i++) {
    const start = marks[i].end;
    const stop = i + 1 < marks.length ? marks[i + 1].at : Math.min(html.length, start + 120000);
    const chunk = html.slice(start, stop);
    let head = chunk;
    const cut = head.search(/データの説明|<a\s|<\/div>/);
    if (cut >= 0) head = head.slice(0, cut);
    const title = cap(cellText(head), 90);
    if (!title) continue;
    const g = groupAt(marks[i].at);

    const tables = [];
    const reT = /<table[^>]*class="[^"]*list-table[^"]*"[^>]*>([\s\S]*?)<\/table>/g;
    let tm;
    while ((tm = reT.exec(chunk)) && tables.length < 6) {
      const tb = tm[1];
      const rows = [];
      const reR = /<tr[^>]*>([\s\S]*?)<\/tr>/g;
      let rm;
      while ((rm = reR.exec(tb)) && rows.length < 14) {
        const reC = /<t[dh]\b([^>]*)>([\s\S]*?)<\/t[dh]>/g;
        let cm;
        const cells = [];
        while ((cm = reC.exec(rm[1]))) {
          cells.push({ hdr: /t-header/.test(cm[1] || ''), txt: cap(cellText(cm[2]), 160) });
        }
        let key = null;
        for (let c = 0; c < cells.length; c++) {
          const cell = cells[c];
          if (cell.hdr) key = cell.txt;
          else if (key !== null) { rows.push([key, cell.txt]); key = null; }
          else if (cell.txt) rows.push(['', cell.txt]);
        }
      }
      if (rows.length) tables.push(rows);
    }
    if (!tables.length) continue;
    out.sections.push({ g: g, t: title, tables: tables });

    // 일반정보
    if (title === '一般情報' && !Object.keys(out.general).length) {
      const first = (tables[0] || []);
      for (let k = 0; k < first.length; k++) {
        if (first[k][0]) out.general[first[k][0]] = first[k][1];
      }
    }
  }
  return out;
}

/* ── EPA SRS ──────────────────────────────────────────── */
const US_CATS = [
  { key: 'tsca_inv', label: 'TSCA Inventory', re: /^TSCA Inventory$/i },
  { key: 'tsca_rule', label: 'TSCA §6·§5(a)·§12(b)', re: /(TSCA\s*6|TSCA\s*5\(a\)|TSCA\s*12\(b\))/i },
  { key: 'tri', label: 'TRI · EPCRA 313', re: /Toxics Release Inventory/i },
  { key: 'cercla', label: 'CERCLA', re: /Comprehensive Environmental Response.*Hazardous Substances/i },
  { key: 'hap', label: 'CAA 유해대기오염물질(HAP)', re: /Hazardous Air Pollutants/i },
  { key: 'cwa', label: 'Clean Water Act', re: /Clean Water Act/i },
  { key: 'rcra', label: 'RCRA', re: /Hazardous Constituents|Hazardous Discarded|40 CFR 26|Land Disposal/i },
  { key: 'sdwa', label: 'SDWA 음용수', re: /Safe Drinking Water|National Primary Drinking Water/i },
  { key: 'ehs', label: 'EPCRA EHS', re: /Extremely Hazardous Substance List/i },
  { key: 'atsdr', label: 'ATSDR 우선물질목록', re: /Priority List of Hazardous Substances/i },
];

async function fetchSrs(cas, timeoutMs) {
  const out = { ok: false, http: null, error: null, name: '', listCount: 0, lists: [], highlights: [] };
  const r = await httpGetFollow(SRS_BASE + encodeURIComponent(cas), timeoutMs, 1);
  out.http = r.status == null ? null : r.status;
  if (r.status == null) { out.error = r.err || 'network-error'; return out; }
  if (r.status === 404) { out.ok = true; return out; } // SRS에 없음
  if (r.status >= 400) { out.error = 'http-' + r.status; return out; }
  let j;
  try { j = JSON.parse(r.body); } catch (e) { out.error = 'bad-json'; return out; }
  const recs = Array.isArray(j) ? j : (j ? [j] : []);
  if (!recs.length) { out.ok = true; return out; }
  const rec = recs[0] || {};
  out.name = String(rec.epaName || rec.systematicName || '');
  const set = new Set();
  const syns = Array.isArray(rec.synonyms) ? rec.synonyms : [];
  for (let i = 0; i < syns.length; i++) {
    const ln = String((syns[i] && syns[i].listName) || '').trim();
    if (ln) set.add(ln);
  }
  out.lists = Array.from(set).sort();
  out.listCount = out.lists.length;
  // 핵심 목록 하이라이트 (카테고리별 1개)
  for (let c = 0; c < US_CATS.length; c++) {
    const cat = US_CATS[c];
    const hits = out.lists.filter((l) => cat.re.test(l));
    if (hits.length) out.highlights.push({ key: cat.key, label: cat.label, lists: hits.slice(0, 3) });
  }
  out.ok = true;
  return out;
}

/* ── NITE 섹션 → 국가별 요약 ──────────────────────────── */
function rowsToMap(rows) {
  const o = {};
  for (let i = 0; i < (rows || []).length; i++) {
    const k = rows[i][0], v = rows[i][1];
    if (k && !(k in o)) o[k] = v;
  }
  return o;
}
function findRows(rows, names) {
  for (let i = 0; i < (rows || []).length; i++) {
    if (names.indexOf(rows[i][0]) !== -1) return rows[i][1];
  }
  return '';
}
function pickSections(parsed, group, re) {
  return (parsed.sections || []).filter((s) => (!group || s.g === group) && re.test(s.t));
}

function buildJp(parsed) {
  const secs = pickSections(parsed, 'domestic', /./).slice(0, 24);
  const out = { count: secs.length, chripId: parsed.general['CHRIP_ID'] || '', nameJa: parsed.general['日本語名'] || '', nameEn: parsed.general['英語名'] || '', formula: parsed.general['分子式'] || '', sections: [] };
  for (let i = 0; i < secs.length; i++) {
    const s = secs[i];
    const rows = [];
    const tb = s.tables[0] || [];
    for (let r = 0; r < tb.length && rows.length < 8; r++) {
      if (tb[r][0]) rows.push([cap(tb[r][0], 40), cap(tb[r][1], 160)]);
    }
    out.sections.push({
      t: s.t, tKo: jpTitleKo(s.t), rows: rows, n: s.tables.length,
      rowKeyKo: rows.map((r) => jpKeyKo(r[0])), rowValKo: rows.map((r) => jpValKo(r[1])),
    });
  }
  return out;
}

function buildEu(parsed) {
  const eu = { ec: '', registered: [], svhc: [], clp: [], restriction: [], ecInv: [] };
  const secs = (parsed.sections || []).filter((s) => s.g === 'foreign');
  for (let i = 0; i < secs.length; i++) {
    const s = secs[i];
    if (/REACH：登録物質|REACH: ?登録物質/.test(s.t)) {
      const r = s.tables[0] || [];
      const ec = findRows(r, ['EC番号', 'EC 番号']) || findRows(r, ['ECナンバー']);
      const nm = findRows(r, ['物質名称']) || findRows(r, ['名称']);
      if (ec || nm) eu.registered.push({ ec: ec, name: nm });
      if (ec && !eu.ec) eu.ec = ec;
    } else if (/高懸念物質|SVHC/.test(s.t)) {
      for (let k = 0; k < s.tables.length; k++) {
        const r = s.tables[k];
        const st = findRows(r, ['ステータス']);
        const ec = findRows(r, ['EC番号', 'EC 番号']);
        const nm = findRows(r, ['物質名称']);
        const reason = findRows(r, ['固有の有害性', '候補理由']);
        const date = findRows(r, ['収載日']);
        const sunset = findRows(r, ['サンセット日']);
        eu.svhc.push({ status: st, ec: ec, name: nm, reason: reason, date: date, sunset: sunset });
        if (ec && !eu.ec) eu.ec = ec;
      }
    } else if (/CLP.*調和分類/.test(s.t)) {
      for (let k = 0; k < s.tables.length; k++) {
        const r = s.tables[k];
        eu.clp.push({ index: findRows(r, ['Index番号', 'インデックス番号']), ec: findRows(r, ['EC番号', 'EC 番号']), name: findRows(r, ['Chemical Name', '化学物質名称', '物質名称']) });
        const ec = findRows(r, ['EC番号', 'EC 番号']); if (ec && !eu.ec) eu.ec = ec;
      }
    } else if (/制限物質/.test(s.t)) {
      for (let k = 0; k < s.tables.length; k++) {
        const r = s.tables[k];
        eu.restriction.push({ entry: findRows(r, ['エントリー番号']), ec: findRows(r, ['EC 番号', 'EC番号']), name: findRows(r, ['エントリー名称']), sub: findRows(r, ['エントリーの細分']), substance: findRows(r, ['物質名称']), cond: findRows(r, ['制限条件']) });
      }
    } else if (/ECインベントリ|EC Inventory/i.test(s.t)) {
      const r = s.tables[0] || [];
      eu.ecInv.push({ ec: findRows(r, ['EC番号', 'EC 番号']), name: findRows(r, ['EC名称']) });
    }
  }
  return eu;
}

function buildUsTsca(parsed) {
  const out = { inventory: [], snur: [], risk: [] };
  const secs = (parsed.sections || []).filter((s) => s.g === 'foreign');
  for (let i = 0; i < secs.length; i++) {
    const s = secs[i];
    if (/TSCAインベントリ|TSCA Inventory/i.test(s.t)) {
      for (let k = 0; k < s.tables.length; k++) {
        const r = s.tables[k];
        out.inventory.push({ name: findRows(r, ['TSCA名称', '化学物質名称']), flag: findRows(r, ['FLAG']), activity: findRows(r, ['ACTIVITY']), uvcb: findRows(r, ['UVCB']), def: findRows(r, ['DEF']) });
      }
    } else if (/SNUR|重要新規利用規則/.test(s.t)) {
      for (let k = 0; k < s.tables.length; k++) {
        const r = s.tables[k];
        out.snur.push({ section: findRows(r, ['Section番号']), name: findRows(r, ['SNUR名称', '化学物質名']) });
      }
    } else if (/TSCA.*(優先|リスク評価|リスク規制|リスク評価並びに規制)/.test(s.t)) {
      for (let k = 0; k < s.tables.length; k++) {
        const r = s.tables[k];
        const m = rowsToMap(r);
        out.risk.push(m);
      }
    }
  }
  return out;
}

function buildCn(parsed, cas) {
  const out = { hazardous: [], lists: [] };
  const secs = ((parsed && parsed.sections) || []).filter((s) => s.g === 'foreign');
  for (let i = 0; i < secs.length; i++) {
    const s = secs[i];
    if (/中国.*危険化学品目録|危険化学品目録/.test(s.t)) {
      for (let k = 0; k < s.tables.length; k++) {
        const r = s.tables[k];
        out.hazardous.push({ no: findRows(r, ['番号']), name: findRows(r, ['品名']), alias: findRows(r, ['別名']), note: findRows(r, ['備考']) });
      }
    }
  }
  // 중국 공식 고시 목록(위험화학품·신오염물질·엄격제한·우선통제·易制爆·易制毒) — build_cn_regulations.py 스냅샷
  const hits = CN_BY_CAS.get(String(cas || '')) || [];
  out.lists = hits.map((e) => ({
    list_id: e.list_id, list_name_zh: e.list_name_zh || '', list_name_ko: e.list_name_ko || '',
    list_no: e.list_no || '', name_zh: e.name_zh || '', alias_zh: e.alias_zh || '',
    name_en: e.name_en || '', name_ko: e.name_ko || '', group_zh: e.group_zh || '',
    category: e.category || '', conditions: e.conditions || '', note: e.note || '',
    notice_no: e.notice_no || '', effective_from: e.effective_from || '', source_url: e.source_url || '',
  }));
  return out;
}

/* ── EU 5개 구분 슬롯 (신규 · 기존 · 허가 · 금지/제한 · SVHC) ──────────
 * NITE-CHRIP 이 수록한 ECHA 목록(REACH 登録物質 · 高懸念物質(SVHC·Authorisation List) ·
 * 制限物質(Annex XVII) · EC Inventory)과 EC 번호 체계로만 판정한다.
 * EC 번호 체계: 2xx·3xx = EINECS(완제 기존화학물질), 4xx = ELINCS(신규 신고물질), 5xx = NLP.
 * EC 번호가 없거나 1xx·6xx~9xx 면 '미확인' — 추측하지 않는다. */
function ecSystemOf(ec) {
  const m = /^(\d)\d{2}-\d{3}-\d$/.exec(String(ec || '').trim());
  if (!m) return '';
  if (m[1] === '2' || m[1] === '3') return 'EINECS';
  if (m[1] === '4') return 'ELINCS';
  if (m[1] === '5') return 'NLP';
  return '';
}
function buildEuCategories(eu) {
  const loaded = eu && eu.status === 'list';
  const ec = String((eu && eu.ec) || '').trim();
  const sys = ecSystemOf(ec);
  const registered = (eu && eu.registered) || [];
  const reachReg = registered.length > 0;
  const svhcAll = (eu && eu.svhc) || [];
  const auth = svhcAll.filter((x) => /authoris|authoriz|허가/i.test(String(x.status || '')));
  const cand = svhcAll.filter((x) => /candidate|후보/i.test(String(x.status || '')));
  const restr = (eu && eu.restriction) || [];
  const regText = loaded || reachReg
    ? (reachReg ? ('REACH 등록물질 — NITE-CHRIP 수록(' + registered.map((x) => x.ec || x.name).slice(0, 2).join(', ') + ')') : 'REACH 등록물질 목록에 없음')
    : 'REACH 등록 여부 미확인';
  const newSlot = { key: 'new', label: '신규', en: 'New', status: '미확인', ecSystem: sys, ec: ec,
    detail: 'EC 번호 체계: ' + (sys || '확인 불가') + ' · ' + regText, items: [] };
  const exSlot = { key: 'existing', label: '기존', en: 'Existing', status: '미확인', ecSystem: sys, ec: ec,
    detail: 'EC 번호 체계: ' + (sys || '확인 불가') + ' · ' + regText, items: [] };
  if (sys === 'ELINCS') {
    newSlot.status = '해당'; newSlot.detail = 'EC ' + ec + ' — ELINCS(4xx, 신규화학물질 신고목록) · ' + regText;
    exSlot.status = '미등재'; exSlot.detail = 'EC ' + ec + ' — ELINCS(신규) 이므로 EINECS 기존화학물질 아님 · ' + regText;
  } else if (sys === 'EINECS') {
    exSlot.status = '해당'; exSlot.detail = 'EC ' + ec + ' — EINECS(2xx·3xx, 기존화학물질) · ' + regText;
    newSlot.status = '미등재'; newSlot.detail = 'EC ' + ec + ' — EINECS(기존) 이므로 ELINCS 신규화학물질 아님 · ' + regText;
  } else if (sys === 'NLP') {
    exSlot.status = '해당'; exSlot.detail = 'EC ' + ec + ' — NLP(5xx, No Longer Polymer) · ' + regText;
    newSlot.status = '미등재'; newSlot.detail = 'EC ' + ec + ' — NLP(5xx) 이므로 ELINCS 신규화학물질 아님 · ' + regText;
  } else {
    newSlot.detail = 'EC 번호 없음/형식 미확인 — 신규·기존 구분 미확인 · ' + regText;
    exSlot.detail = newSlot.detail;
  }
  const listNote = loaded ? '' : 'NITE-CHRIP EU 목록을 이번 응답에서 받지 못함';
  const authSlot = { key: 'authorisation', label: '허가', en: 'Annex XIV', status: loaded ? (auth.length ? '해당' : '미등재') : '미확인', items: auth.map((x) => ({ name: x.name || '', ec: x.ec || '', reason: x.reason || '', sunset: x.sunset || '', status: x.status || '' })) };
  const restrSlot = { key: 'restriction', label: '금지/제한', en: 'Annex XVII', status: loaded ? (restr.length ? '해당' : '미등재') : '미확인', items: restr.map((x) => ({ entry: x.entry || '', substance: x.substance || '', name: x.name || '', sub: x.sub || '', cond: x.cond || '', ec: x.ec || '' })) };
  const svhcSlot = { key: 'svhc', label: 'SVHC', en: 'Candidate List', status: loaded ? (cand.length ? '해당' : '미등재') : '미확인', items: cand.map((x) => ({ name: x.name || '', ec: x.ec || '', reason: x.reason || '', date: x.date || '', status: x.status || '' })) };
  if (!loaded) { authSlot.detail = listNote; restrSlot.detail = listNote; svhcSlot.detail = listNote; }
  return { ec: ec, ecSystem: sys, reachRegistered: reachReg, slots: [newSlot, exSlot, authSlot, restrSlot, svhcSlot] };
}

/* ── 조립 ─────────────────────────────────────────────── */
function kstNow() {
  return new Date(Date.now() + 9 * 3600 * 1000).toISOString().replace(/\.\d{3}Z$/, '+09:00');
}

function buildResponse(cas, nite, srs, opts) {
  const o = opts || {};
  const parsed = (nite && nite.ok && nite.found) ? parseNitePage(nite.page) : null;

  // 미국 — EPA SRS (공식 API 실시간) + NITE-CHRIP TSCA (공식 목록)
  const us = { status: 'wait', source: '', srs: null, tsca: null };
  if (srs && srs.ok) {
    us.srs = { ok: true, name: srs.name, listCount: srs.listCount, lists: srs.lists, highlights: srs.highlights };
    us.status = 'live';
  } else if (srs) {
    us.srs = { ok: false, error: srs.error || 'error' };
  }
  if (parsed) {
    const tsca = buildUsTsca(parsed);
    if (tsca.inventory.length || tsca.snur.length || tsca.risk.length) us.tsca = tsca;
  }
  us.source = us.status === 'live'
    ? ('EPA SRS REST API(실시간)' + (us.tsca ? ' + NITE-CHRIP TSCA' : ''))
    : (us.tsca ? 'NITE-CHRIP TSCA(공식 목록)' : 'EPA SRS · NITE-CHRIP');
  us.status = us.status === 'live' ? 'live' : (us.tsca ? 'list' : 'wait');
  Object.assign(us, noticeMetaFor('US'));

  // EU — NITE-CHRIP 수록 ECHA(REACH·CLP) 목록 (ECHA 직접 호출은 WAF 차단)
  const eu = { status: 'wait', ec: '', registered: [], svhc: [], clp: [], restriction: [], ecInv: [] };
  if (parsed) {
    const e = buildEu(parsed);
    eu.ec = e.ec; eu.registered = e.registered; eu.svhc = e.svhc; eu.clp = e.clp; eu.restriction = e.restriction; eu.ecInv = e.ecInv;
    eu.status = 'list';
  } else if (nite && nite.ok) {
    eu.status = 'missing';
  }
  // EU CLP 조화분류(Annex VI) — NITE-CHRIP EU 목록과 별개로 CAS(또는 CLP Index)로 직접 조회
  eu.annexVI = lookupAnnex6(cas, eu.clp);
  eu.categories = buildEuCategories(eu);
  eu.categories.updatedAt = kstNow();
  Object.assign(eu, noticeMetaFor('EU'));

  // 일본 — NITE-CHRIP 실시간 공개 조회
  const jp = { status: 'wait', chripId: '', nameJa: '', nameEn: '', formula: '', count: 0, sections: [] };
  if (parsed) {
    const j = buildJp(parsed);
    jp.chripId = j.chripId; jp.nameJa = j.nameJa; jp.nameEn = j.nameEn; jp.formula = j.formula; jp.count = j.count; jp.sections = j.sections;
    jp.status = 'live';
  } else if (nite && nite.ok) {
    jp.status = 'missing';
  }
  Object.assign(jp, noticeMetaFor('JP'));
  jp.glossary = JP_KO ? { updated: JP_KO.meta.updated, titleCount: JP_KO.meta.counts.titles } : null;

  // 중국 — NITE-CHRIP 수록 위험화학품 목록 + 중국 공식 고시 DB(cn-regulations.json)
  const cn = { status: 'wait', hazardous: [], lists: [], listCount: 0 };
  const cnBuilt = buildCn(parsed, cas);
  cn.hazardous = cnBuilt.hazardous;
  if (CN_REG) {
    cn.lists = cnBuilt.lists;
    cn.listCount = cn.lists.length;
  }
  if (CN_REG) {
    cn.status = 'list';
  } else if (parsed) {
    cn.status = 'list';
  } else if (nite && nite.ok) {
    cn.status = 'missing';
  }
  if (CN_REG && CN_REG.meta) {
    cn.db = {
      retrieved: CN_REG.meta.retrieved || '', entryCount: CN_REG.meta.entry_count || 0,
      casCount: CN_REG.meta.cas_count || 0, listCountTotal: CN_REG.meta.list_count || 0,
      lists: (CN_REG.meta.lists || []).map((x) => ({ list_id: x.list_id, name_zh: x.name_zh, name_ko: x.name_ko, notice_no: x.notice_no, effective_from: x.effective_from, row_count: x.row_count, cas_count: x.cas_count })),
      infoOnly: CN_REG.meta.info_only || [],
    };
  }
  Object.assign(cn, noticeMetaFor('CN'));

  return {
    cas: cas,
    checkedAt: kstNow(),
    nite: {
      ok: !!(nite && nite.ok),
      found: !!(nite && nite.found),
      ms: nite ? nite.ms : null,
      http: nite ? nite.http : null,
      error: nite ? nite.error : 'not-called',
    },
    us: us,
    eu: eu,
    jp: jp,
    cn: cn,
  };
}

/* ── 캐시 (웜 인스턴스 메모리, 10분) ──────────────────── */
const MEM = new Map();
const MEM_TTL = 10 * 60 * 1000;
function memGet(cas) {
  const x = MEM.get(cas);
  if (!x) return null;
  if (Date.now() - x.at > MEM_TTL) { MEM.delete(cas); return null; }
  return x.v;
}
function memSet(cas, v) {
  if (MEM.size > 60) { const k = MEM.keys().next().value; MEM.delete(k); }
  MEM.set(cas, { at: Date.now(), v: v });
}

module.exports = async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');

  const q = req.query || {};
  const raw = Array.isArray(q.cas) ? q.cas[0] : q.cas || '';
  const cas = String(raw).replace(/\s+/g, '').trim();
  if (!/^\d{2,7}-\d{2}-\d$/.test(cas)) {
    res.status(400).json({ error: 'invalid-cas' });
    return;
  }
  const cached = memGet(cas);
  if (cached) {
    res.status(200).json(cached);
    return;
  }
  try {
    const both = await Promise.all([
      fetchNite(cas, 26000).catch((e) => ({ ok: false, found: false, error: 'nite-exception', ms: 0, http: null })),
      fetchSrs(cas, 9000).catch((e) => ({ ok: false, error: 'srs-exception' })),
    ]);
    const v = buildResponse(cas, both[0], both[1], {});
    if (v.nite.ok) memSet(cas, v);
    res.status(200).json(v);
  } catch (e) {
    res.status(200).json({
      cas: cas, checkedAt: kstNow(),
      nite: { ok: false, found: false, ms: null, http: null, error: 'exception' },
      us: { status: 'wait' }, eu: { status: 'wait' }, jp: { status: 'wait' }, cn: { status: 'wait' },
    });
  }
};

module.exports._internal = { parseNitePage, buildResponse, fetchNite, fetchSrs, lookupAnnex6, buildJp, buildCn };
