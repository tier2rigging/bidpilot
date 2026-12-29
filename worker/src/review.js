// "Ask Claude" on an RFQ: starts a review thread in the administrator's Claude project.
// Claude's address and task ID are in wrangler.toml. The task's token (CLAUDE_REVIEW_TOKEN) is a Secret on this
// Worker, never in this repo. The token can only start that one task. Without it, the page offers copy and paste.
const MAX_TEXT = 60000; // Claude's own limit is 65,536 characters
const ERRORS = {
  400: 'Claude refused the RFQ. The review task may be paused in Claude.',
  401: 'Claude did not accept the token. Make a new one on the review task and save it in Cloudflare.',
  403: 'Your Claude account can’t start the review task right now.',
  404: 'Claude can’t find the review task. It may have been deleted.',
  429: 'Claude’s hourly limit for new reviews was reached. Try again later.',
};

export async function reviewApi(request, env, me, { json, err, audit }) {
  if (!me.isAdmin) return err(403, 'admin_only', 'Only the administrator can send RFQs to Claude.');
  const ready = !!(env.CLAUDE_REVIEW_TASK && env.CLAUDE_REVIEW_TOKEN);
  if (request.method === 'GET') return json({ ready, project: env.CLAUDE_PROJECT_URL || '' });
  if (request.method !== 'POST') return err(405, 'method', 'Use GET or POST.');
  if (!ready) return err(409, 'not_connected', 'One-click sending is not set up yet.');
  const body = await request.json().catch(() => null);
  const text = body && typeof body.text === 'string' ? body.text.trim() : '', sol = String((body && body.sol) || '');
  if (!text || !/^[A-Z0-9-]{6,20}$/i.test(sol)) return err(400, 'bad_request', 'Expected {sol, text}.');
  if (text.length > MAX_TEXT) return err(413, 'too_large', 'This RFQ has too much text to send.');
  // One try only: every accepted call starts another review.
  let r;
  try {
    r = await fetch(`https://api.anthropic.com/v1/claude_code/routines/${encodeURIComponent(env.CLAUDE_REVIEW_TASK)}/fire`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.CLAUDE_REVIEW_TOKEN.trim()}`, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(25000),
    });
  } catch { return err(502, 'no_answer', 'Claude didn’t answer. Check the project for a new thread before you send it again.'); }
  if (!r.ok) return err(502, 'claude_' + r.status, ERRORS[r.status] || `Claude had a problem (${r.status}). Check the project for a new thread before you send it again.`);
  const j = await r.json().catch(() => ({}));
  const url = /^https:\/\/claude\.ai\//.test(j.claude_code_session_url || '') ? j.claude_code_session_url : '';
  await audit('claude_review', { sol });
  return json({ ok: true, url });
}
