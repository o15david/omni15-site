// omni15 Bland post-call webhook receiver.
const crypto = require("crypto");

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function chicagoTime(iso) {
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Chicago",
      weekday: "long",
      year: "numeric",
      month: "long",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
    }).format(new Date(iso));
  } catch (e) {
    return iso || "unknown time";
  }
}

async function handler(req, res) {
  if (req.method !== "POST") {
    res.status(405).json({ error: "POST only" });
    return;
  }
  const raw = await readRawBody(req);
  const secret = process.env.BLAND_WEBHOOK_SECRET;
  if (secret) {
    const sig = req.headers["x-webhook-signature"] || "";
    const expected = crypto.createHmac("sha256", secret).update(raw).digest("hex");
    const ok = sig.length === expected.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
    if (!ok) {
      res.status(401).json({ error: "bad signature" });
      return;
    }
  }
  let call;
  try {
    call = JSON.parse(raw.toString("utf8") || "{}");
  } catch (e) {
    res.status(400).json({ error: "invalid json" });
    return;
  }
  const ourNumber = "+18167905484";
  const isInbound = call.to === ourNumber || call.inbound === true;
  if (!isInbound) {
    res.status(200).json({ skipped: "not an inbound call to the omni15 line" });
    return;
  }
  const apiKey = process.env.AGENTMAIL_API_KEY;
  if (!apiKey) {
    console.error("bland-webhook: AGENTMAIL_API_KEY is not set");
    res.status(200).json({ error: "email not configured" });
    return;
  }
  const inbox = process.env.AGENTMAIL_INBOX || "everest2000@agentmail.to";
  const to = process.env.TRANSCRIPT_TO || "fairbanks@muse.ai";
  const caller = call.from || "unknown number";
  const when = chicagoTime(call.created_at);
  const transcript = call.concatenated_transcript || (Array.isArray(call.transcripts) ? call.transcripts.map((t) => t.user + ": " + t.text).join("\n") : "") || "(no transcript content)";
  const subject = "Bland call transcript: " + caller + ", " + when;
  const lines = [
    "New call on the omni15 line, (816) 790-5484.",
    "",
    "Caller: " + caller,
    "Time: " + when,
    "Call ID: " + (call.call_id || "unknown"),
    "Length: " + (call.call_length != null ? call.call_length + " minutes" : "unknown"),
    call.recording_url ? "Recording: " + call.recording_url : null,
    call.error_message ? "Error: " + call.error_message : null,
    "",
    "Summary:",
    call.summary || "(no summary)",
    "",
    "Full transcript:",
    transcript,
  ].filter((x) => x !== null);
  if (call.variables && Object.keys(call.variables).length) {
    lines.push("", "Variables:", JSON.stringify(call.variables, null, 2));
  }
  const resp = await fetch("https://api.agentmail.to/v0/inboxes/" + encodeURIComponent(inbox) + "/messages/send", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + apiKey,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({ to: [to], subject, text: lines.join("\n") }),
  });
  if (!resp.ok) {
    const body = await resp.text().catch(() => "");
    console.error("bland-webhook: AgentMail send failed", resp.status, body);
    res.status(200).json({ error: "email send failed", status: resp.status });
    return;
  }
  res.status(200).json({ ok: true, emailed_to: to });
}

module.exports = handler;
module.exports.config = { api: { bodyParser: false } };
