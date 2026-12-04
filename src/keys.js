'use strict';

const fs = require('fs');

/**
 * 인증키 정규화. 이미 URL 인코딩된 값(%를 포함)은 디코딩해서,
 * HTTP 클라이언트가 한 번만 인코딩하도록 디코딩된 형태로 돌려줍니다 (docs/SPEC.md §3.2).
 * 잘못된 인코딩이면 null.
 */
function getApiKey(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!trimmed.includes('%')) return trimmed;
  try {
    return decodeURIComponent(trimmed);
  } catch {
    return null;
  }
}

/**
 * .env 파일을 읽어 env에 아직 없는 값만 채웁니다. 파일이 없으면 false.
 * 값은 어디에도 출력하지 않습니다.
 */
function loadEnvFile(filePath, env = process.env) {
  if (!fs.existsSync(filePath)) return false;
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const name = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    const quoted = (value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"));
    if (quoted && value.length >= 2) value = value.slice(1, -1);
    if (env[name] === undefined || env[name] === '') env[name] = value;
  }
  return true;
}

/**
 * 문자열에 인증키(디코딩·인코딩 두 형식 모두)가 있으면 가립니다.
 * 오류 메시지를 출력하기 전에 마지막으로 거치는 안전장치입니다.
 */
function redact(text, key) {
  let out = text === null || text === undefined ? '' : String(text);
  if (!key) return out;
  for (const variant of new Set([key, encodeURIComponent(key)])) {
    if (variant) out = out.split(variant).join('[인증키 가림]');
  }
  return out;
}

module.exports = { getApiKey, loadEnvFile, redact };
