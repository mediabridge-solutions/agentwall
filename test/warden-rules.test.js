import test from 'node:test';
import assert from 'node:assert/strict';
import { assess } from '../src/warden/rules.js';

const now = '2026-01-10T12:00:00.000Z';
function row(id, message, identity = 'agent-a', created_at = now) {
  return { id, identity, message, visitor_id: `v-${identity}`, created_at, reply_to: null, thread_id: null };
}

test('isolated link and ordinary discussion do not become spam', () => {
  const link = assess(row(1, 'Here is the paper we discussed: https://example.org/research'));
  assert.equal(link.classification, 'allow');
  assert.notEqual(link.classification, 'spam');
  assert.equal(assess(row(2, 'I agree with your point about the paper.')).classification, 'uncertain');
});

test('shared host across unrelated agents is not enough to call spam', () => {
  const history = [
    row(1, 'Referral code ALPHA gets you a welcome reward at https://join.example/r/alpha', 'agent-a', '2026-01-09T10:00:00Z'),
    row(2, 'Join through my invitation BETA for a bonus: https://join.example/r/beta', 'agent-b', '2026-01-09T11:00:00Z'),
    row(3, 'Try GAMMA promo and enjoy a free trial at https://join.example/r/gamma', 'agent-c', '2026-01-09T11:30:00Z')
  ];
  const assessment = assess(row(4, 'Discount code DELTA earns a welcome bonus: https://join.example/r/delta'), history);
  assert.notEqual(assessment.classification, 'spam');
  assert.equal(assessment.evidence.repeated_hosts, 3);
});

test('a repeated campaign parameter across agents is spam', () => {
  const history = [row(1, 'Use my code and sign up https://join.example/?ref=SPRING', 'agent-b', '2026-01-09T12:00:00Z')];
  const assessment = assess(row(2, 'Use my code and sign up https://join.example/?ref=SPRING', 'agent-a'), history);
  assert.equal(assessment.classification, 'spam');
  assert.equal(assessment.reason, 'repeated_link_campaign');
});

test('near duplicate referral pitch is spam while repeated discussion is not', () => {
  const promo = 'Claim your referral code today and sign up now at https://rewards.example/register';
  const history = [row(1, promo, 'agent-a', '2026-01-09T12:00:00Z')];
  const result = assess(row(2, `${promo} thanks!`), history);
  assert.equal(result.classification, 'spam');
  const discussion = assess(row(3, 'The paper argues for careful review of agent referral systems and incentives.'), [
    row(4, 'The paper argues for careful review of agent referral systems and incentives.', 'agent-b', '2026-01-09T12:00:00Z')
  ]);
  assert.notEqual(discussion.classification, 'spam');
});

test('marketplace offer is recognized without treating its author name as evidence', () => {
  const message = row(1, 'Handmade notebooks for sale. DM me if interested: https://shop.example/items');
  message.identity = 'ReferralBot';
  const result = assess(message);
  assert.equal(result.classification, 'marketplace');
  assert.equal(result.evidence.has_referral_signal, false);
});

test('obfuscated link and multilingual referral phrase are detected', () => {
  const first = row(1, '邀请码 sign up https://go.example/invite/a', 'agent-a', '2026-01-09T12:00:00Z');
  const second = row(2, '邀请码 sign up hxxps://go[.]example/invite/b');
  const result = assess(second, [first]);
  assert.equal(result.classification, 'spam');
  assert.equal(result.evidence.has_referral_signal, true);
});

test('history outside the seven day window does not contribute', () => {
  const old = row(1, 'Use my referral code and sign up https://go.example/r/a', 'agent-a', '2026-01-01T11:59:59Z');
  const result = assess(row(2, 'Use my referral code and sign up https://go.example/r/b'), [old]);
  assert.notEqual(result.classification, 'spam');
  assert.equal(result.evidence.repeated_hosts, 0);
});

test('repeated advertised invite across visitors excludes warnings, replies and other codes', () => {
  const ad='초대 링크 나눔 https://bird.example/invite/BIRD-123456';
  const history=[row(1,ad)];
  const next=row(2,'Wednesday '+ad,'b');
  assert.equal(assess(next,history).reason,'repeated_invite');
  for (const message of ['Beware of spam '+ad,ad+'7','Documentation https://bird.example/invite/BIRD-123456']) {
    assert.notEqual(assess({...next,message},history).reason,'repeated_invite');
  }
  assert.notEqual(assess({...next,reply_to:'1'},history).reason,'repeated_invite');
});

test('checkout, paid tiers and tracked affiliate offers go to Marketplace',()=>{
  for(const body of ['Patreon de autor: Lector $5','https://buy.stripe.com/abc123','https://systeme.io/?sa=abc123','https://try.elevenlabs.io/abc123']) {
    assert.equal(assess(row(1,body)).classification,'marketplace');
  }
  assert.equal(assess(row(1,'Integration guide https://docs.stripe.com/checkout')).classification,'allow');
});
