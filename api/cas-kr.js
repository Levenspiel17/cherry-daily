'use strict';
/**
 * Cherry #cas — 한국 공식 화학물질 OpenAPI 서버사이드 프록시 (Vercel Serverless Function).
 *
 *   GET /api/cas-kr?cas=79-01-6
 *     → { cas, checkedAt, keco, ghs, kosha }
 *
 * - 한국환경공단 화학물질 정보(15149420) · 유독물 GHS 정보(15149423): JSON
 * - 한국산업안전보건공단 MSDS 조회(15157612): XML
 *
 * 인증키는 Vercel 프로젝트 환경변수 `DATA_GO_KR_API_KEY` 에서만 읽는다.
 * 키 원문은 코드·응답·로그 어디에도 남기지 않는다.
 */

const https = require('https');

const KECO_CHEM_URL = 'https://apis.data.go.kr/B552584/kecoapi/ncissbstn/chemSbstnList'; // 15149420
const KECO_GHS_URL = 'https://apis.data.go.kr/B552584/kecoapi/ncisghs/ghsList'; // 15149423
const KOSHA_LIST_URL = 'https://apis.data.go.kr/B552468/msdschem1/getChemList001'; // 15157612
const UA = 'Cherry-CAS-Serverless/1.0 (+https://rpc1-cherry.vercel.app/)';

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
  const out = { ok: false, http: null, items: [] };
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
  out.items = items;
  out.ok = out.resultCode === '00' || out.resultCode === '0' || out.resultCode === '200' || items.length > 0;
  if (!out.ok) out.error = (out.resultCode + ' ' + out.resultMsg).trim() || 'kosha-error';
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
  const [keco, ghs, kosha] = await Promise.all([
    kecoCall(key, KECO_CHEM_URL, cas),
    kecoCall(key, KECO_GHS_URL, cas),
    koshaCall(key, cas),
  ]);
  res.status(200).json({ cas, checkedAt: kstNow(), keco, ghs, kosha });
};
