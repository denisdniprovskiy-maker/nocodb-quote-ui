# Облік замовлень — Quote Order Management UI

A web UI, in Ukrainian, for the NocoDB CRM base `pbje4jyruzt4csb`. It shows Quotes,
Opportunities, Products, Companies, Contacts and Activity, and lets you create and edit
orders (Quotes). Nothing can be deleted. The published artifact is view-only.

## Run

Requires Node.js 22.15+ (no npm dependencies).

1. Copy `.env.example` to `.env` and put your NocoDB API token into `NOCODB_TOKEN`.
   `.env` is git-ignored; never commit it.
2. Start the server:

   ```bash
   npm start
   ```

3. Open http://127.0.0.1:5180.

`npm start` runs `node --use-system-ca server.js`. The flag makes Node trust the operating
system's certificate store. Without it, HTTPS calls to NocoDB fail with
`UNABLE_TO_VERIFY_LEAF_SIGNATURE` on machines where antivirus software or a corporate proxy
re-signs HTTPS traffic.

## Claude Artifact (snapshot)

The same UI can be published as a Claude Artifact. Artifact pages can't call external
hosts, so this version embeds a **snapshot** of the data and never contacts NocoDB.
Build it with:

```bash
npm run build:artifact
```

That command writes `dist/oblik-zamovlen.html` (git-ignored, because it contains the
data), which is then published as the artifact. Only the fields the UI displays are
included in the snapshot. Anyone who can open the artifact can read that data.

## Configuration (`.env`)

| Variable         | Required | Default                  |
|------------------|----------|--------------------------|
| `NOCODB_TOKEN`   | yes      | —                        |
| `NOCODB_WRITE_TOKEN` | for editing | `NOCODB_TOKEN`      |
| `NOCODB_URL`     | no       | `https://app.nocodb.com` |
| `NOCODB_BASE_ID` | no       | `pbje4jyruzt4csb`        |
| `PORT` / `HOST`  | no       | `5180` / `127.0.0.1`     |

## Payment check

Orders waiting for payment ("Очікує оплати") get a **Перевірити оплату** button, in the
list and on the order page. It calls `GET /api/quotes/:id/payment`. The server reads the
quote from NocoDB and reads the requests received by the webhook.site URL in the order's
`Quote_Webhook` field, using the order number (`Quote_ID`) as the key. A payment arrives as
query parameters, form fields or a JSON body, in either format: `orderNumber`, `amount`,
`date`, `paymentConfirmed`; or `order_number`, `payment_amount`, `payment_method`, `payer`
(here the notice itself counts as a confirmation, unless a `status` field says otherwise).
The result is one of:

- "Оплата замовлення знайдена!": a confirmed payment with the same amount as the order.
- "Оплату знайдено, але сума не збігається": a confirmed payment with a different amount.
- "На жаль, оплата не знайдена": no confirmed payment with this order number.
- "Не вказано веб-хук": the order's `Quote_Webhook` is empty.
- "Веб-хук не підтримується": `Quote_Webhook` is not a webhook.site address.
- "Не вдалося перевірити": webhook.site or NocoDB couldn't be read (the message says why).

The full message also appears in a notification at the bottom of the page. The check only
reads data: the order's status in NocoDB is not changed. Only webhook.site addresses are
read, so the server never fetches arbitrary URLs. The button is not shown in the Claude
Artifact, which can't reach external sites.

## Creating and editing orders

The orders list has a **Нове замовлення** button, and each order page has **Редагувати**.
The form covers the order number, date, amount, payment status, company, contact, lead,
author, webhook URL (`Quote_Webhook`), notes and products. The **Підставити в суму** link fills the amount from the
selected products' prices. A new order gets a random 8-character number and the status
"Очікує оплати".

- `POST /api/quotes` creates an order, `PATCH /api/quotes/:id` updates one. The server
  accepts only the fields above (never `Shipment_Status`) and checks
  their values (the webhook must be an http(s) URL). `Quote_Webhook` is never put into
  the artifact snapshot. Products are linked and unlinked through the NocoDB links API.
- An edit is saved only if the order hasn't changed in NocoDB since the form was opened
  (`expected: { UpdatedAt }`); otherwise the UI asks you to reload.
- Writes need a NocoDB token with write rights (`dataInsert`, `dataUpdate`, link
  changes). Put it into `NOCODB_WRITE_TOKEN`; reads keep using `NOCODB_TOKEN`.
- Writes are accepted only from the app's own page (same `Origin`, JSON body).

## How it works

- `server.js` serves `public/` and exposes `GET /api/records/:entity`. It pages through
  NocoDB (100 rows per request) and caches each table for 5 minutes. The **Оновити**
  button forces a reload.
- The token stays on the server. The browser never receives it.
- **No deletes:** apart from creating and editing orders, the server rejects every method
  except GET/HEAD with `405`. It only reads from webhook.site.
- NocoDB Cloud allows 5 requests/second per user and blocks for 30 s on a 429. The
  server sends requests one at a time, about 2 per second, and pauses the whole queue
  on a 429. A cold start takes roughly 10–15 s.
- Relations are resolved in the browser. Real link fields are used where they exist.
  Text code references (e.g. `Opportunities.Company`) are matched by code; 10-digit
  rounded float IDs count as a match. A reference that can't be matched is shown with a
  dashed underline.
