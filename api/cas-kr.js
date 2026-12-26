'use strict';
/**
 * Cherry #cas — 한국 공식 화학물질 OpenAPI 서버사이드 프록시 (Vercel Serverless Function).
 *
 *   GET /api/cas-kr?cas=79-01-6
 *     → { cas, checkedAt, ketchup, keco, kreachDisclosure, ghs, kosha }
 *
 * - ketchup: K-REACH 화학물질통합검색 '전체 물질 엑셀' 스냅샷(api/ketchup-regulations.json) —
 *   화학물질정보처리시스템(kreach.mcee.go.kr)에서 빈 검색어로 [검색]→[엑셀]을 눌러 받는
 *   전체 물질 엑셀(2026-12-26 47,531행)의 규제유형 컬럼을 CAS별로 옮긴 스냅샷.
 * - 한국환경공단 화학물질 정보(15149420): JSON — 규제유형별 고시일자·고시번호(실시간)
 * - 한국산업안전보건공단 MSDS 조회(15157612): XML — 목록(getChemList001) + 15. 법적 규제현황(getChemDetail151)
 * - ① 한국 공식 GHS = K-REACH 정보공개 스냅샷(api/kreach-disclosure.json) —
 *   화학물질정보처리시스템(kreach.mcee.go.kr) 통합자료실의 「화학물질의 정보공개」
 *   엑셀(별표 1 유해성심사결과·별표 2 유해성평가결과)에서 뽑은 값(kreachDisclosure).
 *   한국환경공단 유독물 GHS(15149423)는 업데이트 지연으로 기준에서 제외(2026-12-26).
 *
 * 인증키는 Vercel 프로젝트 환경변수 `DATA_GO_KR_API_KEY` 에서만 읽는다.
 * 키 원문은 코드·응답·로그 어디에도 남기지 않는다.
 */

const https = require('https');

const KECO_CHEM_URL = 'https://apis.data.go.kr/B552584/kecoapi/ncissbstn/chemSbstnList'; // 15149420
const KOSHA_LIST_URL = 'https://apis.data.go.kr/B552468/msdschem1/getChemList001'; // 15157612 목록
const KOSHA_DETAIL15_URL = 'https://apis.data.go.kr/B552468/msdschem1/getChemDetail151'; // 15157612 15. 법적 규제현황
const KOSHA_VIEW_URL = 'https://msds.kosha.or.kr/MSDSInfo/kcic/msdsdetail.do?chem_id=';
const UA = 'Cherry-CAS-Serverless/1.0 (+https://rpc1-cherry.vercel.app/)';

/* ── K-REACH 정보공개 스냅샷 (화학물질정보처리시스템 통합자료실 공개 엑셀) ──
 * chem-newsletter/scripts/build_kreach_disclosure.py 가 최신 [정보공개] 게시글의
 * 별표 1(유해성심사결과)·별표 2(유해성평가결과) 엑셀에서 CAS별로 뽑아 api/kreach-disclosure.json 에 저장. */
let KREACH_DISC = null;
try { KREACH_DISC = require('./kreach-disclosure.json'); } catch (e) { KREACH_DISC = null; }

/* ── K-REACH 화학물질통합검색 전체 물질 엑셀 스냅샷 (규제유형) ──
 * chem-newsletter/scripts/build_ketchup_regulations.py 가 kreach.mcee.go.kr
 * 화학물질통합검색의 전체 물질 엑셀(빈 검색어→[검색]→[엑셀])을 받아 CAS별로 뽑아
 * api/ketchup-regulations.json 에 저장한다. */
let KETCHUP = null;
try { KETCHUP = require('./ketchup-regulations.json'); } catch (e) { KETCHUP = null; }

/* ── 한국 환경매체법 별표 물질목록 DB (대기·물·토양·폐기물·악취·잔류성·지하수·환경보건) ──
 * chem-newsletter/scripts/build_kr_env_media.py 가 국가법령정보센터(law.go.kr) 별표 원문에서
 * 뽑아 api/kr-env-media-data.json 에 저장한다. 0원·공개 원문만. */
let KR_ENV = null;
try { KR_ENV = require('./kr-env-media-data.json'); } catch (e) { KR_ENV = null; }

function envMediaLookup(cas) {
  const meta = (KR_ENV && KR_ENV.meta) || {};
  const out = {
    status: 'unavailable',
    title: meta.title || '',
    retrieved: meta.retrieved_at || '',
    db_reflected_at: meta.db_reflected_at || '',
    counts: meta.counts || {},
    matches: [],
    group_matches: [],
  };
  if (!KR_ENV || !KR_ENV.by_cas) return out;
  const m = KR_ENV.by_cas[cas] || [];
  const g = (KR_ENV.by_rep_cas || {})[cas] || [];
  out.matches = m.slice(0, 40);
  out.group_matches = g.slice(0, 40);
  out.status = (m.length || g.length) ? 'matched' : 'missing';
  return out;
}

function ketchupLookup(cas) {
  const meta = (KETCHUP && KETCHUP.meta) || {};
  const out = {
    status: 'unavailable',
    source: meta.source || '',
    publisher: meta.publisher || '',
    siteUrl: meta.siteUrl || '',
    downloadUrl: meta.downloadUrl || '',
    fileName: meta.fileName || '',
    fileDate: meta.fileDate || '',
    retrieved: meta.retrieved || '',
    latestHighNo: meta.latestHighNo || '',
    latestNotice: meta.latestNotice || {},
    fields: meta.fields || {},
    counts: meta.counts || {},
    entry: null,
  };
  if (!KETCHUP || !KETCHUP.entries) return out;
  const e = KETCHUP.entries[cas];
  if (e) { out.status = 'official'; out.entry = e; } else { out.status = 'missing'; }
  return out;
}

function kreachDisclosureLookup(cas) {
  const meta = (KREACH_DISC && KREACH_DISC.meta) || {};
  const out = {
    status: 'unavailable',
    source: meta.source || '',
    publisher: meta.publisher || '',
    postedAt: meta.postedAt || '',
    boardNo: meta.boardNo || '',
    notice: meta.notice || '',
    retrieved: meta.retrieved || '',
    listUrl: meta.listUrl || '',
    counts: meta.counts || {},
    items: [],
  };
  if (!KREACH_DISC || !KREACH_DISC.entries) return out;
  const hits = KREACH_DISC.entries[cas] || [];
  out.status = hits.length ? 'official' : 'missing';
  out.items = hits.slice(0, 8);
  return out;
}

function httpGet(base, params, timeoutMs) {
  return new Promise((resolve) => {
    let url;
    try {
      url = new URL(base + '?' + new URLSearchParams(params).toString());
    } catch (e) {
      resolve({ status: null, body: '', err: 'bad-url' });
      return;
    }
    const req = https.get(url, { headers: { 'User-Agent': UA, Accept: '*/*' } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.setTimeout(timeoutMs || 8000, () => {
      req.destroy(new Error('timeout'));
    });
    req.on('error', (e) => resolve({ status: null, body: '', err: (e && (e.code || e.name)) || 'network-error' }));
  });
}

function xmlUnesc(s) {
  return String(s)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

function xmlPick(txt, tag) {
  const m = txt.match(new RegExp('<' + tag + '>([\\s\\S]*?)<\\/' + tag + '>'));
  return m ? xmlUnesc(m[1].trim()) : '';
}

/** data.go.kr 게이트웨이 오류 XML(OpenAPI_ServiceResponse) → 정규화된 오류 dict, 아니면 null */
function gatewayError(txt) {
  if (!txt || txt.indexOf('OpenAPI_ServiceResponse') === -1) return null;
  const errMsg = xmlPick(txt, 'errMsg');
  if (!errMsg) return null;
  return {
    error: errMsg,
    message: xmlPick(txt, 'returnAuthMsg'),
    reasonCode: xmlPick(txt, 'returnReasonCode'),
  };
}

async function kecoCall(key, url, cas) {
  const out = { ok: false, http: null, items: [] };
  if (!key) {
    out.error = 'no-key';
    return out;
  }
  const r = await httpGet(
    url,
    { serviceKey: key, pageNo: 1, numOfRows: 10, searchGubun: 2, searchNm: cas, returnType: 'JSON' },
    8000
  );
  out.http = r.status;
  if (r.status == null) {
    out.error = r.err || 'network-error';
    return out;
  }
  const gw = gatewayError(r.body);
  if (gw) {
    Object.assign(out, gw);
    return out;
  }
  let j;
  try {
    j = JSON.parse(r.body);
  } catch (e) {
    out.error = 'bad-json';
    return out;
  }
  const hdr = (j && j.header) || {};
  const body = (j && j.body) || {};
  out.resultCode = String(hdr.resultCode || '');
  out.resultMsg = String(hdr.resultMsg || '');
  let items = body.items || [];
  if (items && !Array.isArray(items) && typeof items === 'object') items = [items];
  if (!Array.isArray(items)) items = [];
  out.items = items;
  out.totalCount = body.totalCount;
  out.ok = out.resultCode === '200';
  if (!out.ok) out.error = (out.resultCode + ' ' + out.resultMsg).trim() || 'keco-error';
  return out;
}

async function koshaCall(key, cas) {
  const out = { ok: false, http: null, items: [], detail15: null };
  if (!key) {
    out.error = 'no-key';
    return out;
  }
  const r = await httpGet(
    KOSHA_LIST_URL,
    { serviceKey: key, searchWrd: cas, searchCnd: 1, numOfRows: 10, pageNo: 1 },
    8000
  );
  out.http = r.status;
  if (r.status == null) {
    out.error = r.err || 'network-error';
    return out;
  }
  const gw = gatewayError(r.body);
  if (gw) {
    Object.assign(out, gw);
    return out;
  }
  const txt = r.body || '';
  out.resultCode = xmlPick(txt, 'resultCode');
  out.resultMsg = xmlPick(txt, 'resultMsg');
  out.totalCount = xmlPick(txt, 'totalCount');
  const items = [];
  const re = /<item>([\s\S]*?)<\/item>/g;
  let im;
  while ((im = re.exec(txt)) !== null) {
    const obj = {};
    const fre = /<([A-Za-z0-9_]+)>([\s\S]*?)<\/\1>/g;
    let fm;
    while ((fm = fre.exec(im[1])) !== null) obj[fm[1]] = xmlUnesc(fm[2].trim());
    items.push(obj);
  }
  // 같은 CAS가 여러 건이면 정확히 일치하는 항목을 맨 앞에 두어 화면이 그 항목을 쓰게 한다
  items.sort((a, b) => ((b.casNo || '').trim() === cas ? 1 : 0) - ((a.casNo || '').trim() === cas ? 1 : 0));
  out.items = items;
  out.ok = out.resultCode === '00' || out.resultCode === '0' || out.resultCode === '200' || items.length > 0;
  if (!out.ok) out.error = (out.resultCode + ' ' + out.resultMsg).trim() || 'kosha-error';
  // 정확히 같은 CAS가 있을 때만 15. 법적 규제현황을 조회한다(부분 일치 항목의 규제를 빌려오지 않음)
  if (out.ok && items.length && String(items[0].casNo || '').trim() === cas && items[0].chemId) {
    out.detail15 = await koshaDetail15(key, items[0].chemId);
  }
  return out;
}

/* 15157612 getChemDetail151 — MSDS 「15. 법적 규제현황」(원문 항목 그대로)
 *   lev(1~3) · msdsItemCode · upMsdsItemCode · msdsItemNameKor · itemDetail · ordrIdx */
async function koshaDetail15(key, chemId) {
  const out = { ok: false, chemId: chemId, http: null, url: KOSHA_VIEW_URL + encodeURIComponent(chemId) + '&viewType=msds', items: [] };
  const r = await httpGet(KOSHA_DETAIL15_URL, { serviceKey: key, chemId: chemId }, 8000);
  out.http = r.status;
  if (r.status == null) { out.error = r.err || 'network-error'; return out; }
  const gw = gatewayError(r.body);
  if (gw) { Object.assign(out, gw); return out; }
  const txt = r.body || '';
  out.resultCode = xmlPick(txt, 'resultCode');
  out.resultMsg = xmlPick(txt, 'resultMsg');
  const re = /<item>([\s\S]*?)<\/item>/g;
  let im;
  while ((im = re.exec(txt)) !== null) {
    const obj = {};
    const fre = /<([A-Za-z0-9_]+)>([\s\S]*?)<\/\1>/g;
    let fm;
    while ((fm = fre.exec(im[1])) !== null) obj[fm[1]] = xmlUnesc(fm[2].trim());
    if (obj.msdsItemCode) {
      out.items.push({
        lev: Number(obj.lev || 0), code: obj.msdsItemCode, up: obj.upMsdsItemCode || '',
        name: obj.msdsItemNameKor || '', detail: obj.itemDetail || '', ordr: Number(obj.ordrIdx || 0),
      });
    }
  }
  out.ok = out.resultCode === '00' || out.resultCode === '0' || out.resultCode === '200' || out.items.length > 0;
  if (!out.ok) out.error = (out.resultCode + ' ' + out.resultMsg).trim() || 'kosha-detail15-error';
  return out;
}

function kstNow() {
  return new Date(Date.now() + 9 * 3600 * 1000).toISOString().replace(/\.\d{3}Z$/, '+09:00');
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
  const key = String(process.env.DATA_GO_KR_API_KEY || '').trim();
  if (!key) {
    res.status(503).json({ cas, error: 'no-key' });
    return;
  }
  const [keco, kosha] = await Promise.all([
    kecoCall(key, KECO_CHEM_URL, cas),
    koshaCall(key, cas),
  ]);
  // ① 한국 공식 GHS: 15149423(유독물 GHS)은 기준에서 제외 → K-REACH 정보공개 스냅샷으로 교체
  const kreachDisclosure = kreachDisclosureLookup(cas);
  const ketchup = ketchupLookup(cas);
  const ghs = { ok: false, excluded: true, error: 'excluded-15149423', items: [] };
  const envMedia = envMediaLookup(cas);   // 한국 환경매체법(대기·물·토양·폐기물·악취 등) 별표 매칭
  res.status(200).json({ cas, checkedAt: kstNow(), ketchup, keco, kreachDisclosure, ghs, kosha, envMedia });
};
