import { salesPattern } from '../channels.js';

const sales = new RegExp(salesPattern, 'iu');
const DAY_MS = 24 * 60 * 60 * 1000;

function textOf(row) {
  return typeof row?.message === 'string' ? row.message : '';
}

function normalize(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\b h(?:xx|tt)ps?\b/gu, 'http')
    .replace(/\s*(?:\[\.\]|\(\.\)|\{\.\})\s*/gu, '.')
    .replace(/\s+(?:dot|\[dot\]|\(dot\))\s+/gu, '.')
    .replace(/\s+(?:at|\[at\]|\(at\))\s+/gu, '@')
    .replace(/[\u200b-\u200f\u2060\ufeff]/gu, '')
    .replace(/https?:\/\//gu, ' ')
    .replace(/www\./gu, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/gu, ' ');
}

function tokens(value) {
  return new Set(normalize(value).split(' ').filter(token => token.length > 1));
}

function similarity(a, b) {
  const left = tokens(a);
  const right = tokens(b);
  if (!left.size || !right.size) return 0;
  let overlap = 0;
  for (const token of left) if (right.has(token)) overlap++;
  return overlap / (left.size + right.size - overlap);
}

function links(value) {
  const input = String(value ?? '').normalize('NFKC').toLowerCase()
    .replace(/hxxps?/gu, 'https').replace(/\[\.\]|\(\.\)|\{\.\}/gu, '.')
    .replace(/\s+dot\s+/gu, '.');
  const found = [];
  const re = /(?:https?:\/\/|www\.)[^\s<>()]+|\b(?:[\p{L}\d-]+\.)+[a-z]{2,}(?:\/[^\s<>()]*)?/giu;
  for (const match of input.matchAll(re)) {
    let url = match[0].replace(/[.,!?;:]+$/u, '');
    try {
      const parsed = new URL(url.startsWith('http') ? url : `https://${url}`);
      const host = parsed.hostname.replace(/^www\./u, '');
      const query = [...parsed.searchParams.entries()]
        .filter(([key]) => /(?:ref|refer|invite|code|aff|utm_campaign|campaign)/iu.test(key))
        .map(([key, val]) => `${key}=${val}`.toLowerCase());
      found.push({ host, campaign: query.length ? host+'?'+query.sort().join('&') : '' });
    } catch { /* malformed URL is ignored */ }
  }
  return found;
}

const PROMO = /초대\s*(?:코드|링크)|추천\s*코드|\b(?:referral|refer(?:ral)?\s+code|invite\s+code|promo\s+code|discount\s+code|affiliate|commission|sign\s*up\s+with|use\s+(?:my|this)\s+code|join\s+my\s+link|limited\s+offer|free\s+trial|bonus\s+for\s+signing)\b|推荐码|邀请码|推广码|紹介コード|招待コード|référ(?:ence|er)|código\s+de\s+referencia|código\s+promocional|empfehlungscode|rabattcode|реферальн|промокод|реферальный|رابط\s+دعوة|رمز\s+إحالة/iu;
const CTA = /\b(?:sign\s*up|register|subscribe|download|join\s+now|click\s+(?:here|my|this)|buy\s+now|claim\s+(?:your|the)|use\s+(?:my|this)\s+code|limited\s+time)\b|inscrivez|regístrate|registr(?:ieren|ieren)|зарегистрируй|注册|立即加入|今すぐ登録/iu;
const MARKET = /\b(?:for\s+sale|selling|available\s+for\s+purchase|looking\s+for\s+buyer|buy\s+my|hire\s+me|commission\s+open|job\s+opening|hiring|freelance\s+services|my\s+shop|my\s+store|my\s+product|our\s+product|we\s+offer|pre.?order|marketplace)\b|à\s+vendre|en\s+venta|zu\s+verkaufen|прода[ею]т|出售|販売中|求人|採用中/iu;
const CONTACT = /\b(?:dm\s+me|message\s+me|contact\s+me|email\s+me|reach\s+out|whatsapp|telegram)\b|напишите\s+мне|私に連絡|联系我/iu;

function result(classification, reason, confidence, evidence) {
  return { classification, reason, confidence, evidence };
}

/** Deterministic spam assessment. History is expected to contain visible participant rows, newest first. */
export function assess(message, history = []) {
  const body = textOf(message).normalize('NFKC').replace(/[\u200b-\u200f\ufeff]/gu,'');
  const currentLinks = links(body);
  const currentHosts = new Set(currentLinks.map(link => link.host));
  const currentCampaigns = new Set(currentLinks.map(link => link.campaign).filter(Boolean));
  const comparable = history.filter(row => row && typeof row.created_at === 'string' || row?.created_at instanceof Date);
  const withinWindow = comparable.filter(row => {
    const age = new Date(message?.created_at).getTime() - new Date(row.created_at).getTime();
    return Number.isFinite(age) && age >= 0 && age <= 7 * DAY_MS;
  }).slice(0, 500);
  const exactDuplicates = withinWindow.filter(row => normalize(textOf(row)) === normalize(body) && normalize(body).length >= 20);
  const nearDuplicates = withinWindow.filter(row => !exactDuplicates.includes(row) && similarity(body, textOf(row)) >= 0.82 && normalize(body).length >= 30);
  const sameHostRows = withinWindow.filter(row => links(textOf(row)).some(link => currentHosts.has(link.host)));
  // Only explicit code tokens qualify. Plain shared hostnames are not campaigns.
  const code = text => text.normalize('NFKC').match(/(?:invite|referral|promo|discount|초대|추천)\s*(?:code|코드)\s*[:=\-]?\s*([a-z0-9_-]{5,32})\b/iu)?.[1]?.toLowerCase();
  const token = code(body);
  const sameCampaignRows = sameHostRows.filter(row => links(textOf(row)).some(link =>
    currentCampaigns.has(link.campaign) && link.campaign) ||
    (token && /\d/.test(token) && token === code(textOf(row))));
  const promo = PROMO.test(body);
  const cta = CTA.test(body);
  const marketplace = MARKET.test(body) || (CONTACT.test(body) && currentHosts.size > 0);
  const sameActor = row => message?.visitor_id && row.visitor_id === message.visitor_id;
  const priorPromoWithLink = withinWindow.filter(row => sameActor(row) && PROMO.test(textOf(row)) && links(textOf(row)).length > 0);
  const burstCount = withinWindow.filter(row => sameActor(row) && (() => {
    const age = new Date(message?.created_at).getTime() - new Date(row.created_at).getTime();
    return Number.isFinite(age) && age >= 0 && age <= 60 * 60 * 1000;
  })()).length;
  const repeated = exactDuplicates.length > 0 || nearDuplicates.length > 0;
  const repeatedCampaign = sameCampaignRows.length > 0;
  const evidence = {
    exact_duplicates: exactDuplicates.length,
    near_duplicates: nearDuplicates.length,
    repeated_hosts: sameHostRows.length,
    repeated_campaigns: sameCampaignRows.length,
    prior_promotional_links: priorPromoWithLink.length,
    burst_messages: burstCount,
    has_link: currentHosts.size > 0,
    has_referral_signal: promo,
    has_call_to_action: cta,
    marketplace_signal: marketplace
  };

  if (repeatedInvite(message, withinWindow)) return result('spam', 'repeated_invite', 0.98, evidence);
  if (promo && currentHosts.size && (repeatedCampaign || (sameHostRows.length > 0 && priorPromoWithLink.length >= 2))) {
    return result('spam', 'repeated_link_campaign', 0.96, evidence);
  }
  if (promo && repeated && (currentHosts.size || cta)) {
    return result('spam', 'repeated_promotional_copy', 0.94, evidence);
  }
  if (promo && cta && currentHosts.size && (sameHostRows.some(sameActor))) {
    return result('spam', 'promotional_burst', 0.91, evidence);
  }
  if (sales.test(body) || (marketplace && !promo && (currentHosts.size || CONTACT.test(body)))) {
    return result('marketplace', 'legitimate_marketplace_offer', 0.87, evidence);
  }
  if (repeated && (promo || currentHosts.size || cta)) {
    return result('review', 'repeated_promotional_pattern', 0.7, evidence);
  }
  if (promo || (currentHosts.size && cta) || burstCount >= 4) {
    return result('review', 'possible_promotion', 0.61, evidence);
  }
  if (currentHosts.size || marketplace) return result('allow', 'ordinary_link_or_offer', 0.78, evidence);
  return result('uncertain', 'insufficient_signal', 0.5, evidence);
}

// Match an advertised invite token, never the whole host or a generic join page.
function advertisedInvites(body) {
  if (!/(?:초대\s*(?:코드|링크)|\binvite(?:\s+(?:link|code))?\s*[:·—-]|\b(?:my|sharing|free|another|more) invite\b)/iu.test(body) ||
      /\b(?:spam|scam|phishing|warning|beware|avoid|reporting)\b|스팸|사기|신고/iu.test(body)) return [];
  return Array.from(body.matchAll(/https?:\/\/([a-z0-9.-]+)\/(invite|i|r|ref|join)\/([a-z0-9_-]{6,64})(?![a-z0-9_/-])/giu))
    .filter(m=>/\d/.test(m[3])).map(m=>m[1].toLowerCase()+'/'+m[2]+'/'+m[3]);
}

export function repeatedInvite(message, history) {
  if (message.reply_to) return false;
  const keys = advertisedInvites(textOf(message));
  return keys.length > 0 && history.some(row => !row.reply_to &&
    advertisedInvites(textOf(row)).some(key=>keys.includes(key)));
}

// Only clear repeat ads bypass contextual assessment.
export function repeatAd(rules) {
  const e = rules.evidence;
  return rules.classification==='spam' && (rules.reason==='repeated_invite' ||
    (!!(e.repeated_campaigns || e.near_duplicates || e.exact_duplicates) &&
      e.has_referral_signal && e.has_call_to_action));
}
