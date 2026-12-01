export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }

  const token = process.env.TELEGRAM_BOT_TOKEN;
  const redisUrl = process.env.KV_REST_API_URL;
  const redisToken = process.env.KV_REST_API_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID || "-1002171303242";

  if (!token || !chatId) {
    return res.status(500).json({ ok: false, error: "TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID is not configured" });
  }
  if (!redisUrl || !redisToken) {
    return res.status(500).json({ ok: false, error: "Redis environment variables are not configured" });
  }

  try {
    const body = req.body || {};
    console.log("B2 Express create-invite request received", {
      method: req.method,
      source: typeof body.source === "string" ? body.source : null,
      campaign: typeof body.campaign === "string" ? body.campaign : null,
      has_fbclid: Boolean(body.fbclid),
      pixel_id: typeof body.pixel_id === "string" ? body.pixel_id : null
    });
    const clean = (value, max = 200) => {
      if (typeof value !== "string") return null;
      const trimmed = value.trim();
      return trimmed ? trimmed.slice(0, max) : null;
    };

    const clickId = crypto.randomUUID().replaceAll("-", "");
    const linkName = `b2express_${clickId.slice(0, 24)}`;
    const allowedPixels = ["2513832369109529", "2219166002334917"];
    const requestedPixel = clean(body.pixel_id, 30);
    const selectedPixel = allowedPixels.includes(requestedPixel) ? requestedPixel : "2219166002334917";
    const attribution = {
      click_id: clickId,
      pixel_id: selectedPixel,
      fbclid: clean(body.fbclid, 500),
      source: clean(body.source),
      campaign: clean(body.campaign),
      medium: clean(body.medium),
      content: clean(body.content),
      term: clean(body.term),
      landing_referrer: clean(body.landing_referrer, 120),
      landing_url: clean(body.landing_url, 1000),
      fbp: clean(body.fbp, 200),
      fbc: clean(body.fbc, 200),
      user_agent: clean(body.user_agent, 500),
      created_at: new Date().toISOString()
    };

    const telegramResponse = await fetch(`https://api.telegram.org/bot${token}/createChatInviteLink`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        name: linkName,
        expire_date: Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 7,
        creates_join_request: true
      })
    });
    const telegramData = await telegramResponse.json();
    if (!telegramResponse.ok || !telegramData.ok || !telegramData.result?.invite_link) {
      console.error("Telegram invite creation failed", telegramData);
      return res.status(502).json({ ok: false, error: telegramData.description || "Could not create Telegram invite link" });
    }

    const inviteLink = telegramData.result.invite_link;
    const redisResponse = await fetch(redisUrl, {
      method: "POST",
      headers: { Authorization: `Bearer ${redisToken}`, "content-type": "application/json" },
      body: JSON.stringify([
        "SET",
        `invite:${inviteLink}`,
        JSON.stringify({ ...attribution, invite_link: inviteLink, telegram_link_name: linkName }),
        "EX",
        60 * 60 * 24 * 8
      ])
    });
    const redisData = await redisResponse.json();
    if (!redisResponse.ok || redisData.error) {
      console.error("Redis mapping save failed", redisData);
      return res.status(502).json({ ok: false, error: "Could not save attribution mapping" });
    }

    console.log("B2 Express invite created and attribution saved", {
      click_id: clickId,
      source: attribution.source,
      campaign: attribution.campaign,
      pixel_id: selectedPixel
    });

    return res.status(200).json({ ok: true, invite_link: inviteLink, click_id: clickId });
  } catch (error) {
    console.error("Create invite error:", error);
    return res.status(500).json({ ok: false, error: "Server error" });
  }
}