'use strict';
/**
 * Cherry #cas — 전세계 5개국(KR·EU·US·JP·CN) 공식 고시 메타 DB (regulation_notice).
 * chem-newsletter/scripts/build_notice_db.py 가 만든 notice-db-data.json 을 그대로 돌려준다.
 * 미니앱 백엔드(docs/app.py)가 80파일 제한으로 로컬 사본을 못 실었을 때 이 응답에서
 * 고시 메타 + 일본 한일 병기 사전(jp_ko_glossary)을 함께 받아 캐시한다.
 * 0원 · 공식 원문 메타만. 비밀키 없음.
 */
const DB = require('./notice-db-data.json');
let GLOSSARY = null;
try { GLOSSARY = require('./jp-ko-glossary.json'); } catch (e) { GLOSSARY = null; }

module.exports = async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=300');
  if (GLOSSARY) res.status(200).json(Object.assign({}, DB, { jp_ko_glossary: GLOSSARY }));
  else res.status(200).json(DB);
};
