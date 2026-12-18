# NocoDB — навчальна CRM база `bab_crm_v0625`

Навчальна (учбова) база: масові зміни даних дозволені, якщо користувач про них просить.

- MCP сервер: `nocodb-bab-crm` (див. `.mcp.json`), endpoint `https://app.nocodb.com/mcp/nc2qypis9lg5jw50`
- Base ID: `pbje4jyruzt4csb`, workspace `w1ql3ty1`
- Автори в даних замасковані: `den****kiy@gmail.com`, `il***yi@gmail.com`

## Таблиці та поля

Типи зв'язків: `mo` = many-to-one (одне значення), `om` = one-to-many (зворотний бік), `mm` = many-to-many, `oo` = one-to-one.

### Quotes (`m3dyeoquca1l9b3`) — «Замовлення»
- Quote_ID, Notes, Author: SingleLineText
- Amount: Decimal
- Date/Time: Date
- Payment_Status: SingleSelect (`c2nhtw47ymucszt`), без значення за замовчуванням; варіанти «Waiting for payment» / «Paid» / «Canceled». В інтерфейсі: «Очікує оплати» / «Оплачено» / «Скасовано». Станом на 2026-12-18: 527 Paid, 13 Waiting for payment (Id 3, 6, 7, 9–18). Id 1 оплачено за веб-хуком 2026-12-14; Id 2, 4, 5, 8, 19, 20 — за оплатами з веб-хука 5f1810d4 (2026-12-18), Shipment_Status у них лишився Processing
- Shipment_Status: SingleSelect (`c7jufh5n5qm415v`), додано 2026-12-10, без значення за замовчуванням; варіанти «Processing» (обробляється) / «Shipping» (доставляється) / «Shipped» (доставлено) / «Canceled» (скасовано). Станом на 2026-12-14: 521 Shipped, 19 Processing (Id 2–20, неоплачені)
- Quote_Webhook: URL (`cua4ii7xp5gexvu`) — адреса веб-хука для замовлення. Станом на 2026-12-14 заповнено в Id 1–21, усі з однією адресою webhook.site (04653226-…)
- Opportunity → Opportunities [mo] (`cxtmefpoonkw4kl`)
- Company → Companies [mo] (`cm2uejehlgx6d0p`)
- Contact → Contacts [mo] (`c858wri1e28m9ms`)
- **Products → Products [mm] (`cd6s62ka0jmbaj4`)** — квота може мати кілька товарів

### Products (`mr6oh68zooj8s3t`)
- Product_ID, Customer ID, Name, Description, Image: SingleLineText
- Category: MultiSelect (варіанти: Напої, Обладнання, Інше, Продукти харчування, Витратні матеріали, Аксесуари, Запчастини, Пакування, Засоби для чищення, Послуги, а також дубль «Аксессуари»)
- Price: Decimal (станом на 2026-12-12; раніше був текстом)
- **Quotes → Quotes [mm] (`cjmg5wa080l7m3t`)** — зворотний бік many-to-many
- Opportunity → Opportunities [mo] (`ctubf5qzynob104`) — зворотний бік Opportunities.Product

### Opportunities (`mx1mt4x1hoi2fkm`)
- Opportunity_ID, Company, Description, Stage, Owner: SingleLineText (Company досі просто текст)
- Amount: Decimal
- Quotes → Quotes [om] (`c6u95cnt9omvw6o`)
- Contact → Contacts [oo] (`cej0bzjw7tyaqyn`) — один контакт на угоду, і контакт може бути лише в одній угоді
- Product → Products [om] (`cv6if7itcf4kn8z`) — угода має кілька товарів, але кожен товар може бути лише в одній угоді
- Станом на 2026-11-26: Amount = сума пов'язаних квот, Stage «Closed Won» для угод із замовленнями. Після перерахунку сум квот Id 2–20 (2026-12-14) Amount угод уже не збігається з сумою квот (не перераховували на прохання користувача)

### Companies (`mverd6x9bht6j4s`)
- Company_ID, Name, URL, Logo, Address: SingleLineText
- Quotes → Quotes [om] (`c3n5h701e13vy5e`)
- Activities → Activity [om] (`cqiky8rt5xo0ii7`)
- Contacts → Contacts [om] (`chaecwospccwp5d`)

### Contacts (`m8p3qzcy661rnh9`)
- Contact_ID, First Name, Last Name, Title, Email, Phone, Status: SingleLineText
- Company → Companies [mo] (`cltawntfjjens4v`) — компанія, де працює контакт
- Quotes → Quotes [om] (`cn9r3f58bbddvym`)
- Activities → Activity [om] (`cib2u2d584o5mb3`)
- Opportunity → Opportunities [oo] (`cbjf0wl0y6fysr1`) — зворотний бік Opportunities.Contact

### Activity (`mm57w7v7zqqft4c`)
- Activity_ID, Type, Date/Time, Author: SingleLineText
- Contact → Contacts [mo] (`cmkiciud6om50xj`)
- Company → Companies [mo] (`c60gu2xjkkk1me1`)

## Резервні копії
- `backups/` — повні копії записів, видалених через API (JSON), з датою в назві файлу. Перед масовим видаленням зберігати сюди копію, бо тимчасова папка сесії не зберігається.

## Особливості API
- MCP-токен має право `deleteRecords` (до 100 записів за виклик). Видалене потрапляє в кошик NocoDB (`listTrash` / `restoreFromTrash`, категорія `trash` у `listTools`).
- `queryRecords`: гортати сторінки за полем `next` у відповіді, а не за розміром сторінки (сервер віддає менше, ніж `pageSize`). Offset ≥ 500 без фільтра дає помилку, тому для великих таблиць краще фільтрувати.
- `updateRecords` не дозволяє в одному запиті прив'язати кілька записів до того самого зв'язаного запису («Cannot link to same id on same request»). Масове прив'язування до одного запису робити через `linkRecords` з протилежного боку (зворотне поле `om`/`mm`), до 100 посилань за раз.
