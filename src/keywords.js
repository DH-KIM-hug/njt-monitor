'use strict';

const fs = require('fs');
const path = require('path');
const { CollectError } = require('./api');

function cleanList(list, field) {
  if (!Array.isArray(list)) {
    throw new CollectError(`키워드 설정의 ${field}는 배열이어야 합니다.`, { category: 'config' });
  }
  const out = [];
  for (const value of list) {
    if (typeof value !== 'string') {
      throw new CollectError(`키워드 설정의 ${field}에 문자열이 아닌 값이 있습니다.`, { category: 'config' });
    }
    const trimmed = value.trim();
    if (trimmed) out.push(trimmed);
  }
  return [...new Set(out)];
}

/**
 * 키워드 설정을 읽고 검증합니다. 파일이 없거나 손상되면 빈 목록으로 바꾸지 않고 오류를 던집니다
 * (README §12: 빈 목록이면 모든 공고가 통과하므로).
 * @returns {{ keywords: string[], excludeKeywords: string[], demandInstitutions: string[] }}
 */
function loadKeywords(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    throw new CollectError(`키워드 설정 파일을 읽을 수 없습니다: ${path.basename(file)}`, { category: 'config' });
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new CollectError(`키워드 설정 파일 형식이 올바르지 않습니다: ${path.basename(file)}`, { category: 'config' });
  }
  if (!json || typeof json !== 'object') {
    throw new CollectError('키워드 설정 파일 최상위 구조가 올바르지 않습니다.', { category: 'config' });
  }
  const keywords = cleanList(json.keywords, 'keywords');
  const excludeKeywords = cleanList(json.excludeKeywords ?? [], 'excludeKeywords');
  const demandInstitutions = cleanList(json.demandInstitutions ?? [], 'demandInstitutions');
  if (keywords.length === 0) {
    throw new CollectError('포함 키워드가 비어 있습니다. 설정을 확인하세요.', { category: 'config' });
  }
  return { keywords, excludeKeywords, demandInstitutions };
}

module.exports = { loadKeywords };
