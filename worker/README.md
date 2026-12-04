# SASP Forms Worker

Proxy mezi formuláři na webu a Discord webhooky. Skutečné webhook adresy jsou jen v Cloudflare (secrets), ne v kódu.

## Nasazení
1. V Cloudflare: **Workers & Pages → Create → Worker**, název `sasp-forms`, vložte obsah `index.js` a nasaďte
   (nebo z této složky: `npx wrangler deploy`).
2. **Settings → Variables and Secrets** přidejte jako *Secret* čtyři **nové** webhook adresy z Discordu:
   `WEBHOOK_PATROL`, `WEBHOOK_BOOKING`, `WEBHOOK_TRAFFIC`, `WEBHOOK_COMPLAINT`.
3. Zkontrolujte proměnnou `ALLOWED_ORIGINS` (adresa webu, bez lomítka na konci).
4. Do `config.js` v kořeni webu zapište adresu workeru (např. `https://sasp-forms.vase-jmeno.workers.dev`).

## Důležité: staré webhooky zrušte
Staré adresy zůstávají veřejně vidět v historii repozitáře. V Discordu je **smažte a vytvořte nové**
(Nastavení kanálu → Integrace → Webhooks) a nové dejte jen do Cloudflare secrets.

## Co worker hlídá
- přijímá jen `POST /submit/<patrol|booking|traffic|complaint>` z povolené adresy webu,
- omezuje velikost a tvar zprávy, zahazuje vše kromě embedu a ořezává délky,
- vypíná zmínky (`@everyone`, `@role`) a nastavuje pevné jméno odesílatele,
- omezuje četnost odesílání (5 za minutu na IP).

Poznámka: kontrola adresy webu chrání před cizími stránkami, ne před skriptem, který hlavičku podvrhne.
Proti zneužití pomáhá omezení četnosti a to, že zprávy jdou jen do interního kanálu.
