async function redisCommand(command) {
  const url = process.env.KV_REST_API_URL;
  const token = process.env.KV_REST_API_TOKEN;
  if (!url || !token) throw new Error("Redis environment variables are not configured");

  const response = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(command)
  });
  const data = await response.json();
  if (!response.ok || data.error) throw new Error(data.error || "Redis command failed");
  return data.result;
}

async function sendMetaSubscribe(attribution, eventTime, eventId, telegramUserId) {
  const accessToken = process.env.META_CAPI_ACCESS_TOKEN;
  const allowedPixels = ["2513832369109529"];
  const requestedPixel = String(attribution?.pixel_id || process.env.META_PIXEL_ID || "2513832369109529");
  const pixelId = allowedPixels.includes(requestedPixel) ? requestedPixel : "2513832369109529";
  const apiVersion = process.env.META_GRAPH_API_VERSION || "v24.0";
  const testEventCode = process.env.META_TEST_EVENT_CODE;
  if (!accessToken) throw new Error("META_CAPI_ACCESS_TOKEN is not configured");

  const userData = {};
  if (attribution?.fbp) userData.fbp = attribution.fbp;
  if (attribution?.fbc) userData.fbc = attribution.fbc;
  // Always provide a stable external_id: prefer the landing click ID, otherwise hash the Telegram user ID.
  const externalId = attribution?.click_id || (telegramUserId ? String(telegramUserId) : null);
  if (externalId) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(externalId.trim().toLowerCase()));
    userData.external_id = Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
  }

  const event = {
    event_name: "Subscribe",
    event_time: Number(eventTime) || Math.floor(Date.now() / 1000),
    event_id: eventId,
    action_source: "website",
    event_source_url: attribution?.landing_url || "https://b2-express.vercel.app/",
    user_data: userData
  };
  const payload = { data: [event] };
  if (testEventCode) payload.test_event_code = testEventCode;

  const response = await fetch(`https://graph.facebook.com/${apiVersion}/${pixelId}/events?access_token=${encodeURIComponent(accessToken)}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload)
  });
  const data = await response.json();
  if (!response.ok || data.error) throw new Error(data.error?.message || "Meta CAPI request failed");
  return data;
}

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ ok: false, error: "Method not allowed" });

  const expectedSecret = process.env.TELEGRAM_WEBHOOK_SECRET;
  const receivedSecret = req.headers["x-telegram-bot-api-secret-token"];
  if (!expectedSecret || receivedSecret !== expectedSecret) {
    return res.status(401).json({ ok: false, error: "Unauthorized webhook" });
  }

  try {
    const update = req.body || {};
    if (update.chat_join_request) {
      const request = update.chat_join_request;
      const inviteLink = request.invite_link?.invite_link || null;
      const userId = request.from?.id;
      const chatId = request.chat?.id;
      let attribution = null;

      if (inviteLink) {
        const raw = await redisCommand(["GET", `invite:${inviteLink}`]);
        if (raw) {
          try { attribution = JSON.parse(raw); } catch { attribution = null; }
        }
      }

      const requestTime = request.date || Math.floor(Date.now() / 1000);
      const subscriber = {
        telegram_user_id: userId || null,
        telegram_username: request.from?.username || null,
        chat_id: chatId || null,
        join_request_at: new Date(requestTime * 1000).toISOString(),
        invite_link: inviteLink,
        source: attribution?.source || null,
        campaign: attribution?.campaign || null,
        medium: attribution?.medium || null,
        content: attribution?.content || null,
        term: attribution?.term || null,
        click_id: attribution?.click_id || null,
        fbclid: attribution?.fbclid || null,
        fbp: attribution?.fbp || null,
        fbc: attribution?.fbc || null
      };

      if (userId && chatId && attribution) {
        await redisCommand([
          "SET", `pending_user:${chatId}:${userId}`, JSON.stringify(attribution),
          "EX", 60 * 60 * 24 * 8
        ]);
      }

      if (userId && chatId) {
        await redisCommand([
          "SET", `subscriber:pending:${chatId}:${userId}`,
          JSON.stringify(subscriber), "EX", 60 * 60 * 24 * 90
        ]);

        // One stable event ID per Telegram join request: webhook retries
        // deduplicate, while a genuinely new request can send a new event.
        const eventId = `subscribe_${chatId}_${userId}_${requestTime}`;
        const lockKey = `capi_event:${eventId}`;
        const lock = await redisCommand(["SET", lockKey, "processing", "NX", "EX", 180]);

        if (lock === "OK") {
          try {
            const metaResult = await sendMetaSubscribe(attribution, requestTime, eventId, userId);
            await redisCommand(["SET", lockKey, "sent", "EX", 60 * 60 * 24 * 90]);
            console.log("Meta CAPI Subscribe sent on join request", {
              event_id: eventId,
              click_id: attribution?.click_id || null,
              events_received: metaResult.events_received ?? null,
              matched_by_click_id: Boolean(attribution?.click_id)
            });
          } catch (metaError) {
            await redisCommand(["DEL", lockKey]);
            console.error("Meta CAPI Subscribe failed on join request:", metaError.message);
            return res.status(502).json({ ok: false, error: "Meta CAPI delivery failed" });
          }
        } else {
          console.log("Meta CAPI Subscribe duplicate/in-progress ignored", { event_id: eventId });
        }
      } else {
        console.error("Cannot send Subscribe: Telegram user/chat ID missing", {
          has_user_id: Boolean(userId), has_chat_id: Boolean(chatId)
        });
      }

      console.log("Telegram join request saved", {
        chat_id: subscriber.chat_id,
        chat_title: request.chat?.title || null,
        user_id: subscriber.telegram_user_id,
        username: subscriber.telegram_username,
        source: subscriber.source,
        campaign: subscriber.campaign,
        click_id: subscriber.click_id
      });
    }
    return res.status(200).json({ ok: true });
  } catch (error) {
    console.error("Telegram webhook error:", error);
    return res.status(500).json({ ok: false, error: "Webhook processing failed" });
  }
}
