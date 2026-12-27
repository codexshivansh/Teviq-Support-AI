const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { parseInboundWebhook, parseInstagramSeenWebhook, sendInstagramMessage, verifyWebhookSignature } = require("../services/instagram.service");

const events = parseInboundWebhook({
  object: "instagram",
  entry: [{
    id: "business-account-1",
    messaging: [
      {
        sender: { id: "customer-1" },
        recipient: { id: "business-account-1" },
        timestamp: 1792160000000,
        message: { mid: "message-1", text: "  Is this available?  " }
      },
      {
        sender: { id: "business-account-1" },
        recipient: { id: "customer-1" },
        message: { is_echo: true, text: "Echo" }
      },
      {
        sender: { id: "customer-2" },
        recipient: { id: "business-account-1" },
        message: { attachments: [{ type: "image" }] }
      }
    ]
  }]
});

assert.deepEqual(events, [{
  instagramAccountId: "business-account-1",
  from: "customer-1",
  text: "Is this available?",
  messageId: "message-1",
  timestamp: new Date(1792160000000).toISOString()
}]);
assert.deepEqual(parseInboundWebhook({ object: "page", entry: [] }), []);
const seenFixture = { object: 'instagram', entry: [{ id: 'ig-business', messaging: [
  { sender: { id: 'ig-business' }, recipient: { id: 'customer' }, timestamp: 1792160000000, read: { mid: 'outbound' } },
  { sender: { id: 'customer' }, recipient: { id: 'ig-business' }, timestamp: 1792160000000, read: { mid: 'inbound' } }
]}] };
assert.deepEqual(parseInstagramSeenWebhook(seenFixture), [], 'seen parsing stays disabled before the callback format is verified');
assert.deepEqual(parseInstagramSeenWebhook(seenFixture, { format: 'read_mid_v1' }).map(event => event.messageId), ['outbound']);
assert.deepEqual(parseInstagramSeenWebhook({ object: 'page', entry: [] }), []);

const rawBody = Buffer.from(JSON.stringify({ object: "instagram" }));
const appSecret = "test-app-secret";
const signature = `sha256=${crypto.createHmac("sha256", appSecret).update(rawBody).digest("hex")}`;
assert.equal(verifyWebhookSignature(rawBody, signature, appSecret), true);
assert.equal(verifyWebhookSignature(rawBody, signature, "wrong-secret"), false);
assert.equal(verifyWebhookSignature(null, signature, appSecret), false);

async function verifySendPrivacy() {
  const originalFetch = global.fetch;
  const privateDetail = "synthetic private provider details";
  const send = () => sendInstagramMessage({ instagramAccountId: "business-account-1",
    to: "customer-1", text: "Example reply", accessToken: "synthetic-token" });
  try {
    global.fetch = async () => new Response(JSON.stringify({ error: { message: privateDetail, code: 10 } }), { status: 400 });
    await assert.rejects(send, { message: "Instagram rejected the reply.", statusCode: 400, providerCode: 10 });
    global.fetch = async () => new Response(JSON.stringify({ error: { message: privateDetail, code: privateDetail } }), { status: 502 });
    await assert.rejects(send, { message: "Instagram rejected the reply.", statusCode: 502, providerCode: null });
    global.fetch = async () => { throw new Error(privateDetail); };
    await assert.rejects(send, { message: "Could not contact Instagram to send the reply." });
    global.fetch = async () => Response.json({ message_id: "provider-receipt" });
    assert.deepEqual(await send(), { message_id: "provider-receipt" });
  } finally {
    global.fetch = originalFetch;
  }
}

verifySendPrivacy().then(() => {
  console.log("Instagram service parser, signature and send privacy tests passed.");
}).catch((error) => { console.error(error); process.exitCode = 1; });
