// 아주 단순한 JSON 파일 저장소 (목소리 목록, API 키)
// Railway에서는 Volume을 /data 에 연결하고 DATA_DIR=/data 로 설정해야 재배포해도 안 지워짐
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

// Railway에서 Volume을 붙이면 RAILWAY_VOLUME_MOUNT_PATH 가 자동으로 생겨서 DATA_DIR 변수 없이도 됨
const DATA_DIR = process.env.DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || './data';
const DB_FILE = path.join(DATA_DIR, 'db.json');

fs.mkdirSync(DATA_DIR, { recursive: true });

let db = { voices: [], keys: [] };
try {
  db = { voices: [], keys: [], ...JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) };
} catch {
  /* 처음 실행이면 파일이 없음 */
}

function save() {
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DB_FILE);
}

export const newId = (prefix) => prefix + '_' + crypto.randomBytes(8).toString('hex');
const hash = (s) => crypto.createHash('sha256').update(s).digest('hex');

// ---------- 목소리 ----------
export function listVoices() {
  return db.voices.map(publicVoice);
}
export function getVoice(id) {
  return db.voices.find((v) => v.id === id) || null;
}
export function addVoice(v) {
  db.voices.unshift(v);
  save();
  return v;
}
export function updateVoice(id, patch) {
  const v = getVoice(id);
  if (!v) return null;
  Object.assign(v, patch);
  save();
  return v;
}
export function removeVoice(id) {
  const before = db.voices.length;
  db.voices = db.voices.filter((v) => v.id !== id);
  // 지워진 목소리는 제한된 키의 허용 목록에서도 빼기 (제한 자체는 그대로 유지)
  for (const k of db.keys) if (Array.isArray(k.voiceIds)) k.voiceIds = k.voiceIds.filter((x) => x !== id);
  save();
  return db.voices.length !== before;
}
export function publicVoice(v) {
  const { fishModelId, ...rest } = v;
  return rest;
}

// ---------- API 키 ----------
// voiceIds 가 배열이면 그 목소리만, 없으면(null) 모든 목소리를 쓸 수 있는 키
export function createKey(name, voiceIds = null) {
  const key = 'vt_' + crypto.randomBytes(24).toString('base64url');
  const rec = {
    id: newId('key'),
    name: name || '이름 없는 키',
    prefix: key.slice(0, 9),
    hash: hash(key),
    createdAt: new Date().toISOString(),
    lastUsedAt: null,
    uses: 0,
    allVoices: !Array.isArray(voiceIds),
    voiceIds: Array.isArray(voiceIds) ? voiceIds : [],
  };
  db.keys.unshift(rec);
  save();
  return { ...publicKey(rec), key }; // 전체 키는 이때 한 번만 보여줌
}
export function listKeys() {
  return db.keys.map(publicKey);
}
export function removeKey(id) {
  const before = db.keys.length;
  db.keys = db.keys.filter((k) => k.id !== id);
  save();
  return db.keys.length !== before;
}
export function checkKey(key) {
  if (!key || !key.startsWith('vt_')) return null;
  const h = hash(key);
  const rec = db.keys.find((k) => k.hash === h);
  if (!rec) return null;
  rec.lastUsedAt = new Date().toISOString();
  rec.uses = (rec.uses || 0) + 1;
  save();
  return rec;
}
function publicKey(k) {
  const { hash: _h, ...rest } = k;
  return rest;
}
