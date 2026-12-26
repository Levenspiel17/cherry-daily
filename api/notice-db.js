'use strict';
/**
 * Cherry #cas — 전세계 5개국(KR·EU·US·JP·CN) 공식 고시 메타 DB (regulation_notice).
 * chem-newsletter/scripts/build_notice_db.py 가 만든 notice-db.json 을 그대로 돌려준다.
 * 0원 · 공식 원문 메타만. 비밀키 없음.
 */
const DB = require('./notice-db-data.json');

module.exports = async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=300');
  res.status(200).json(DB);
};
