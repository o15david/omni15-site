// omni15 Bland webhook receiver.
// Bland POSTs here the moment something happens on the line:
//   - a call ends (full call record with transcript)
//   - a text arrives (SMS webhook payload)
// This function forwards each event to Fairbanks by email (AgentMail
// API) so it can be acted on: calendar checks, booking follow-ups,
// messages relayed, and texting the person back on the line.
//
// Required Vercel environment variables:
//   AGENTMAIL_API_KEY  AgentMail API key (Bearer token)
// Optional:
//   AGENTMAIL_INBOX    sending inbox, default everest2000@agentmail.to
//   TRANSCRIPT_TO      recipient, default fairbanks@muse.ai
//   BLAND_WEBHOOK_SECRET  if set, X-Webhook-Signature must be the
//                         hex HMAC-SHA256 of the raw body, keyed with it

const crypto = require("crypto");

const OUR_NUMBER = "+18167905484";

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
    }).format(new Date(iso || Date.now()));
  } catch (e) {
    return iso || "unknown time";
  }
}

async function sendEmail(subject, text) {
  const apiKey = process.env.AGENTMAIL_API_KEY;
  if (!apiKey) {
    console.error("bland-webhook: AGENTMAIL_API_KEY is not set");
    return { ok: false, error: "email not configured" };
  }
  const inbox = process.env.AGENTMAIL_INBOX || "everest2000@agentmail.to";
  const to = (process.env.TRANSCRIPT_TO || "fairbanks@muse.ai,david.snodgrass@gmail.com").split(",").map((s) => s.trim()).filter(Boolean);
  const resp = await fetch(
    "https://api.agentmail.to/v0/inboxes/" + encodeURIComponent(inbox) + "/messages/send",
    {
      method: "POST",
      headers: {
        Authorization: "Bearer " + apiKey,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ to, subject, text }),
    }
  );
  if (!resp.ok) {
    const body = await resp.text().catch(() => "");
    console.error("bland-webhook: AgentMail send failed", resp.status, body);
    return { ok: false, error: "email send failed", status: resp.status };
  }
  return { ok: true, emailed_to: to.join(",") };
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
    const ok =
      sig.length === expected.length &&
      crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
    if (!ok) {
      res.status(401).json({ error: "bad signature" });
      return;
    }
  }

  let p;
  try {
    p = JSON.parse(raw.toString("utf8") || "{}");
  } catch (e) {
    res.status(400).json({ error: "invalid json" });
    return;
  }

  const isCall =
    !!p.call_id &&
    (p.concatenated_transcript !== undefined ||
      p.transcripts !== undefined ||
      p.call_length !== undefined);

  if (isCall) {
    const isInbound = p.to === OUR_NUMBER || p.inbound === true;
    if (!isInbound) {
      res.status(200).json({ skipped: "not an inbound call to the omni15 line" });
      return;
    }
    const caller = p.from || "unknown number";
    const when = chicagoTime(p.created_at);
    const transcript =
      p.concatenated_transcript ||
      (Array.isArray(p.transcripts)
        ? p.transcripts.map((t) => t.user + ": " + t.text).join("\n")
        : "") ||
      "(no transcript content)";
    const lines = [
      "New call on the omni15 line, (816) 790-5484.",
      "",
      "Caller: " + caller,
      "Time: " + when,
      "Call ID: " + (p.call_id || "unknown"),
      "Length: " + (p.call_length != null ? p.call_length + " minutes" : "unknown"),
      p.recording_url ? "Recording: " + p.recording_url : null,
      p.error_message ? "Error: " + p.error_message : null,
      "",
      "Summary:",
      p.summary || "(no summary)",
      "",
      "Full transcript:",
      transcript,
    ].filter((x) => x !== null);
    if (p.variables && Object.keys(p.variables).length) {
      lines.push("", "Variables:", JSON.stringify(p.variables, null, 2));
    }
    const r = await sendEmail("Bland call transcript: " + caller + ", " + when, lines.join("\n"));
    res.status(200).json(r.ok ? { ok: true, kind: "call", emailed_to: r.emailed_to } : r);
    return;
  }

  const smsText = p.message || p.text || p.body || p.last_message || p.message_body || "";
  const smsFrom = p.from || p.from_number || p.phone_number || "";
  const smsTo = p.to || p.to_number || "";
  const looksLikeSms = !!smsText && (smsTo === OUR_NUMBER || smsFrom !== OUR_NUMBER);
  if (looksLikeSms) {
    if (smsFrom === OUR_NUMBER) {
      res.status(200).json({ skipped: "our own outbound text" });
      return;
    }
    const when = chicagoTime(p.created_at || p.timestamp);
    const lines = [
      "New text on the omni15 line, (816) 790-5484.",
      "",
      "From: " + (smsFrom || "unknown number"),
      "Time: " + when,
      "",
      "Message:",
      String(smsText),
      "",
      "Fairbanks can reply to this texter on the omni15 line using the Bland SMS send.",
      "",
      "Raw payload:",
      JSON.stringify(p, null, 2),
    ];
    const r = await sendEmail("Bland text from " + (smsFrom || "unknown number") + ", " + when, lines.join("\n"));
    res.status(200).json(r.ok ? { ok: true, kind: "sms", emailed_to: r.emailed_to } : r);
    return;
  }

  const when = chicagoTime(p.created_at || p.timestamp);
  const r = await sendEmail(
    "Bland webhook event on the omni15 line, " + when,
    "Unrecognized Bland webhook payload:\n\n" + JSON.stringify(p, null, 2)
  );
  res.status(200).json(r.ok ? { ok: true, kind: "other", emailed_to: r.emailed_to } : r);
}

module.exports = handler;
module.exports.config = { api: { bodyParser: false } };
