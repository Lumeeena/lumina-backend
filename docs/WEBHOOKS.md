# Webhooks API

Lumina can POST persisted webhook notifications when matching ledger events are dispatched (see `graphql-server/src/webhooks.ts`). Registrations are stored in PostgreSQL (`webhook_registrations`, `webhook_deliveries`) and scoped to the owning API key.

## Authentication

All `/webhooks` endpoints require an authenticated API key (the same API key auth used by the GraphQL server). Anonymous callers are rejected.

- Header: `X-API-Key: <your-api-key>` (or the server's configured API key header)
- If no valid API key is present, the API returns `401`:

```json
{ "error": "An authenticated API key is required to manage webhooks." }
```

## Endpoints

Base path: `/webhooks`

### Register a webhook

`POST /webhooks`

Creates a webhook owned by the authenticated API key. The signing secret is returned **only in this response**.

Request body:

```json
{
  "url": "https://receiver.example.com/lumina/webhook",
  "network": "mainnet",
  "secret": "optional-caller-provided-secret",
  "filter": {
    "eventTypes": ["payment", "contract_event"]
  }
}
```

Fields:

| Field | Type | Required | Notes |
|---|---|---|---|
| `url` | string | yes | Callback URL. Must be `http` or `https`, no credentials, no localhost/internal/private/loopback targets. Hostnames are DNS-resolved and private/loopback resolutions are rejected (SSRF protection). |
| `network` | string | no | Defaults to `mainnet` (lowercased). Delivery only considers registrations whose `network` matches the event network. |
| `secret` | string | no | If omitted, the server generates a 32-byte hex secret. Returned once; store it securely. |
| `filter` | object | no | Event filter. Currently applied field: `eventTypes` (string[]). If `eventTypes` is non-empty, only listed event types are delivered. `accounts`/`assets` may be stored but are not currently matched by dispatch. |

Success response (`201`):

```json
{
  "webhook": {
    "id": "7f5d6f4d-6f4b-4b2f-9d4e-8f6f2d1f0f3a",
    "apiKeyId": 42,
    "network": "mainnet",
    "url": "https://receiver.example.com/lumina/webhook",
    "filter": { "eventTypes": ["payment", "contract_event"] },
    "active": true,
    "createdAt": "2026-04-20T12:00:00.000Z",
    "lastDeliveryAt": null,
    "failureCount": 0,
    "secret": "a1b2...hex..."
  }
}
```

Errors:

- `400` invalid URL / missing URL / SSRF-blocked target
- `401` missing or invalid API key
- `500` internal error

Example:

```bash
curl -X POST https://api.example.com/webhooks \
  -H "Content-Type: application/json" \
  -H "X-API-Key: $LUMINA_API_KEY" \
  -d '{
    "url": "https://receiver.example.com/lumina/webhook",
    "network": "mainnet",
    "filter": { "eventTypes": ["payment"] }
  }'
```

### List webhooks

`GET /webhooks`

Returns webhooks owned by the authenticated API key (secrets are never included).

```bash
curl https://api.example.com/webhooks \
  -H "X-API-Key: $LUMINA_API_KEY"
```

Response (`200`):

```json
{
  "webhooks": [
    {
      "id": "7f5d6f4d-6f4b-4b2f-9d4e-8f6f2d1f0f3a",
      "apiKeyId": 42,
      "network": "mainnet",
      "url": "https://receiver.example.com/lumina/webhook",
      "filter": { "eventTypes": ["payment"] },
      "active": true,
      "createdAt": "2026-04-20T12:00:00.000Z",
      "lastDeliveryAt": "2026-04-20T12:05:00.000Z",
      "failureCount": 0
    }
  ]
}
```

### Delete a webhook

`DELETE /webhooks/:id`

Deletes a webhook owned by the authenticated API key.

```bash
curl -X DELETE https://api.example.com/webhooks/7f5d6f4d-6f4b-4b2f-9d4e-8f6f2d1f0f3a \
  -H "X-API-Key: $LUMINA_API_KEY"
```

Responses:

- `204` deleted
- `404` `{ "error": "Webhook not found" }` (missing or not owned by this key)
- `401` unauthorized

### List deliveries

`GET /webhooks/deliveries?limit=50`

Lists delivery attempts for the authenticated API key across all its webhooks.

`GET /webhooks/:id/deliveries?limit=50`

Lists delivery attempts for a specific webhook owned by the authenticated API key.

Query params:

- `limit` (optional, default `50`, min `1`, max `200`)

Response (`200`):

```json
{
  "deliveries": [
    {
      "id": 123,
      "webhookId": "7f5d6f4d-6f4b-4b2f-9d4e-8f6f2d1f0f3a",
      "apiKeyId": 42,
      "eventType": "payment",
      "payload": { "type": "payment", "network": "mainnet", "data": { "amount": "10" }, "timestamp": "2026-04-20T12:05:00.000Z" },
      "attempt": 0,
      "status": "delivered",
      "httpStatus": 200,
      "error": null,
      "deliveredAt": "2026-04-20T12:05:01.000Z"
    }
  ]
}
```

Delivery statuses: `delivered`, `failed`, `dead_lettered`.

## Delivery payload and headers

Webhook POST body is the JSON-serialized event:

```json
{
  "type": "payment",
  "network": "mainnet",
  "data": { "...": "event-specific" },
  "timestamp": "2026-04-20T12:05:00.000Z"
}
```

Headers sent by Lumina:

| Header | Value |
|---|---|
| `Content-Type` | `application/json` |
| `X-Webhook-Event` | Event type (e.g. `payment`) |
| `X-Webhook-Signature` | Hex HMAC-SHA256 signature of the raw request body |

## Signature verification

`X-Webhook-Signature` is computed as:

```text
hex(hmac_sha256(secret, raw_request_body))
```

Verify using the exact raw body bytes/string that was signed (do not reformat JSON before verification).

### Node.js receiver example

```js
import express from "express";
import crypto from "crypto";

const app = express();

// Capture raw body for signature verification.
app.post("/lumina/webhook", express.raw({ type: "application/json" }), (req, res) => {
  const secret = process.env.LUMINA_WEBHOOK_SECRET;
  const signature = req.header("X-Webhook-Signature") || "";
  const rawBody = req.body; // Buffer

  const expected = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");

  // Constant-time comparison
  const a = Buffer.from(signature, "hex");
  const b = Buffer.from(expected, "hex");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).send("invalid signature");
  }

  const event = JSON.parse(rawBody.toString("utf8"));
  console.log("verified event:", event.type, event.network);

  // Process event idempotently, then acknowledge quickly.
  res.status(200).send("ok");
});

app.listen(3000);
```

## Retries, dead-lettering, and disable behavior

- Delivery attempts: initial attempt + retries, `maxRetries` defaults to `5` (so up to 6 attempts total: attempt `0` through `5`).
- Backoff: exponential, `retryBaseMs * 2^attempt` (default base `1000ms`) between retryable failures.
- Retryable failures: non-2xx HTTP responses and network/fetch errors.
- Success: a 2xx response records a `delivered` attempt, resets `failure_count` to `0`, and updates `last_delivery_at`.
- Exhausted retries: records a final `dead_lettered` attempt, increments `failure_count`.
- Auto-disable: when `failure_count >= 3` (dead-letter threshold), the registration is set `active = false` and will no longer receive events.
- DNS rebinding guard: the callback URL is validated before delivery; if it resolves to a private/loopback target at delivery time, the attempt is dead-lettered and the registration is disabled.

## Security notes

- Callback URLs are validated against SSRF/private-network targets at registration and revalidated before delivery.
- Webhook secrets are encrypted at rest when `WEBHOOK_SECRET_ENCRYPTION_KEY` is configured (AES-256-GCM, `enc:v1:...`). Without it, secrets are stored as `plain:...` for local development only.
- Do not log or expose webhook secrets. The plaintext secret is only returned by `POST /webhooks`.
