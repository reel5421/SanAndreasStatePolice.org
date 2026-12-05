/**
 * SASP — Cloudflare Worker (sasp-auth): přihlášení přes Discord + bezpečné odesílání formulářů.
 *
 * 1) Přihlášení (GET /?code=...): ověří člena na Discord serveru a roli SASP, zjistí hodnost
 *    a vrátí na web PODEPSANOU propustku (token) platnou 12 hodin.
 * 2) Formuláře (POST /submit/<patrol|booking|traffic|complaint>): drží webhooky v tajných
 *    proměnných. Patrol, booking a traffic vyžadují platnou propustku; stížnost je veřejná.
 *
 * TAJNÉ ÚDAJE se nastavují v Cloudflare (Settings → Variables and Secrets → Secret), NIKDY v kódu:
 *   CLIENT_SECRET, BOT_TOKEN, SESSION_SECRET (náhodný řetězec, např. `openssl rand -hex 32`),
 *   WEBHOOK_PATROL, WEBHOOK_BOOKING, WEBHOOK_TRAFFIC, WEBHOOK_COMPLAINT
 * Proměnné (nejsou tajné): ALLOWED_ORIGINS, AVATAR_URL
 */

// Veřejná nastavení (identifikátory, žádná tajemství)
const CLIENT_ID = "1570592874716856482";
const GUILD_ID = "1564266082527879359";
const REQUIRED_ROLE_ID = "1564266082565492761";
const WORKER_URL = "https://sasp-auth.ajvyk1976.workers.dev";
const SITE_URL = "https://reel5421.github.io/SanAndreasStatePolice.org";
const TOKEN_TTL_SECONDS = 12 * 60 * 60;

const FORMS = {
    patrol:    { secret: 'WEBHOOK_PATROL',    username: 'SASP Patrol Records',   auth: true },
    booking:   { secret: 'WEBHOOK_BOOKING',   username: 'SASP Booking System',   auth: true },
    traffic:   { secret: 'WEBHOOK_TRAFFIC',   username: 'SASP Traffic Records',  auth: true },
    complaint: { secret: 'WEBHOOK_COMPLAINT', username: 'SASP Internal Affairs', auth: false },
};

const MAX_BODY_BYTES = 30_000;
const MAX_EMBED_CHARS = 5800;

/* ---------- pomocné funkce: base64url + podpis ---------- */
const enc = new TextEncoder();
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64uToBytes = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));

async function hmacKey(secret, usage) {
    return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, usage);
}
async function signToken(payload, secret) {
    const body = b64u(enc.encode(JSON.stringify(payload)));
    const sig = await crypto.subtle.sign('HMAC', await hmacKey(secret, ['sign']), enc.encode(body));
    return body + '.' + b64u(sig);
}
/** Vrátí payload, pokud je podpis platný a propustka nevypršela, jinak null. */
async function verifyToken(token, secret) {
    try {
        if (!token || !secret) return null;
        const [body, sig] = token.split('.');
        if (!body || !sig) return null;
        const ok = await crypto.subtle.verify('HMAC', await hmacKey(secret, ['verify']), b64uToBytes(sig), enc.encode(body));
        if (!ok) return null;
        const payload = JSON.parse(new TextDecoder().decode(b64uToBytes(body)));
        if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
        return payload;
    } catch (_) { return null; }
}

/* ---------- přihlášení přes Discord ---------- */
async function handleLogin(url, env) {
    const fail = (code) => Response.redirect(`${SITE_URL}/login.html?error=${code}`, 302);
    const code = url.searchParams.get('code');
    if (!code) return fail('no_code');
    if (!env.CLIENT_SECRET || !env.SESSION_SECRET) return fail('server_config');

    let tokenData;
    try {
        const tokenRes = await fetch('https://discord.com/api/oauth2/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                client_id: CLIENT_ID,
                client_secret: env.CLIENT_SECRET,
                grant_type: 'authorization_code',
                code,
                redirect_uri: WORKER_URL,
            }),
        });
        tokenData = await tokenRes.json();
    } catch (_) { return fail('auth_failed'); }
    if (!tokenData || !tokenData.access_token) return fail('auth_failed');

    // Člen serveru? Jinak je to civilista (přihlášený přes Discord, ale bez přístupu do interního systému).
    let member = null;
    const memberRes = await fetch(`https://discord.com/api/users/@me/guilds/${GUILD_ID}/member`, {
        headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
    if (memberRes.ok) member = await memberRes.json();

    if (!member) {
        const meRes = await fetch('https://discord.com/api/users/@me', {
            headers: { Authorization: `Bearer ${tokenData.access_token}` },
        });
        if (!meRes.ok) return fail('auth_failed');
        const me = await meRes.json();
        member = { roles: [], user: me };
    }

    const isOfficer = Array.isArray(member.roles) && member.roles.includes(REQUIRED_ROLE_ID);

    // Nejvyšší hodnost podle rolí na serveru (přes bota) – jen pro příslušníky
    let rank = 'Civilista';
    if (isOfficer) {
        rank = 'Příslušník SASP';
        try {
            const rolesRes = await fetch(`https://discord.com/api/guilds/${GUILD_ID}/roles`, {
                headers: { Authorization: `Bot ${env.BOT_TOKEN}` },
            });
            if (rolesRes.ok) {
                const all = await rolesRes.json();
                const mine = all
                    .filter(r => member.roles.includes(r.id) && r.id !== REQUIRED_ROLE_ID && r.name !== '@everyone')
                    .sort((a, b) => b.position - a.position);
                if (mine.length) rank = mine[0].name.replace(/[-=*|]/g, '').trim();
            }
        } catch (_) { /* zůstane výchozí hodnost */ }
    }

    const name = member.nick || (member.user && (member.user.global_name || member.user.username)) || 'Neznámý příslušník';
    // Profilovka z Discordu (serverová, jinak globální, jinak výchozí)
    const uid = member.user && member.user.id;
    let avatar = '';
    if (uid && member.avatar) avatar = `https://cdn.discordapp.com/guilds/${GUILD_ID}/users/${uid}/avatars/${member.avatar}.png?size=128`;
    else if (uid && member.user.avatar) avatar = `https://cdn.discordapp.com/avatars/${uid}/${member.user.avatar}.png?size=128`;
    else if (uid && /^\d+$/.test(uid)) avatar = `https://cdn.discordapp.com/embed/avatars/${Number((BigInt(uid) >> 22n) % 6n)}.png`;

    const token = await signToken({
        u: name, r: rank, a: isOfficer ? 1 : 0, av: avatar, id: member.user && member.user.id,
        exp: Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS,
    }, env.SESSION_SECRET);

    return Response.redirect(`${SITE_URL}/index.html?auth=ok&token=${encodeURIComponent(token)}`, 302);
}

/* ---------- formuláře: kontrola a odeslání na webhook ---------- */
const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : undefined);
const httpsUrl = (v) => (typeof v === 'string' && /^https:\/\/[^\s]{1,2000}$/.test(v) ? v : undefined);

function cleanEmbed(e) {
    if (!e || typeof e !== 'object') return null;
    const out = {};
    if (str(e.title, 256)) out.title = str(e.title, 256);
    if (str(e.description, 2000)) out.description = str(e.description, 2000);
    if (Number.isInteger(e.color) && e.color >= 0 && e.color <= 0xFFFFFF) out.color = e.color;
    if (typeof e.timestamp === 'string' && !Number.isNaN(Date.parse(e.timestamp))) out.timestamp = new Date(e.timestamp).toISOString();
    if (e.author && str(e.author.name, 256)) {
        out.author = { name: str(e.author.name, 256) };
        if (httpsUrl(e.author.icon_url)) out.author.icon_url = e.author.icon_url;
    }
    if (e.footer && str(e.footer.text, 1800)) {
        out.footer = { text: str(e.footer.text, 1800) };
        if (httpsUrl(e.footer.icon_url)) out.footer.icon_url = e.footer.icon_url;
    }
    if (e.thumbnail && httpsUrl(e.thumbnail.url)) out.thumbnail = { url: e.thumbnail.url };
    if (e.image && httpsUrl(e.image.url)) out.image = { url: e.image.url };
    if (Array.isArray(e.fields)) {
        out.fields = e.fields.slice(0, 25)
            .map(f => ({ name: str(f && f.name, 256), value: str(f && f.value, 1024), inline: !!(f && f.inline) }))
            .filter(f => f.name && f.value);
    }
    const size = (out.title || '').length + (out.description || '').length +
        (out.author ? out.author.name.length : 0) + (out.footer ? out.footer.text.length : 0) +
        (out.fields || []).reduce((n, f) => n + f.name.length + f.value.length, 0);
    if (size > MAX_EMBED_CHARS || !out.title || !out.fields || !out.fields.length) return null;
    return out;
}

function cors(origin) {
    return {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        'Access-Control-Max-Age': '86400',
        'Vary': 'Origin',
    };
}
const reply = (status, origin, text) => new Response(text || null, { status, headers: origin ? cors(origin) : {} });

async function handleSubmit(request, url, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
    const originOk = allowed.includes(origin);

    if (request.method === 'OPTIONS') return originOk ? reply(204, origin) : reply(403, null);

    const m = url.pathname.match(/^\/submit\/([a-z]+)$/);
    if (request.method !== 'POST' || !m || !FORMS[m[1]]) return reply(404, originOk ? origin : null);
    if (!originOk) return reply(403, null, 'Forbidden');

    const form = FORMS[m[1]];
    const target = env[form.secret];
    if (!target) return reply(500, origin, 'Not configured');

    // Přihlášený příslušník (jen u interních formulářů)
    let who = null;
    if (form.auth) {
        const header = request.headers.get('Authorization') || '';
        who = await verifyToken(header.replace(/^Bearer\s+/i, ''), env.SESSION_SECRET);
        if (!who) return reply(401, origin, 'Unauthorized');
        if (who.a !== 1) return reply(403, origin, 'Forbidden');
    }

    if (env.RATE_LIMITER) {
        const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
        const { success } = await env.RATE_LIMITER.limit({ key: ip + ':' + m[1] });
        if (!success) return reply(429, origin, 'Too many requests');
    }

    const len = Number(request.headers.get('Content-Length') || 0);
    if (len > MAX_BODY_BYTES) return reply(413, origin);
    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) return reply(413, origin);

    let body;
    try { body = JSON.parse(raw); } catch (_) { return reply(400, origin, 'Bad JSON'); }
    if (!body || !Array.isArray(body.embeds) || body.embeds.length !== 1) return reply(400, origin, 'Bad payload');

    const embed = cleanEmbed(body.embeds[0]);
    if (!embed) return reply(400, origin, 'Bad embed');

    // Ověřený odesílatel se zapíše do patičky. Z formuláře ho podvrhnout nejde.
    if (who) {
        const sender = `Odeslal: ${String(who.u).slice(0, 60)} (${String(who.r).slice(0, 40)})`;
        embed.footer = { text: ((embed.footer && embed.footer.text) ? embed.footer.text + '  •  ' : '') + sender, icon_url: embed.footer && embed.footer.icon_url };
        if (!embed.footer.icon_url) delete embed.footer.icon_url;
    }

    const payload = { username: form.username, allowed_mentions: { parse: [] }, embeds: [embed] };
    if (httpsUrl(env.AVATAR_URL)) payload.avatar_url = env.AVATAR_URL;

    let res;
    try {
        res = await fetch(target, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    } catch (_) { return reply(502, origin, 'Upstream error'); }
    return res.ok ? reply(204, origin) : reply(502, origin, 'Upstream error');
}

export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        if (url.pathname.startsWith('/submit/')) return handleSubmit(request, url, env);
        if (url.pathname === '/' && request.method === 'GET') return handleLogin(url, env);
        return new Response('Not found', { status: 404 });
    },
};
