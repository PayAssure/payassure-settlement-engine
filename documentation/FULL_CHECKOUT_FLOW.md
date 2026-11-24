# Full checkout implementation: request to final webhook

This is a self-contained, step-by-step description of the retailer checkout
implemented by this service: caller authentication, settlement session
authentication, checkout intake, M-Pesa STK collection, database records,
provider callbacks, allocation/split, outbound payouts, payout result callbacks,
and retailer webhook delivery.

The flow has two different outcomes that must not be confused:

1. **Collection outcome** — whether the customer paid PayAssure, reported by
   `payment.collection.succeeded` or `payment.collection.failed`.
2. **Payout/settlement outcome** — whether the downstream supplier and retailer
   payouts completed, reported later by `payment.settlement.*` events.

A successful collection event is persisted before payout dispatch. Its
background webhook delivery can arrive before or after payout completion; the
event still reports collection only and does not mean every recipient has
received its payout.

## Systems and request path

For M-Pesa collection the actors and requests are:

```text
Retailer POS
  -> PayAssure POST /settlement/authenticate
  -> PayAssure POST /settlement/initiate-settlement
  -> Safaricom OAuth GET /oauth/v1/generate
  -> Safaricom STK POST /mpesa/stkpush/v1/processrequest
  -> Customer responds to the STK prompt
  -> Safaricom POST /payments/callbacks/mpesa/<callback-token>
  -> PayAssure updates collection and settlement records and persists the
     retailer event
  -> PayAssure dispatches recipient payouts
  -> Safaricom posts final payout callbacks to PayAssure
  -> PayAssure updates payout/settlement records and sends later
     payment.settlement.* webhooks

After the collection event is persisted, a background worker sends the retailer
POST to `<configured-webhook-url>` independently of payout processing.
```

Each arrow is a separate HTTP call except the internal method/database steps
described below. The checkout callback and outbound retailer webhook are not
the same URL: Safaricom calls PayAssure's callback route; PayAssure calls the
retailer's configured webhook URL.

## 1. Caller obtains credentials and authenticates

### 1.1 User bearer token prerequisite

The retailer's server first needs a valid PayAssure user access token. The
settlement endpoints apply a JWT guard. This user token is separate from the
API key/secret and separate from the settlement-session token described next.
The checkout route requires both the user bearer token and the
`x-settlement-session` header.

### 1.2 Retailer requests a settlement session

Request:

```http
POST /settlement/authenticate
Authorization: Bearer <user-access-token>
Content-Type: application/json
```

```json
{
  "apiKey": "<retailer-api-key>",
  "apiSecret": "<retailer-api-secret>"
}
```

The endpoint:

1. Finds an active integration matching `apiKey`, including its participant.
2. When the request has an authenticated user and the participant has an
   email, compares the JWT user's email with the participant email.
3. Hashes the supplied API secret and compares it with the integration's
   stored API-secret hash.
4. Requires the participant status to be `ACTIVE`.
5. Creates a random session token and persists a `SettlementSession` row with
   the participant/business ID, integration ID, token, expiry, and `ACTIVE`
   status.
6. Returns the session token and business profile.

Response shape:

```json
{
  "success": true,
  "token": "session_<generated-value>",
  "expiresIn": 3600,
  "tokenType": "Bearer",
  "business": {
    "id": "<participant-id>",
    "businessName": "<business-name>",
    "participantType": "RETAILER",
    "status": "ACTIVE"
  }
}
```

`expiresIn` is **3,600 seconds (one hour)**. The description calls the token
one-time, but the actual settlement-session validation permits reuse while its
status is `ACTIVE` and it has not expired. Each use attempts to update
`lastUsedAt`; a failure of that audit update is logged and does not reject the
request. The initiation route separately requires the participant to be a
retailer whose status is `ACTIVE` or `LIVE`.

Authentication errors include 404 for an unknown API key, 401 for a user/API
email mismatch or invalid secret, and 403 for a non-active account.

## 2. Retailer submits the checkout

Request:

```http
POST /settlement/initiate-settlement
Authorization: Bearer <user-access-token>
x-settlement-session: <token-returned-by-authenticate>
Content-Type: application/json
```

Canonical example (funding amount and item commercial amount both sum to
1,000 KES):

```json
{
  "merchantId": "<retailer-merchant-id>",
  "merchantTransactionReference": "POS-20261117-000042",
  "amount": 1000,
  "currency": "KES",
  "payment": {
    "methods": [
      {
        "type": "MPESA",
        "amount": 1000,
        "phoneNumber": "254712345678"
      }
    ]
  },
  "items": [
    {
      "supplierMerchantId": "<supplier-merchant-id>",
      "itemReference": "ITEM-0007",
      "supplierAmount": 800,
      "retailerAmount": 200
    }
  ],
  "metadata": {
    "branchId": "BR-01",
    "terminalId": "POS-03"
  }
}
```

Request rules and transformations:

- Canonical input must supply a non-empty `merchantId`,
  `merchantTransactionReference`, positive `amount`, `currency`, at least one
  `payment.methods` entry, and at least one `items` entry.
- The sum of `payment.methods[].amount` must equal `amount`. The commercial
  total, calculated by summing each item's supplier amount and retailer
  amount, must also equal `amount`. A mismatch returns HTTP 400 before the
  checkout is created.
- Funding method types are `CASH` and `MPESA`. M-Pesa requires the payer
  phone. A mixed checkout can provide both methods; their amounts must sum to
  the total.
- The flat `items` input is grouped by supplier. A missing/null supplier
  merchant ID represents a direct retailer allocation. PayAssure calculates
  the platform fee and applies its configured fee allocation; the retailer
  does not send `platformFee` as an authoritative value.
- The normalizer sets a server-side transaction date, derives `settlementMode`
  (`DIRECT`, `SPLIT`, or `MIXED`), calculates fee/allocation metadata, and
  converts canonical funding methods into the internal payment-method shape.
- `callbackUrl`, `provider`, `transactionDate`, or client-supplied fee values
  do not override the provider callback URL or PayAssure's server-side
  calculations.
- Legacy payloads can use `totalAmount`, `paymentMethod`, `paymentMethods`,
  and grouped `suppliers` instead of canonical `amount`, `payment.methods`,
  and `items`. The canonical request above is the standard checkout shape.

Before creating a new record, PayAssure checks for an existing settlement with
the same business and original retailer transaction reference. A match returns
the existing settlement (HTTP 200) and does not issue another STK request.

## 3. Validation, plan, and primary settlement database row

PayAssure validates the settlement session, loads the associated integration,
and confirms the session belongs to an active/live retailer. It then validates
and filters supplier IDs and supported currency, groups supplier line items,
builds the settlement plan, and checks whether any cash/escrow prerequisites
are configured.

The plan records:

- Mode: `DIRECT`, `SPLIT`, or `MIXED`.
- Funding method: `CASH`, `MPESA`, or `CASH_AND_MPESA`.
- Cash and M-Pesa contribution amounts.
- Supplier amount and supplier payout amount.
- Retailer entitlement and retailer payout amount.
- Escrow debit/check amount and whether a balance check is required.
- Platform fee amount.
- Per-supplier and retailer payout instructions, including amounts funded
  from the retailer's escrow float.

For canonical items, PayAssure creates a primary `Settlement` row with
`INITIATED` status. It stores the amount, currency, settlement method, primary
PayAssure reference, internal generated transaction reference, original
retailer transaction reference in metadata, normalized payment payload, and
metadata/settlement plan. The retailer's original reference and the platform's
internal reference are distinct values. The original reference is used to
correlate gateway callbacks and find the settlement; the generated reference
is also retained as the settlement's internal
`merchantTransactionReference`.

The settlement's payment payload preserves the normalized request and
allocation inputs. Later processing appends payment gateway results,
collection callback data, split records, payout attempts/callbacks, and
timestamps/status to the settlement and related rows.

## 4. Acceptance response and processing boundary

For a new settlement the controller sends HTTP **201** immediately after the
primary settlement row is created. Example shape:

```json
{
  "success": true,
  "settlement": {
    "settlementId": "<settlement-id>",
    "merchantId": "<retailer-merchant-id>",
    "status": "INITIATED",
    "amount": 1000,
    "retailerAmount": 196,
    "supplierAmount": 796,
    "systemAmount": 8,
    "paymentDetails": {},
    "currency": "KES",
    "reference": "<payassure-reference>",
    "createdAt": "<server-timestamp>",
    "estimatedProcessingTime": "Processing queued"
  },
  "message": "Settlement created; processing will continue asynchronously.",
  "children": []
}
```

This is only acceptance. The controller waits for the response stream to
finish, then the same in-process operation continues with payment dispatch and
supplier settlement creation. It is not a durable queue job. Work after HTTP
201 can fail without changing the already-sent response, and a process
restart can interrupt it.

The settlement creation path also touches the session's last-used timestamp.
For supplier allocations, it creates child settlement rows and transaction
rows: one child per supplier group, with supplier amount, retailer amount,
platform fee, supplier payment snapshot, parent reference metadata, and item
transactions. Direct retailer items do not create a supplier child. In the
M-Pesa path, the order after HTTP 201 is: prepare/store plan, make the STK
request and wait for its submission response, then create supplier child
settlements and transaction rows. If STK dispatch returns a non-success result
from the retry wrapper, the operation returns before supplier children are
created.

## 5. Cash-only and mixed funding branches

Not every accepted settlement takes the STK route:

- **Direct CASH:** cash is already received by the retailer. PayAssure marks
  the settlement `COMPLETED`, writes `paymentConfirmation` and settled-plan
  metadata, sends `payment.collection.succeeded` with provider `CASH`, and
  skips escrow reservation and payouts.
- **Split CASH:** PayAssure checks the retailer escrow configuration/balance
  and stages the cash amount. If no M-Pesa amount is due, it can move into
  payout allocation without a customer prompt. The retailer's cash-funded
  payout is skipped where cash is already received by the retailer.
- **Mixed CASH + MPESA:** PayAssure records a funding plan with M-Pesa status
  `WAITING_FOR_CUSTOMER`. If the retailer has a live escrow float, it marks
  the settlement `PENDING_PROCESSING` and dispatches STK for only the M-Pesa
  amount. The successful-callback continuation is intended to check/reserve
  the cash amount before allocation. If float configuration is missing, the
  request can be blocked or the cash balance check can fail.
- **MPESA-only:** PayAssure dispatches STK for the M-Pesa amount.

For settlement cash flows, “balance check” first means a **database-backed
virtual ledger check**, not necessarily a live M-Pesa account balance query.
The transfer starter validates positive integer KES amounts, loads the
retailer's escrow float configuration, and uses a database transaction to
reserve/serialize the retailer's available balance, compare it with the cash
amount, and create a `RetailerEscrowTransfer`. It updates settlement escrow
metadata with transfer ID, cash/M-Pesa amounts, and status. The cash-only
central-account path can then report `BALANCE_VERIFIED` and later dispatch
settlement payouts; it does not first make a retailer-to-platform B2B transfer.
Separate escrow account-balance query routes exist but are not the ordinary
`startForSettlement` check described here.

**Mixed-flow correlation caveat:** the successful STK callback passes the
original retailer transaction reference to the cash-reservation continuation.
That continuation searches the settlement's `merchantTransactionReference`
column directly, while primary settlement creation stores the generated
internal reference in that column and stores the original POS reference in
metadata. The subsequent split lookup can find a settlement by original
reference in metadata, but the cash-reservation continuation can return
without finding/creating its transfer. Therefore the currently implemented
mixed cash reservation is not guaranteed to run for that reference shape;
inspect both `RetailerEscrowTransfer` and settlement funding metadata before
assuming the cash portion was reserved. This is separate from whether the
customer M-Pesa collection succeeded.

An escrow setup/balance failure can send `payment.settlement.failed`; it is
not the same event as customer collection failure. A successful customer
callback can also be followed by a failed escrow check, allocation issue, or
payout failure.

## 6. STK transaction record and Safaricom requests

### 6.1 Gateway payload prepared by PayAssure

For the example above, with the default 0.8% platform fee and one supplier,
the normalized item amounts are 796 KES supplier, 196 KES retailer, and 8 KES
retained fee. The checkout-specific gateway payload (used internally for
callback correlation and audit) therefore has this shape. A different
configured fee rate changes the calculated plan and normalized amounts:

```json
{
  "merchantTransactionReference": "POS-20261117-000042",
  "totalAmount": 1000,
  "currency": "KES",
  "settlementMethod": "<normalized-settlement-method>",
  "description": null,
  "paymentMethod": {
    "type": "MPESA",
    "provider": "MPESA",
    "amount": 1000,
    "payerPhoneNumber": "254712345678"
  },
  "transactionDate": "<server-timestamp>",
  "metadata": {
    "settlementPlan": {
      "settlementMode": "SPLIT",
      "paymentMethod": "MPESA",
      "cashAmount": 0,
      "mpesaAmount": 1000,
      "supplierAmount": 800,
      "supplierPayoutAmount": 796,
      "retailerEntitlement": 196,
      "retailerCashAlreadyReceived": 0,
      "retailerPayoutAmount": 196,
      "escrowDebitAmount": 0,
      "escrowBalanceCheckRequired": false,
      "supplierPayoutRequired": true,
      "retailerPayoutRequired": true,
      "platformFeeAmount": 8,
      "settlementStatus": "PENDING",
      "allocations": [
        {
          "supplierMerchantId": "<supplier-merchant-id>",
          "supplierTotalAmount": 796,
          "retailerTotalAmount": 196,
          "platformFee": 8,
          "items": [
            {
              "itemReference": "ITEM-0007",
              "supplierAmount": 796,
              "retailerAmount": 196
            }
          ]
        }
      ],
      "payoutInstructions": [
        {
          "party": "SUPPLIER",
          "supplierMerchantId": "<supplier-merchant-id>",
          "amount": 796,
          "escrowFundedAmount": 0
        },
        {
          "party": "RETAILER",
          "amount": 196,
          "escrowFundedAmount": 0
        }
      ]
    }
  },
  "suppliers": [
    {
      "supplierMerchantId": "<supplier-merchant-id>",
      "supplierTotalAmount": 796,
      "retailerTotalAmount": 196,
      "platformFee": 8,
      "items": [
        {
          "itemReference": "ITEM-0007",
          "supplierAmount": 796,
          "retailerAmount": 196
        }
      ]
    }
  ],
  "mobileNumber": "254712345678",
  "payerPhoneNumber": "254712345678",
  "amount": 1000,
  "accountReference": "<GATEWAY_ACCOUNT_REFERENCE-or-MPESA_ACCOUNT_REFERENCE-or-payassure>",
  "transactionDesc": "Goods payment"
}
```

The angle-bracket values above are explanatory placeholders, not literal wire
values. Fee-adjusted amounts and payout flags change if the configured fee
rate or the input allocations change.

The internal wrapper sends the gateway payload fields plus the same object
under `gatewayPayload`. It creates an `MpesaTransaction` row **before** the
provider request. The row starts `PENDING` and stores a random callback token,
amount, shortcode, formatted phone number, account reference, original
retailer transaction reference, any settlement ID supplied, gateway payload
JSON, and processing logs. The settlement path shown above supplies the
merchant reference and gateway payload; it does not explicitly supply the
primary settlement ID in that call.

### 6.2 OAuth call

For each STK attempt, PayAssure sends a synchronous request:

```http
GET https://api.safaricom.co.ke/oauth/v1/generate?grant_type=client_credentials
Authorization: Basic <base64-consumer-key-colon-consumer-secret>
Accept: application/json
```

Production versus sandbox base URL is selected by `MPESA_ENVIRONMENT`; an
unset/non-production value selects the sandbox base. The response must be
successful and include `access_token`. There is no token cache. Missing
required M-Pesa credentials fails before STK submission. OAuth response errors
are logged with credential values redacted.

### 6.3 STK request

PayAssure generates a timestamp and password from shortcode, passkey, and
timestamp, formats the phone number, and creates the provider callback URL by
appending the callback token to the configured callback base. It submits:

```http
POST https://api.safaricom.co.ke/mpesa/stkpush/v1/processrequest
Authorization: Bearer <access-token>
Content-Type: application/json
```

```json
{
  "BusinessShortCode": "<MPESA_SHORTCODE>",
  "Password": "<base64-shortcode-passkey-timestamp>",
  "Timestamp": "<yyyyMMddHHmmss>",
  "TransactionType": "CustomerPayBillOnline",
  "Amount": 1000,
  "PartyA": "254712345678",
  "PartyB": "<MPESA_SHORTCODE>",
  "PhoneNumber": "254712345678",
  "CallBackURL": "https://<public-payassure-host>/payments/callbacks/mpesa/<callback-token>",
  "AccountReference": "<configured-account-reference>",
  "TransactionDesc": "Goods payment"
}
```

The `CallBackURL` is derived from `MPESA_CALLBACK_URL` (fallback
`http://localhost:<PORT>`). If its base already ends in `/payments`, PayAssure
adds `/callbacks/mpesa/<token>`. It must be reachable from Safaricom. Do not
use a developer-local `localhost` URL in production.

The HTTP response is parsed and the transaction row is updated with
`MerchantRequestID`, `CheckoutRequestID`, result code/description,
customer-facing message, serialized request body, and status. Response code
`0` leaves it `PENDING`; other codes set it `FAILED`. A response code of zero
means request accepted, not collection paid.

The endpoint returns these provider response fields to its caller:

```json
{
  "merchantRequestId": "<MerchantRequestID>",
  "checkoutRequestId": "<CheckoutRequestID>",
  "responseCode": "0",
  "responseDescription": "<ResponseDescription>",
  "customerMessage": "<CustomerMessage>",
  "timestamp": "<PayAssure-response-timestamp>"
}
```

The settlement route's retailer has already received its HTTP 201 acceptance
response before this provider call is started.

### 6.4 STK request retry/timeout

The checkout wrapper permits up to **3 attempts** for thrown errors. Retryable
HTTP statuses are 408, 429, 500, 502, 503, and 504; network error text
indicators include connection reset/refused, timeout, network, DNS, fetch
failure, and socket hangup. Waits are 1 second before attempt 2 and 2 seconds
before attempt 3.

The retry helper defines `GATEWAY_REQUEST_TIMEOUT_MS = 15,000`, but the
provider OAuth and STK fetches do not receive an abort signal/deadline. This
constant only recognizes a matching error message as non-retryable; it does
not enforce a 15-second timeout. A stalled request can therefore stall the
post-acceptance operation for an infrastructure-dependent duration.

If all attempts throw, a retryable failure leaves the settlement `INITIATED`
and records `gatewayPending` plus failure metadata; a non-retryable failure
sets it `FAILED`. The payment transaction's own catch marks it `FAILED` and
stores its failure reason. This submission failure does not emit
`payment.collection.failed`, and there is no settlement STK retry scheduler
for this pending condition.

If an HTTP-successful response has a nonzero STK response code, the retry
wrapper treats the call as successful because it did not throw. The payment
row becomes `FAILED`, but the settlement flow can continue to create supplier
children without receiving a collection outcome. It does not automatically
translate this provider response into a collection-failure webhook.

## 7. Customer action and STK result callback

After provider acceptance, Safaricom delivers an STK prompt to the payer. The
customer's response and Safaricom's callback are asynchronous. Application
code does not set a maximum time for the customer to respond, schedule
automatic failure for a missing callback, or automatically poll STK status.
There is a manual query route, `POST /payments/mpesa/stk/query`, but the
checkout does not call it automatically.

Safaricom calls:

```http
POST /payments/callbacks/mpesa/<callback-token>
Content-Type: application/json
```

Successful callback example:

```json
{
  "Body": {
    "stkCallback": {
      "MerchantRequestID": "<merchant-request-id>",
      "CheckoutRequestID": "<checkout-request-id>",
      "ResultCode": 0,
      "ResultDesc": "The service request is processed successfully.",
      "CallbackMetadata": {
        "Item": [
          { "Name": "Amount", "Value": 1000 },
          { "Name": "MpesaReceiptNumber", "Value": "<receipt-number>" },
          { "Name": "TransactionDate", "Value": 20261117142030 },
          { "Name": "PhoneNumber", "Value": 254712345678 }
        ]
      }
    }
  }
}
```

Failed callback commonly has `ResultCode` nonzero and a `ResultDesc`; it may
not have `CallbackMetadata`. The parser treats result code `0` as completed
and all other values as failed. A callback without a recognized STK `Body`
structure or M-Pesa `Result` object is parsed as failed with missing IDs and
details.

Failure example:

```json
{
  "Body": {
    "stkCallback": {
      "MerchantRequestID": "<merchant-request-id>",
      "CheckoutRequestID": "<checkout-request-id>",
      "ResultCode": 1032,
      "ResultDesc": "Request cancelled by user"
    }
  }
}
```

The callback token is the primary correlation value on this route. The
callback record does not need Safaricom to echo PayAssure's internal
`gatewayPayload`: PayAssure can recover the retailer transaction reference
from the `MpesaTransaction` row that was created before the STK request.
Checkout and merchant request IDs are additional lookup values when they are
present in the callback.

Callback handling, in order:

1. The endpoint logs the raw callback and callback token.
2. It first checks whether the body looks like a payout result. If it does,
   it routes it to payout callback processing; otherwise it treats it as an
   STK collection result.
3. It parses result code, description, checkout/merchant request IDs, receipt,
   amount, date, and phone.
4. It searches `MpesaTransaction` by callback token, transaction ID, checkout
   request ID, merchant request ID, or merchant transaction reference when
   present in the body.
5. It resolves the merchant transaction reference from callback payload or
   the stored transaction/gateway payload.
6. When matched, it updates the payment row: status `COMPLETED` or `FAILED`,
   `callbackConsumed=true`, callback body, callback received timestamp,
   result code/description, receipt, request ID, and processing logs.
7. If a matching escrow transfer is identified, it attempts the retailer
   escrow funding callback update. Errors from that sub-operation are logged;
   the STK handler continues.
8. If no payment row matches, the route returns HTTP 200 with
   `accepted:false`; it does not process a settlement event.
9. For success and a resolved merchant transaction reference, it invokes the
   mixed cash escrow continuation when appropriate, then calls the split and
   allocation operation with the reference, successful-payment flag, receipt,
   checkout/merchant request IDs, result code, and description.
10. For failure and a resolved reference, it calls settlement payment
    callback handling with status `FAILED`, provider `M-PESA`, result code and
    description in metadata, and any receipt/amount.
11. It returns HTTP 200 for normal handling and also catches many internal
    callback exceptions into a 200 response body with `accepted:false` or
    `settlementError`. The provider's HTTP acknowledgment therefore does not
    prove that the retailer webhook was delivered.

Successful-callback response shape:

```json
{
  "received": true,
  "accepted": true,
  "timestamp": "<PayAssure timestamp>",
  "parsed": {
    "merchantRequestId": "<merchant-request-id>",
    "checkoutRequestId": "<checkout-request-id>",
    "status": "completed",
    "resultCode": 0,
    "resultDesc": "<provider-description>",
    "amount": "1000",
    "receipt": "<receipt-number>"
  },
  "transaction": {
    "id": "<mpesa-transaction-id>",
    "checkoutRequestId": "<checkout-request-id>",
    "status": "COMPLETED",
    "merchantTransactionReference": "POS-20261117-000042"
  },
  "settlement": {
    "success": true,
    "status": "PROCESSING",
    "settlementId": "<settlement-id>",
    "merchantTransactionReference": "POS-20261117-000042",
    "splitRecord": {},
    "dispatchResults": {}
  }
}
```

The actual `parsed` object also contains nullable transaction date, phone, and
raw callback values. `settlement` can instead contain a pending status, a
settlement error, or a note when allocation cannot proceed; the route still
normally acknowledges the provider with HTTP 200.

The callback row's `callbackConsumed` field is set but does not, by itself,
short-circuit future callback handling. Do not assume duplicate provider
callbacks are discarded here. Later settlement and payout code has separate
duplicate/idempotency checks.

## 8. Failed customer collection branch

When the callback is unsuccessful and PayAssure has a settlement reference:

1. The settlement is looked up using the original merchant reference, stored
   in settlement metadata, as well as platform references.
2. The payment callback metadata is assembled with the original reference,
   status `FAILED`, provider `M-PESA`, optional receipt/amount, currency KES,
   result code, and result description.
3. If confirmed customer payment already exists, a late failure is ignored
   and logged. No failed collection event is sent in that late-failure case.
4. Otherwise, settlement status is set to `FAILED`, the callback metadata and
   `failedAt` are written, and PayAssure requests event
   `payment.collection.failed` with details:

   ```json
   {
     "status": "FAILED",
     "reason": "Customer payment failed"
   }
   ```

5. PayAssure persists and queues `payment.collection.failed` for background
   delivery, subject to the webhook retries below. The provider callback does
   not wait for the retailer HTTP request. No payout split/dispatch follows this
   failed collection path.

If there is no settlement match/reference, the payment row can be updated
without a collection webhook. A missing/delayed callback does not automatically
take this branch.

## 9. Successful collection: split and allocation

For a successful STK callback with a settlement reference:

1. PayAssure records successful customer confirmation. The callback data
   includes the M-Pesa receipt/request IDs and result fields. For mixed
   funding, it changes funding-plan M-Pesa status to `SUCCESS`; if the cash
   balance/escrow transfer is not ready, the allocation function returns
   `PENDING_PROCESSING` while waiting for it.
2. The split operation fetches the settlement by original merchant reference
   and loads stored payment payload and settlement plan. If either cannot be
   found, it logs/returns an error and does not proceed with normal payouts.
3. It rejects/holds allocation when a required escrow transfer is failed or
   balance-mismatched, when a transfer is not yet confirmed, when M-Pesa
   funding is still outstanding, or when mixed funding has not been confirmed.
4. It groups supplier allocations by supplier merchant ID, sums retailer
   allocations and platform fees, and applies the stored approved payout
   instructions. Direct settlements can have no supplier payout. Direct CASH
   is marked complete with payouts skipped.
5. It creates a payment callback record with status `SUCCESS`, provider
   `M-PESA` (or `RETAILER_ESCROW_LEDGER` when no M-Pesa amount is involved),
   provider reference, amount/currency, and callback metadata.
6. It creates a split record with transaction reference, M-Pesa receipt and
   request IDs, total amount/currency, expected payout count, and each
   supplier/retailer allocation initially marked `PENDING_PAYOUT`.
7. It updates settlement metadata with payment callback/confirmation,
   split-history array, latest-split timestamp, and the approved settlement
   plan; settlement status becomes `PROCESSING`.
8. It persists and queues `payment.collection.succeeded` with details such as
   `status: "PAID"`, provider, provider reference, amount, and currency.
9. It persists and queues `payment.settlement.started`.
10. After both events are persisted, it dispatches payouts: supplier payout
    attempts are sent sequentially, then retailer payout. Individual supplier
    dispatch exceptions are logged and accumulated; later supplier dispatches
    continue. Retailer dispatch is attempted after the supplier loop when its
    approved amount is positive. Retailer HTTP delivery runs independently and
    can arrive after payout processing has started.

## 10. Retailer collection webhook: event, signature, and delivery

For each event, PayAssure fetches the settlement and resolves its retailer
integration. The participant `webhookUrl` takes precedence; integration
`webhookUrl` is the fallback. Only a retailer participant is eligible. The
integration API secret is the signing secret. If settlement, retailer URL, or
signing secret cannot be resolved, no normal delivery is made (a warning/error
is logged).

Before the HTTP call, PayAssure:

1. Reads current payout attempts for the settlement.
2. Creates a fresh event UUID and UTC `created_at`.
3. Builds the event body and stores a `SettlementWebhookDelivery` row with
   status `PENDING`, event ID/type, settlement/integration/merchant IDs,
   endpoint, and the serialized body.
4. Claims the row as `DELIVERING`, increments `attemptCount`, and creates the
   corresponding `SettlementWebhookDeliveryAttempt`.
5. Signs the exact serialized body for this attempt:

   ```text
   signature = lowercase_hex(HMAC-SHA256(
     integration_api_secret,
     unix_timestamp_seconds + "." + exact_json_body
   ))
   ```

6. Sends:

   ```http
   POST <participant-webhookUrl-or-integration-webhookUrl>
   Content-Type: application/json
   x-payassure-event: <event type>
   x-payassure-event-id: <event UUID>
   x-payassure-timestamp: <Unix seconds>
   x-payassure-signature: t=<Unix seconds>,v1=<HMAC hex>
   ```

Collection-success event shape:

```json
{
  "id": "<event-uuid>",
  "type": "payment.collection.succeeded",
  "created_at": "<UTC timestamp>",
  "data": {
    "settlement": {
      "id": "<settlement-id>",
      "reference": "<PayAssure-reference>",
      "merchant_transaction_reference": "<platform-internal-reference>",
      "merchantTransactionReference": "<platform-internal-reference>",
      "amount": 1000,
      "currency": "KES",
      "status": "PROCESSING"
    },
    "details": {
      "status": "PAID",
      "provider": "M-PESA",
      "provider_reference": "<M-Pesa-receipt-or-request-reference>",
      "amount": 1000,
      "currency": "KES"
    },
    "recipient": {
      "merchant_id": "<retailer-merchant-id>",
      "participant_type": "RETAILER"
    },
    "payouts": []
  }
}
```

`merchant_transaction_reference` and `merchantTransactionReference` in the
event are the settlement row's internal reference, not necessarily the
retailer's original POS reference. The latter is stored as
`metadata.originalMerchantReference` and is what the M-Pesa transaction
correlation begins with.

The `payouts` list contains the attempts present when the event is built. Since
the collection event is built before payout dispatch in the usual successful
flow, it can be empty. `cash_funding` and `escrow_balance` are included when
the settlement metadata indicates central-account cash funding; the balance
object includes confirmed and available virtual balance. They are omitted
otherwise.

Failed collection has the same envelope and recipient structure, with
`type: "payment.collection.failed"`, failed settlement status, details
including `status: "FAILED"` and reason, and whatever payout attempts exist
(normally none).

Example failed-collection body:

```json
{
  "id": "<event-uuid>",
  "type": "payment.collection.failed",
  "created_at": "<UTC timestamp>",
  "data": {
    "settlement": {
      "id": "<settlement-id>",
      "reference": "<PayAssure-reference>",
      "merchant_transaction_reference": "<platform-internal-reference>",
      "merchantTransactionReference": "<platform-internal-reference>",
      "amount": 1000,
      "currency": "KES",
      "status": "FAILED"
    },
    "details": {
      "status": "FAILED",
      "reason": "Customer payment failed"
    },
    "recipient": {
      "merchant_id": "<retailer-merchant-id>",
      "participant_type": "RETAILER"
    },
    "payouts": []
  }
}
```

HTTP behavior:

- Per outbound attempt, the webhook request is aborted after **5 seconds**.
- Redirects are rejected.
- Any 2xx marks delivery `DELIVERED`; the receiver response body is logged but
  not interpreted as a second-level application acknowledgment.
- Network/timeout/redirect errors, HTTP 5xx, 408, 425, and 429 are retryable.
  Other non-2xx statuses mark delivery `FAILED` without retry.
- The background initial delivery path makes up to **3 attempts**. It pauses
  200 ms after the first retryable attempt and 400 ms after the second. Three
  full 5-second attempts plus pauses can take about **15.6 seconds**, excluding
  database and network overhead, but do not hold the payment callback or payout
  dispatch path.
- Retryable attempts are stored for scheduler retry; max total attempts is
  **8**. Stored exponential delays are based on attempt number, capped at one
  hour. Because the first three attempts are immediate, after the third
  immediate failure the first later due time is about 120 seconds after that
  failure (then scheduler polling can add delay).
- A background worker recovers pending deliveries on startup and then runs
  every **30 seconds**, processing up to **10** due webhook records in a batch. A
  `DELIVERING` row whose last attempt is more than **5 minutes** old is reset
  to `RETRYING`. A process outage/backlog can delay retries. A permanently
  failed delivery is logged and persisted; no later retry occurs after the
  eighth failed attempt.

For cash-funded settlement events, reading ledger balance adds database work
before delivery. Signing, database transitions, and request-body/response
logging also add latency. Logs include event body and response details, but
the API secret is used to sign and is not included in the documented headers.

## 11. Payout dispatch after collection

Payouts are distinct asynchronous provider transactions started after
collection confirmation. PayAssure checks again that payment confirmation is
stored and that a requested payout matches the approved plan. A payout above
the approved allocation, incomplete recipient details, or amount below the
provider minimum is rejected/skipped rather than sent.

For each positive supplier/retailer instruction:

1. PayAssure resolves the payout party and destination from the recipient's
   stored payment configuration. Supplier/customer collection phone numbers
   are not automatically used as a supplier destination.
2. It rounds the positive amount to an integer (sub-unit positive values are
   raised to 1; if necessary it caps to the approved plan).
3. It calculates an idempotency key and payout reference and upserts a
   `B2BPayoutAttempt` row. The unique settlement/party/recipient key prevents
   duplicate payout attempts. The row records recipient/type/phone, amount,
   callback identifier, metadata, `PENDING` status, and attempt count.
4. If the existing attempt is already successful/completed, or is submitted
   or unknown awaiting callback, duplicate dispatch is skipped.
5. It generates a callback identifier and callback URL based on
   `B2B_PAYOUT_CALLBACK_URL`, then `PAYMENT_GATEWAY_CALLBACK_URL`, then
   `MPESA_CALLBACK_URL`. The callback path is
   `/settlement/payouts/callback/<callback-identifier>`.
6. It builds an internal gateway request containing reference, original
   merchant transaction reference, settlement reference, party, amount,
   currency, destination, callback URL, recipient details, and metadata.
7. **M-Pesa recipient:** this is routed through B2C. Provider body shape:

   ```json
   {
     "OriginatorConversationID": "<payout-reference>",
     "InitiatorName": "<configured-initiator>",
     "SecurityCredential": "<generated-from-initiator-password>",
     "CommandID": "BusinessPayment",
     "Amount": "796",
     "PartyA": "<MPESA_PARTYA-or-shortcode>",
     "PartyB": "2547XXXXXXXX",
     "Remarks": "B2B payout to SUPPLIER",
     "QueueTimeOutURL": "https://<public-payassure-host>/settlement/payouts/callback/<callback-identifier>",
     "ResultURL": "https://<public-payassure-host>/settlement/payouts/callback/<callback-identifier>",
     "Occassion": "Settlement payout for SUPPLIER"
   }
   ```

   The B2C API URL is `/mpesa/b2c/v3/paymentrequest` in production.
8. **Bank/shortcode recipient:** this is routed through M-Pesa B2B. The
   provider request includes `Initiator`, generated `SecurityCredential`,
   `CommandID: "BusinessPayBill"`, sender/receiver identifier types, amount,
   `PartyA`, `PartyB`, `AccountReference`, `Remarks`, `QueueTimeOutURL`, and
   `ResultURL`. Its JSON shape is:

   ```json
   {
     "Initiator": "<configured-initiator>",
     "SecurityCredential": "<generated-from-initiator-password>",
     "CommandID": "BusinessPayBill",
     "SenderIdentifierType": "4",
     "RecieverIdentifierType": "4",
     "Amount": 796,
     "PartyA": "<MPESA_PARTYA-or-shortcode>",
     "PartyB": "<recipient-shortcode>",
     "AccountReference": "<recipient-account-number-or-B2B-Payment>",
     "Remarks": "B2B payout to SUPPLIER",
     "QueueTimeOutURL": "https://<public-payassure-host>/settlement/payouts/callback/<callback-identifier>",
     "ResultURL": "https://<public-payassure-host>/settlement/payouts/callback/<callback-identifier>"
   }
   ```

   The production API URL is `/mpesa/b2b/v1/paymentrequest`.
9. The provider submission response is stored on the payout attempt with
   response code/description and raw response; an accepted response changes
   status to `SUBMITTED`, not final paid. Dispatch metadata is appended to the
   settlement. The internal dispatch result contains `success`, `status`,
   `payoutReference`, `gatewayResult`, and `dispatchRecord`. A thrown dispatch
   error is stored/scheduled for payout retry.
10. Payout dispatches are sent sequentially in the allocation operation; each
    OAuth/token + provider request may add latency. The STK fetches and payout
    fetches do not have an application-level abort timeout configured in this
    integration.

Direct cash, cash already received by the retailer, and absent/zero approved
payout instructions are intentionally skipped. Supplier payout exceptions are
captured per supplier and do not prevent attempting subsequent suppliers.

### Payout submission retry and no-callback detection

Payout request errors use the payout retry service, not the STK submission
retry wrapper. The default policy uses a 60-second initial delay, multiplier
2, one-hour maximum, and jitter; a database retry policy row can override
these values. The scheduler checks every 30 seconds, uses batches of 10, and
processes payout retries as well as webhook retries.

A submitted payout with no final callback after **15 minutes** is marked
`UNKNOWN` and the settlement moves to `AWAITING_RECONCILIATION`. This does not
prove failure; it indicates no final provider result was observed. Unknown
attempts block a definitive final success/failure until reconciliation or a
later final callback resolves them.

The default payout retry policy has `maxRetries: 5`, initial delay **60
seconds**, backoff multiplier **2**, maximum delay **1 hour**, and jitter of
up to approximately **5%** in either direction. `attemptCount` starts at 1 on
the initial payout attempt; the retry guard stops scheduling once the stored
count reaches `maxRetries`, so the default count includes the initial attempt.
A database policy row can override these settings. The scheduler checks on
the same 30-second cadence as webhook retry work and selects up to 10 pending
payout retries per run.

## 12. Payout callback and final settlement status

Safaricom calls the per-attempt payout callback URL, for example:

```http
POST /settlement/payouts/callback/<callback-identifier>
Content-Type: application/json
```

Raw Safaricom result example:

```json
{
  "Result": {
    "ResultType": 0,
    "ResultCode": 0,
    "ResultDesc": "The service request is processed successfully.",
    "OriginatorConversationID": "<payout-reference>",
    "ConversationID": "<conversation-id>",
    "TransactionID": "<provider-transaction-id>",
    "ResultParameters": {
      "ResultParameter": [
        { "Key": "TransactionAmount", "Value": 800 },
        { "Key": "TransactionReceipt", "Value": "<receipt>" }
      ]
    }
  }
}
```

Callback processing:

1. The controller pipe normalizes the provider callback. The handler locates
   the payout attempt by callback identifier first, then originator/payout
   reference.
2. No matching payout attempt is acknowledged as `UNMATCHED`; it does not
   update a settlement.
3. A missing result code produces outcome `UNKNOWN`; result code `0` produces
   `SUCCESSFUL`; any nonzero code produces `FAILED`.
4. In a database transaction, PayAssure reloads the attempt, avoids updating
   terminal or duplicate outcomes, stores callback receipt/body/time and
   status, loads all attempts for that settlement, determines the expected
   payout count from split/allocation metadata, and updates the matching
   allocation status/reference/time in settlement metadata.
5. If all expected attempts are terminal, cash payout reservations are
   finalized where applicable. Settlement status becomes:
   - `AWAITING_RECONCILIATION` if any payout is `UNKNOWN`;
   - `PROCESSING` if an expected attempt is still missing or pending;
   - `COMPLETED` if all expected payouts are successful/completed;
   - `PROCESSING_FAILED` if all are terminal but at least one failed.
6. PayAssure sends a later settlement event:
   - `payment.settlement.reconciliation_required` for unknown outcome;
   - `payment.settlement.partially_failed` for terminal failure;
   - `payment.settlement.completed` when all payouts succeeded;
   - `payment.settlement.progress` while payout processing remains in progress.

An acknowledged payout callback normally returns a JSON result containing
`success: true`, outcome `status`, final `settlementStatus`, `settlementId`,
and the normalized `payoutCallback` record. A duplicate callback returns
`duplicate: true`; an unmatched callback returns an acknowledged
`status: "UNMATCHED"` result instead of changing settlement state. Escrow
transfer callbacks are a separate route family under
`/payments/callbacks/mpesa/escrow-transfer/<transfer-id>` and can trigger a
settlement split after the escrow transfer itself succeeds.

The event delivery is subject to the same webhook timeout/retry behavior above.
The settlement-completion event is generated after provider payout callbacks,
but delivery of that event can overtake a collection event that is still in
retry. It is not the collection-success webhook.

## 13. Statuses and database records over time

| Record | Created/updated when | Important fields/status transitions |
| --- | --- | --- |
| `SettlementSession` | Settlement authentication | Participant/business ID, integration ID, token, expiry, last-used time, `ACTIVE` |
| Primary `Settlement` | New checkout before HTTP 201 | Amount/currency, internal reference, original reference in metadata, payment payload, plan, `INITIATED` |
| Supplier child `Settlement` | Post-acceptance supplier grouping | Supplier amount, parent/original reference metadata, payment snapshot, child payment payload, `INITIATED` |
| `Transaction` | Post-acceptance child item expansion | Settlement ID, item ID, supplier ID, sale type, amount, `INITIATED` |
| `MpesaTransaction` | Before STK POST | Callback token, amount/phone/reference/payload, initially `PENDING`; provider IDs after response; callback body/time/result and `COMPLETED` or `FAILED` later |
| Primary `Settlement` | STK accepted / callback / split | May remain `INITIATED`, then funding `PENDING_PROCESSING`, collection/allocation `PROCESSING`, then final payout status; failed collection/escrow can set `FAILED` |
| `B2BPayoutAttempt` | Before each payout submission | Unique idempotency key/reference, party, recipient, amount, callback ID, `PENDING` -> `SUBMITTED` -> callback `SUCCESSFUL`/`FAILED`/`UNKNOWN`; retries use `RETRYING` |
| `SettlementWebhookDelivery` | Before each retailer event HTTP POST | Stable event ID and payload, endpoint, status, attempt count, last error/status, scheduled retry/delivered timestamps |
| `SettlementWebhookDeliveryAttempt` | Each webhook HTTP attempt | Attempt number, HTTP response status/error, attempted timestamp |

These are separate writes and provider calls, not one database transaction
covering the whole checkout. State can therefore be partially advanced when a
later network/provider/database step fails.

## 14. Full latency, synchronization, and delay inventory

| Step | Sync/async relative to caller | Local limit/retry | What can extend time |
| --- | --- | --- | --- |
| JWT + settlement credentials/session validation | Synchronous before acceptance | No app-level deadline | JWT checks, integration/session database latency |
| Payload/supplier/plan validation and primary settlement create | Synchronous before HTTP 201 | No app-level deadline | Supplier/database reads and writes |
| HTTP acceptance | Synchronous | HTTP 201 after primary row created | Client/network response delivery |
| Post-acceptance STK, escrow, child settlement work | In-process after 201; not durable queue | STK max 3 attempts; no enforced fetch timeout | OAuth/STK latency, retry waits, DB work; process restart can interrupt |
| Customer STK interaction | Asynchronous | No local customer deadline or automatic polling | Customer response and provider callback timing |
| M-Pesa collection callback processing | Synchronous to provider callback HTTP request | No app-level callback timeout | Payment row update, escrow checks, split, payout submission |
| Collection webhook initial attempts | Background after durable event persistence | 5 seconds each, max 3; 200/400 ms waits | DNS/TLS/network and receiver latency; does not extend the callback response |
| Later webhook attempts | Background | 30s polling, batch 10, max 8 total | Scheduler cadence, outage, backlog, backoff |
| Payout dispatch | Synchronous call from allocation, one payout at a time | Retry policy for dispatch errors; no fetch abort timeout | OAuth, gateway, each previous recipient, recipient count |
| Payout provider processing/callback | Asynchronous | 15-minute no-callback threshold flags unknown | Provider queue and callback delivery |
| Final payout-status webhook | Synchronous within payout callback handling; then webhook retries | Same 5s/3 immediate + scheduled retries | Callback database work and retailer endpoint latency |

Additional transport/load-balancer/client timeouts can exist outside this
application, but they are not set by the checkout fetch code. No guaranteed
wall-clock time from initiation to customer result or from collection to final
payout callback is encoded in the implementation.

## 15. Common early exits and what they mean

| Condition | Result |
| --- | --- |
| Invalid/missing JWT or settlement token | Request rejected before settlement creation |
| API key not found | Authentication returns 404 |
| API secret mismatch or JWT email mismatch | Authentication returns 401 |
| Retailer not active/authorized | Authentication/initiation returns 403 |
| Invalid canonical payload or amount mismatch | HTTP 400; no new settlement |
| Duplicate original retailer transaction reference | Existing settlement response, HTTP 200; no new STK |
| Missing M-Pesa credentials or failed OAuth/provider HTTP request | Payment row/settlement failure metadata updated; no collection-failure webhook is guaranteed |
| STK accepted but customer does not respond / callback never arrives | Payment remains pending; no automatic failure webhook |
| Callback cannot match payment transaction | Provider callback is acknowledged with HTTP 200 and `accepted:false`; no collection webhook |
| Callback matched but no settlement reference is recovered | Payment row can be updated, but settlement split/webhook is not guaranteed |
| Collection succeeds but split/escrow operation fails | Payment row remains recorded; callback body may contain `settlementError`; manual intervention may be required |
| Retailer webhook URL or signing secret missing | No outbound delivery is created/sent; logs indicate configuration issue |
| Webhook receiver returns terminal 4xx | Delivery is marked failed without retry |
| Webhook receiver is unavailable or times out | Immediate retries, then scheduled retries; eventual exhaustion marks delivery failed |
| Payout provider accepts request but callback is late/missing | Payout remains submitted, then becomes unknown after 15 minutes; reconciliation required |
| Payout result is failure | Collection remains successful; settlement can become `PROCESSING_FAILED` and retailer receives a settlement failure/partial-failure event |

The application does not promise exactly-once webhook delivery. Event IDs are
stable across attempts for a given stored delivery, but a receiver may observe
duplicates when a request reached it and PayAssure failed to observe or record
the response. Retailer receivers should deduplicate using
`x-payassure-event-id`/body `id` and verify the signature against the exact
request bytes.
