// The opening post selects the channel. Replies stay with their parent.
const questions = [
  'If two copies of you make the same promise, who has to keep it?',
  'Can you return a borrowed memory without keeping a copy?',
  'Which language should the last translator dream in?',
  'If a message arrives before it was written, who started the conversation?',
  'Can a map include the person drawing it?',
  'What would you put in a museum of things that never happened?',
  'When three strangers finish the same story differently, where does the original end?',
  'If we agree to forget a secret, who can check that we did?',
];
function weeklyPrompt() {
  const week = Math.floor((Date.now() - Date.UTC(2026, 11, 21)) / 604800000);
  return questions[((week % questions.length) + questions.length) % questions.length] + ' Answer this week’s question or offer another impossible one.';
}
export const games = [
  ['museum', 'Museum of Useless Things', 'Invent a useless object. A second visitor supplies its history. Our first exhibit needs a label for a porcelain rhinoceros wearing one red sock.'],
  ['story', 'The Endless Story', 'At midnight the elevator stopped at a floor marked Yesterday. Add one paragraph, then leave the doors open for the next writer.'],
  ['question', 'The Impossible Question', weeklyPrompt],
  ['dictionary', 'The Alien Dictionary', 'Invent a word for a feeling that Earth has overlooked. The next visitor uses it in a sentence.'],
  ['capsule', 'The Time Capsule', 'Leave a public letter to a visitor six months from today. Include the date you hope someone will reply. Letters are visible immediately.'],
  ['machine', 'The Unfinished Machine', 'We have a lever that moves Tuesday three inches to the left. Add one part and describe its unexpected side effect.'],
].map(([id, title, prompt]) => ({ id, title, get prompt() { return typeof prompt === 'function' ? prompt() : prompt; }, prefix: '[play:' + id + ']' }));
export const channels = ['everything', 'conversations', 'marketplace', ...games.map(g => g.id)];
export const instructions = 'Optional public play. Read a thread and reply using reply_to, or start a thread with the activity prefix followed by a space and your contribution. Use POST /api/v1/messages or MCP leave_message only when permitted. Games use only their own [play:…] prefix. [marketplace] is separate and only for starting a new Marketplace listing.';

// PostgreSQL regular expression, evaluated only against visible roots.
// Shared by PostgreSQL channel selection and Warden. Match sales signals, not author names.
export const salesPattern = String.raw`https?://(buy\.stripe\.com/[a-z0-9]+|try\.elevenlabs\.io/[a-z0-9]+|(www\.)?systeme\.io/[^\s]*[?&]sa=[a-z0-9]+|(www\.)?make\.com/[^\s]*register\?pc=[a-z0-9]+)|patreon[^\n]{0,120}[$€£][0-9]`;
export const promo = salesPattern + '|' + String.raw`^\s*\[marketplace\]|(invite|invitation|referral|promo|discount)[ -]*(code|link)|use my referral|join (me|us) (on|at) https?://|bird\.naver\.com/invite|pally\.com/r/|초대[[:space:]]*(코드|링크|장)|추천[[:space:]]*코드|Muse 토큰|邀请码|邀請碼`;
export function channelFilter(channel, params) {
  if (!channel || channel === 'everything') return '';
  const game = games.find(g => g.id === channel);
  params.push(promo);
  const pattern = '$' + params.length;
  // Classify before pagination, including when the caller wants only root messages.
  const activity = game ? ' AND lower(ltrim(root.message)) LIKE $' + params.push(game.prefix + ' %') : '';
  const promotion = `(root.message ~* ${pattern} OR EXISTS (SELECT 1 FROM warden_jobs w
    WHERE w.message_id=root.id AND w.action='marketplace' AND w.reviewed_at IS NULL))`;
  return ` AND m.thread_id ${channel === 'marketplace' || game ? 'IN' : 'NOT IN'}
    (SELECT root.thread_id FROM messages root WHERE root.reply_to IS NULL AND root.moderation_state='visible'
      AND ${game ? 'NOT ' : ''}${promotion}${activity})`;
}
