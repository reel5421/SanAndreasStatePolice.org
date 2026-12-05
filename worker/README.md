# Worker `sasp-auth` (přihlášení + proxy formulářů)

Jeden Cloudflare Worker dělá dvě věci:

1. **Přihlášení přes Discord** (`GET /?code=…`) – vydá **podepsaný token** (HMAC‑SHA256, platnost 12 h). Člen serveru s rolí SASP = příslušník (`a:1`, hodnost z rolí); kdokoli jiný = `Civilista` (`a:0`), vidí web, ale ne interní systém ani interní formuláře (403).
2. **Proxy formulářů** (`POST /submit/<patrol|booking|traffic|complaint>`) – webhook URL jsou jen v Cloudflare, ne v kódu webu.
   - patrol, booking, traffic vyžadují `Authorization: Bearer <token>`; stížnosti jsou veřejné.
   - povolené Originy (`ALLOWED_ORIGINS`), limit velikosti, whitelist polí embedu, bez `content`/pingů, jméno odesílatele se doplní z tokenu.

## Nasazení
1. Cloudflare → Workers → `sasp-auth` → Edit code → vlož `worker/index.js` → Deploy.
2. Settings → Variables and Secrets → přidej jako **Secret**:
   `CLIENT_SECRET`, `BOT_TOKEN`, `SESSION_SECRET` (náhodný řetězec, `openssl rand -hex 32`),
   `WEBHOOK_PATROL`, `WEBHOOK_BOOKING`, `WEBHOOK_TRAFFIC`, `WEBHOOK_COMPLAINT`.
3. Proměnné z `wrangler.toml` (`ALLOWED_ORIGINS`, `AVATAR_URL`) přidej jako obyčejné Variables (nebo nasaď přes `npx wrangler deploy`).
4. **Po úniku v chatu/kódu resetuj**: Client Secret (Developer Portal → OAuth2 → Reset Secret), Bot Token (Bot → Reset Token) a staré webhooky smaž a vytvoř nové.

## Limity
Statické stránky (SOP, roster…) jsou na GitHub Pages veřejné; chráněno je odesílání formulářů a vstup do intranetu na straně klienta.

## Oznámení a soukromé zprávy (Captain a výš)
Stránky `oznameni.html` a `soukroma-zprava.html` volají worker (`/announce`, `/members`, `/dm`) a ten píše přes bota.
- Proměnná **ANNOUNCE_CHANNEL_ID** (Text): ID kanálu pro oznámení (Discord → Vývojářský režim → pravý klik na kanál → Kopírovat ID kanálu).
- Bot musí být v kanálu a mít práva **Zobrazit kanál, Odesílat zprávy, Vkládat odkazy, Zmiňovat @everyone**.
- Developer Portal → Bot → **Server Members Intent** zapnout (kvůli seznamu příslušníků).
- Soukromé zprávy: nejvýše 20 příjemců najednou (limit Cloudflare 50 podpožadavků); doručí se jen těm, kdo mají povolené DM.
