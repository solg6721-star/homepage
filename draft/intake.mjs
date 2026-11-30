import { createHash, timingSafeEqual } from 'node:crypto';
import { get, list, put } from '@vercel/blob';

const applicationPrefix = 'applications/';
const matchPrefix = 'matches/';
const validRoles = ['business', 'creator'];
const validServices = ['influencer', 'blog'];
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const noCache = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };

function reply(body, status = 200) {
  return Response.json(body, { status, headers: noCache });
}

function authorized(request) {
  const expected = process.env.AFTERGLOW_ADMIN_KEY_HASH;
  const key = request.headers.get('authorization')?.match(/^Bearer ([A-Za-z0-9_-]{32})$/)?.[1];
  if (!expected || !/^[a-f0-9]{64}$/.test(expected) || !key) return false;
  return timingSafeEqual(createHash('sha256').update(key).digest(), Buffer.from(expected, 'hex'));
}

async function readRecord(pathname) {
  const result = await get(pathname, { access: 'private', useCache: false });
  if (result?.statusCode !== 200) return null;
  return new Response(result.stream).json();
}

async function saveOnce(pathname, data) {
  try {
    await put(pathname, JSON.stringify(data), {
      access: 'private', contentType: 'application/json', addRandomSuffix: false, allowOverwrite: false
    });
    return true;
  } catch (error) {
    if (await readRecord(pathname)) return false;
    throw error;
  }
}

async function pageOf(prefix, cursor) {
  const page = await list({ prefix, limit: 30, ...(cursor ? { cursor } : {}) });
  const records = await Promise.all(page.blobs.map(blob => readRecord(blob.pathname)));
  return { records: records.filter(Boolean), cursor: page.hasMore ? page.cursor : null };
}

function textValue(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function cleanLink(raw) {
  if (!raw) return '';
  if (raw.length > 500) return null;
  try {
    const url = new URL(raw);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

async function apply(data) {
  const { id, role, service } = data;
  const name = textValue(data.name);
  const email = textValue(data.email);
  const details = textValue(data.details);
  const link = cleanLink(textValue(data.url));
  if (data.website) return reply({ error: '신청 내용을 다시 확인해 주세요.' }, 400);
  if (!uuid.test(id) || !validRoles.includes(role) || ![...validServices, 'both'].includes(service) ||
      !name || name.length > 120 || !details || details.length > 3000 || link === null ||
      email.length > 254 || !/^[^\s@<>&?%#]+@[^\s@<>&?%#]+\.[^\s@<>&?%#]+$/.test(email) || data.agreed !== true) {
    return reply({ error: '필수 항목과 이메일 주소를 확인해 주세요.' }, 400);
  }
  const pathname = applicationPrefix + id + '.json';
  const record = { id, role, service, name, email, url: link, details, createdAt: new Date().toISOString() };
  const saved = await saveOnce(pathname, record);
  if (!saved) {
    const previous = await readRecord(pathname);
    if (!previous || ['role', 'service', 'name', 'email', 'url', 'details'].some(key => previous[key] !== record[key])) {
      return reply({ error: '신청 정보가 바뀌었어요. 다시 제출해 주세요.' }, 409);
    }
  }
  return reply({ id }, saved ? 201 : 200);
}

async function pair(data) {
  const { businessId, creatorId, service } = data;
  if (!uuid.test(businessId) || !uuid.test(creatorId) || !validServices.includes(service)) {
    return reply({ error: '업체, 크리에이터, 협업 종류를 선택해 주세요.' }, 400);
  }
  const [business, creator] = await Promise.all([businessId, creatorId].map(id => readRecord(applicationPrefix + id + '.json')));
  if (business?.role !== 'business' || creator?.role !== 'creator') {
    return reply({ error: '업체나 크리에이터 신청을 찾을 수 없어요.' }, 404);
  }
  if ([business, creator].some(record => ![service, 'both'].includes(record.service))) {
    return reply({ error: '두 신청 모두 선택한 협업 종류를 원해야 해요.' }, 400);
  }
  const id = businessId + '_' + creatorId + '_' + service;
  const saved = await saveOnce(matchPrefix + id + '.json', {
    id, businessId, creatorId, service, businessName: business.name, creatorName: creator.name,
    createdAt: new Date().toISOString()
  });
  return reply({ id, duplicate: !saved }, saved ? 201 : 200);
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const action = url.searchParams.get('action');
    if (action !== 'apply' && !authorized(request)) return reply({ error: '운영자 접속 키를 확인해 주세요.' }, 401);
    try {
      if (request.method === 'GET' && ['applications', 'matches'].includes(action)) {
        const cursor = url.searchParams.get('cursor');
        if (cursor && cursor.length > 2048) return reply({ error: '페이지를 다시 불러와 주세요.' }, 400);
        return reply(await pageOf(action === 'applications' ? applicationPrefix : matchPrefix, cursor));
      }
      if (request.method !== 'POST' || !['apply', 'pair'].includes(action)) return reply({ error: '지원하지 않는 요청이에요.' }, 405);
      if (request.headers.get('origin') !== url.origin ||
          request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') {
        return reply({ error: '홈페이지에서 다시 시도해 주세요.' }, 403);
      }
      const raw = await request.text();
      if (Buffer.byteLength(raw) > 16000) return reply({ error: '신청 내용이 너무 길어요.' }, 413);
      let data;
      try { data = JSON.parse(raw); } catch { return reply({ error: '신청 내용을 확인해 주세요.' }, 400); }
      if (!data || typeof data !== 'object' || Array.isArray(data)) return reply({ error: '신청 내용을 확인해 주세요.' }, 400);
      return action === 'apply' ? await apply(data) : await pair(data);
    } catch {
      return reply({ error: '지금은 처리할 수 없어요. 잠시 후 다시 시도해 주세요.' }, 503);
    }
  }
};
