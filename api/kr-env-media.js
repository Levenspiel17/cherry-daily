'use strict';
/**
 * Cherry #cas — 한국 환경매체법(KR) 별표 물질 목록 DB (kr-env-media-data.json) 를 그대로 돌려주는 엔드포인트.
 *  - chem-newsletter/scripts/build_kr_env_media.py 가 국가법령정보센터(law.go.kr) 별표 원문에서 만든 스냅샷.
 *  - 미니앱 백엔드(docs/app.py)가 80파일 제한으로 kr_env_media.js 를 못 실었을 때 이 응답에서 받아 캐시한다.
 *  - #cas 페이지 아래 「환경매체법 (대기·물·토양·폐기물·악취)」 패널도 이 응답을 읽는다.
 * 0원 · 공식 원문 목록만. 비밀키 없음.
 */
const ENV_DB = require('./kr-env-media-data.json');

module.exports = async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=300');
  res.status(200).json(ENV_DB);
};
