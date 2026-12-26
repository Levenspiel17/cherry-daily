'use strict';
/**
 * Cherry #cas — 중국 공식 고시 목록 DB (cn-regulations.json) 를 그대로 돌려주는 엔드포인트.
 * 미니앱 백엔드(docs/app.py)가 페이지 파일(cn_regulations.js)을 못 읽을 때 이 응답으로 보강한다.
 * 0원 · 공식 원문 목록만. 비밀키 없음.
 */
const CN = require('./cn-regulations.json');

module.exports = async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=300');
  res.status(200).json(CN);
};
