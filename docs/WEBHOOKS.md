# Webhook verification

Webhook deliveries include `X-Webhook-Timestamp` (Unix seconds) and
`X-Webhook-Signature-V2`. Verify the V2 signature over the exact request body:

```js
import crypto from 'node:crypto';

const timestamp = req.get('X-Webhook-Timestamp');
const signature = req.get('X-Webhook-Signature-V2');
const toleranceSeconds = 300;

if (!timestamp || !/^\d+$/.test(timestamp) ||
    Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > toleranceSeconds) {
  throw new Error('stale webhook');
}

const expected = crypto.createHmac('sha256', secret)
  .update(`${timestamp}.${rawRequestBody}`)
  .digest('hex');

if (!signature || !crypto.timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(expected, 'hex'))) {
  throw new Error('invalid webhook signature');
}
```

`X-Webhook-Signature` remains available for one release for receivers that have
not migrated. New receivers should verify the timestamped V2 signature and
reject deliveries outside their tolerance window.
