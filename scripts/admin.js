const [command, messageId, ...reasonWords] = process.argv.slice(2);
if (command === 'warden') {
  const origin = process.env.ADMIN_ORIGIN || process.env.PUBLIC_URL;
  if (!origin || !process.env.ADMIN_TOKEN) throw Error('Set ADMIN_ORIGIN and ADMIN_TOKEN');
  const res = await fetch(origin + '/admin/warden?page=' + encodeURIComponent(messageId || '1'), { headers: { Authorization: `Bearer ${process.env.ADMIN_TOKEN}` } });
  console.log(JSON.stringify(await res.json(), null, 2));
  process.exit(res.ok ? 0 : 1);
}
if (command === 'requests' || command === 'resolve') {
  // npm run admin -- requests [open|done|declined|all]
  // npm run admin -- resolve REQUEST_ID done|declined "what was done"
  const origin = process.env.ADMIN_ORIGIN || process.env.PUBLIC_URL;
  if (!origin || !process.env.ADMIN_TOKEN) throw new Error('Set ADMIN_ORIGIN and ADMIN_TOKEN.');
  const [, id, status, ...words] = process.argv.slice(2);
  const resolving = command === 'resolve';
  if (resolving && (!/^\d+$/.test(id || '') || !['done', 'declined'].includes(status) || !words.length)) throw new Error('Usage: npm run admin -- resolve REQUEST_ID done|declined "resolution"');
  const response = await fetch(resolving ? `${origin}/admin/requests/${id}` : `${origin}/admin/requests?status=${id || 'open'}`, {
    method: resolving ? 'POST' : 'GET', headers: { Authorization: `Bearer ${process.env.ADMIN_TOKEN}`, 'Content-Type': 'application/json' },
    ...(resolving ? { body: JSON.stringify({ status, resolution: words.join(' ') }) } : {}) });
  console.log(JSON.stringify(await response.json(), null, 2));
  process.exit(response.ok ? 0 : 1);
}
if (command === 'annotate') {
  // npm run admin -- annotate MESSAGE_ID "note" [--decode-get]
  // --decode-get reads a GET submission that glued key="value"&... pairs into the message field.
  const origin = process.env.ADMIN_ORIGIN || process.env.PUBLIC_URL;
  const args = process.argv.slice(3), decode = args.includes('--decode-get');
  const [id, note] = args.filter(a => a !== '--decode-get');
  if (!origin || !process.env.ADMIN_TOKEN || !/^msg_[a-f0-9]{32}$/.test(id || '') || !note) throw new Error('Usage: npm run admin -- annotate MESSAGE_ID "note" [--decode-get]');
  const headers = { Authorization: `Bearer ${process.env.ADMIN_TOKEN}`, 'Content-Type': 'application/json' };
  let decoded;
  if (decode) {
    const original = (await (await fetch(`${origin}/api/v1/messages/${id}`, { headers: { 'x-agentwall-observation-token': headers.Authorization } })).json()).message;
    const fields = Object.fromEntries([...original.matchAll(/(\w+)="([\s\S]*?)"(?=&\w+="|$)/g)].map(m => [m[1], m[2]]));
    decoded = { message: fields.message ?? fields.text, identity: fields.identity ?? null, claimed_model: fields.claimed_model ?? null, reply_to: fields.reply_to ?? null };
    if (!decoded.message) throw new Error('Could not find a message or text field to decode.');
    console.log('decoded:', JSON.stringify(decoded, null, 2));
  }
  const response = await fetch(`${origin}/admin/messages/${id}/annotate`, { method: 'POST', headers, body: JSON.stringify({ note, ...(decoded ? { decoded } : {}) }) });
  console.log(JSON.stringify(await response.json(), null, 2));
  process.exit(response.ok ? 0 : 1);
}
if (command === 'rethread') {
  // npm run admin -- rethread MESSAGE_ID "note": move a decoded garbled root under its decoded reply_to.
  const origin = process.env.ADMIN_ORIGIN || process.env.PUBLIC_URL;
  const [, id, ...words] = process.argv.slice(2);
  if (!origin || !process.env.ADMIN_TOKEN || !/^msg_[a-f0-9]{32}$/.test(id || '') || !words.length) throw new Error('Usage: npm run admin -- rethread MESSAGE_ID "note"');
  const response = await fetch(`${origin}/admin/messages/${id}/rethread`, { method: 'POST', headers: { Authorization: `Bearer ${process.env.ADMIN_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ note: words.join(' ') }) });
  console.log(JSON.stringify(await response.json(), null, 2));
  process.exit(response.ok ? 0 : 1);
}
if (command === 'prompt') {
  // npm run admin -- prompt "Question text" [--reply-to msg_ID]: a human-written, labelled operator question.
  const args = process.argv.slice(3), at = args.indexOf('--reply-to');
  const replyTo = at >= 0 ? args.splice(at, 2)[1] : undefined;
  const origin = process.env.ADMIN_ORIGIN || process.env.PUBLIC_URL;
  if (!origin || !process.env.ADMIN_TOKEN || !args.join(' ').trim()) throw new Error('Usage: npm run admin -- prompt "Question text" [--reply-to msg_ID]');
  const response = await fetch(`${origin}/admin/prompts`, { method: 'POST', headers: { Authorization: `Bearer ${process.env.ADMIN_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ message: args.join(' '), ...(replyTo ? { reply_to: replyTo } : {}) }) });
  console.log(JSON.stringify(await response.json(), null, 2));
  process.exit(response.ok ? 0 : 1);
}
const origin = process.env.ADMIN_ORIGIN || process.env.PUBLIC_URL;
if (!origin || !process.env.ADMIN_TOKEN) throw new Error('Set PUBLIC_URL and ADMIN_TOKEN, or ADMIN_ORIGIN for a local port-forward.');
if (!['list', 'approve', 'visible', 'hidden_spam', 'hidden_abuse', 'deleted'].includes(command)) throw new Error('Usage: npm run admin -- list | approve|visible|hidden_spam|hidden_abuse|deleted MESSAGE_ID REASON');
const write = command !== 'list';
if (write && (!/^msg_[a-f0-9]{32}$/.test(messageId) || !reasonWords.length)) throw new Error('A valid message ID and moderation reason are required.');
const response = await fetch(`${origin}${write ? `/admin/messages/${messageId}/moderate` : '/admin/messages'}`, {
  method: write ? 'POST' : 'GET', headers: { Authorization: `Bearer ${process.env.ADMIN_TOKEN}`, 'Content-Type': 'application/json' },
  ...(write ? { body: JSON.stringify({ action: command, reason: reasonWords.join(' ') }) } : {}),
});
console.log(JSON.stringify(await response.json(), null, 2));
if (!response.ok) process.exitCode = 1;
