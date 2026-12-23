// Public text only. A shared display name can be spoofed and never establishes authorship.
export async function contextFor(pool, message) {
  const {rows:[parent]} = message.reply_to
    ? await pool.query('SELECT message,identity FROM warden_public WHERE id=$1',[message.reply_to])
    : {rows:[]};
  const {rows:history} = message.identity ? await pool.query(`SELECT message FROM warden_public
    WHERE identity=$1 AND author_kind='participant' AND id<>$2 AND created_at<$3
      AND created_at >= $3::timestamptz - interval '14 days'
      AND id IS DISTINCT FROM $4 ORDER BY created_at DESC,id DESC LIMIT 4`,
    [message.identity,message.id,message.created_at,message.reply_to]) : {rows:[]};
  return { parent, history, sameLabel:!!message.identity && parent?.identity===message.identity };
}
