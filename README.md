# Material Rescue

**A bakery is 20 kg short of flour. Which supplier can save the afternoon delivery?**

At 08:00, Lan's bakery in Ho Chi Minh City has 80 kg of usable flour for a 100 kg batch. It needs the balance **before 11:00** to deliver 1,250 loaves by 16:00. About 250 loaves are at risk.

Material Rescue is a TypeScript procurement demo. A browser-based buyer compares quotes from three independent seller services. A person approves the reservation and the final purchase order (PO). The demo also shows what happens when the winning supplier's quality certificate fails at the last step.

[Run locally](#run-locally) · [Try both scenarios](#try-both-scenarios) · [How it works](#how-it-works) · [Tests](#tests)

![Buyer comparing three quotes for 20 kg of Grade A1 bread flour in the English demo](docs/screenshots/compare.png)

## Why the highest unit price wins

The buyer requires Grade A1 flour, a valid lot certificate, delivery before 11:00 and a price of at most 55,000 VND/kg. All times use Vietnam time (UTC+7).

| Seller | VND/kg | Minimum order | Arrival | Decision |
| --- | ---: | ---: | ---: | --- |
| A | 48,000 | 20 kg | 14:00 | Misses the deadline |
| B | 50,000 | 50 kg | 10:00 | Requires approval for 30 kg extra |
| **C** | **54,000** | **20 kg** | **10:30** | **Meets the deadline with the exact quantity** |

Buying 20 kg from C costs **1,080,000 VND**. Meeting B's minimum would cost 2,500,000 VND. Choosing C saves **1,420,000 VND** on this order.

## Run locally

Use Node.js and npm. The commands below were tested with Node.js 26.15.0 and npm 11.21.3. Both scenarios work without an API key.

From the repository root, install the locked dependencies and build the browser and server code.

```sh
npm ci
npm run build
```

Start each service in a **separate terminal** from the same directory. Leave all four running.

| Service | Command | Local port |
| --- | --- | ---: |
| Seller A | `npm run start:seller-a` | 4001 |
| Seller B | `npm run start:seller-b` | 4002 |
| Seller C | `npm run start:seller-c` | 4003 |
| Buyer | `npm run start:buyer` | 3000 |

Open the Buyer in [English](http://127.0.0.1:3000/?lang=en&session=demo-1-morning) or [Vietnamese](http://127.0.0.1:3000/?lang=vi&session=demo-1-morning). The links in this README point to your local machine.

## Try both scenarios

### 1. [Confirm an order](http://127.0.0.1:3000/?lang=en&session=demo-1-morning)

1. Select **Find supply**, then **Allow** to connect to the sellers.
2. Choose **Reserve 20 kg** on Seller C. Review the quote and select **Reserve**.
3. Open **Check inventory at Seller C**. Available stock falls from 60 to 40 kg during the five-minute hold.
4. Return to the Buyer. Check the lot, quantity, price and arrival time, then select **Confirm simulated PO**.
5. Check **Activity log** and the Seller C tab. There should be one PO and 40 kg remaining. Confirmation does not deduct inventory a second time.

### 2. [Trigger a certificate failure](http://127.0.0.1:3000/?lang=en&session=demo-2-coa-fail)

Repeat the same steps in this separate session. The quote and hold succeed. At confirmation, Seller C rejects the lot's certificate of analysis (COA), releases the reservation and restores stock to **60 kg**. No PO is created. Buying 50 kg from B requires a new decision.

![Certificate failure with inventory restored from 40 to 60 kg and no purchase order created](docs/screenshots/rollback.png)

**Replaying the demo** — Choose **New run** within the desired scenario for fresh inventory. Open seller pages from the Buyer to carry over the session ID and language. Switch between EN and VI without restarting the transaction.

## How it works

- **Buyer** — The browser loads the agent runtime, requests permission, sends quote requests and applies [purchasing rules](src/buyer/rules.ts). The buyer reviews the final terms before confirmation.
- **Sellers** — Three Node.js processes run the [same seller code](src/seller/server.ts). Each owns its [inventory, holds, expiry and orders](src/seller/store.ts) in memory, isolated by session.
- **Shared contracts** — [TypeScript types and runtime parsers](src/shared/contracts.ts) define the messages exchanged between origins. The [build step](src/build/split-fixtures.ts) splits the simulated data by role.
- **Optional Otari integration** — The Buyer server reads `OTARI_API_KEY` from its environment or a local, untracked `.env` file. Without a key, the demo uses structured quotes and deterministic ranking in **FALLBACK** mode. Both screenshots show local fallback runs.

### Prototype limits

All inventory, certificates and orders are simulated. Restarting a seller clears its in-memory sessions. The browser keeps a local session summary without the reservation token. If a response is lost, the Buyer checks the seller's status. A reservation can remain unresolved after a reload or a server restart. Use a fresh session for a new demo.

Run the four services locally. The seller pages include controls for simulated failures and inventory resets. Publishing the source does not require deploying these services or sharing an Otari key.

## Tests

```sh
npm run typecheck
npm test
```

The [automated tests](tests/) exercise ranking, price and deadline boundaries, session isolation, duplicate requests, hold expiry, certificate rollback and proxy controls. The [regression suite](tests/r01-r09-regression.test.ts) also checks peer permissions, tool execution, stale quotes and recovery after lost responses. Live model verification and public deployment checks are separate.

## Source and attribution

The [simulated inputs](specs/fixtures.json), [message contracts](src/shared/contracts.ts) and [demo tests](tests/m4-demo.test.ts) document the scenario. The bundled browser runtime is based on [nsdeploy](https://github.com/cognizant-ai-lab/nsdeploy). Its [provenance](vendor/agentic-runtime/README.md) and [Apache 2.0 license](vendor/agentic-runtime/LICENSE.txt) are included.
