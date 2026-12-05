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
 * Proměnné (nejsou tajné): ALLOWED_ORIGINS, AVATAR_URL, ANNOUNCE_CHANNEL_ID (ID kanálu pro oznámení)
 *
 * 3) Oznámení a soukromé zprávy (jen Captain a výš): GET /members, POST /announce, POST /dm.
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

// Hodnosti Captain a výš smí posílat oznámení a soukromé zprávy
const COMMAND_RE = /^(captain|colonel|lieutenant colonel|assistant commissioner|deputy commissioner|commissioner|commisioner)\b/i;
const MAX_DM_RECIPIENTS = 20;   // limit Cloudflare: 50 podpožadavků na jedno volání (1 + 2 na příjemce)
const MAX_MESSAGE_CHARS = 1800;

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
    let isCommand = false;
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
                isCommand = mine.some(r => COMMAND_RE.test(r.name.replace(/[-=*|]/g, '').trim()));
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
        u: name, r: rank, a: isOfficer ? 1 : 0, c: isCommand ? 1 : 0, av: avatar, id: member.user && member.user.id,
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
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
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

/* ---------- Oznámení a soukromé zprávy (jen Captain a výš) ---------- */
const json = (status, origin, obj) => new Response(JSON.stringify(obj), { status, headers: { ...(origin ? cors(origin) : {}), 'Content-Type': 'application/json' } });
const botHeaders = (env) => ({ Authorization: `Bot ${env.BOT_TOKEN}`, 'Content-Type': 'application/json' });

function officialEmbed(kind, text, who, env) {
    const logo = httpsUrl(env.AVATAR_URL) || `${SITE_URL}/logo.png`;
    const dm = kind === 'dm';
    const no = (dm ? 'SASP-PZ-' : 'SASP-OZN-') + Math.floor(100000 + Math.random() * 900000);
    return {
        author: { name: 'SAN ANDREAS STATE POLICE', icon_url: logo },
        title: dm ? 'SOUKROMÁ ZPRÁVA' : 'OZNÁMENÍ',
        description: '**State Police**\n\n' + text,
        color: 0x1e3a8a,
        thumbnail: { url: logo },
        fields: [
            { name: 'Odesílatel', value: `${String(who.u).slice(0, 60)} (${String(who.r).slice(0, 40)})`, inline: true },
            { name: 'Číslo dokumentu', value: no, inline: true },
        ],
        footer: { text: 'Oficiální sdělení  •  Pouze pro služební použití', icon_url: logo },
        timestamp: new Date().toISOString(),
    };
}

async function listOfficers(env) {
    const out = [];
    let after = '0';
    for (let i = 0; i < 5; i++) {
        const r = await fetch(`https://discord.com/api/guilds/${GUILD_ID}/members?limit=1000&after=${after}`, { headers: botHeaders(env) });
        if (!r.ok) throw new Error('members ' + r.status);
        const page = await r.json();
        for (const m of page) {
            if (!m.user || m.user.bot || !Array.isArray(m.roles) || !m.roles.includes(REQUIRED_ROLE_ID)) continue;
            out.push({ id: m.user.id, name: m.nick || m.user.global_name || m.user.username,
                av: m.user.avatar ? `https://cdn.discordapp.com/avatars/${m.user.id}/${m.user.avatar}.png?size=64` : '' });
        }
        if (page.length < 1000) break;
        after = page[page.length - 1].user.id;
    }
    return out.sort((a, b) => a.name.localeCompare(b.name, 'cs'));
}

async function handleMessaging(request, url, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
    const originOk = allowed.includes(origin);
    if (request.method === 'OPTIONS') return originOk ? reply(204, origin) : reply(403, null);
    if (!originOk) return reply(403, null, 'Forbidden');
    if (!env.BOT_TOKEN) return json(500, origin, { error: 'not_configured' });

    const path = url.pathname;
    const wantsGet = path === '/members';
    if ((wantsGet && request.method !== 'GET') || (!wantsGet && request.method !== 'POST')) return reply(405, origin);

    const header = request.headers.get('Authorization') || '';
    const who = await verifyToken(header.replace(/^Bearer\s+/i, ''), env.SESSION_SECRET);
    if (!who) return json(401, origin, { error: 'unauthorized' });
    if (who.a !== 1 || who.c !== 1) return json(403, origin, { error: 'forbidden' });

    if (env.RATE_LIMITER) {
        const { success } = await env.RATE_LIMITER.limit({ key: String(who.id) + ':msg' });
        if (!success) return json(429, origin, { error: 'rate_limited' });
    }

    if (path === '/members') {
        try { return json(200, origin, { members: await listOfficers(env) }); }
        catch (_) { return json(502, origin, { error: 'members_failed' }); }
    }

    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) return json(413, origin, { error: 'too_large' });
    let body;
    try { body = JSON.parse(raw); } catch (_) { return json(400, origin, { error: 'bad_json' }); }
    const text = typeof body.text === 'string' ? body.text.trim().slice(0, MAX_MESSAGE_CHARS) : '';
    if (!text) return json(400, origin, { error: 'empty' });

    if (path === '/announce') {
        const channel = env.ANNOUNCE_CHANNEL_ID;
        if (!channel || !/^\d+$/.test(channel)) return json(500, origin, { error: 'no_channel' });
        const r = await fetch(`https://discord.com/api/channels/${channel}/messages`, {
            method: 'POST', headers: botHeaders(env),
            body: JSON.stringify({ content: '@everyone', allowed_mentions: { parse: ['everyone'] }, embeds: [officialEmbed('announce', text, who, env)] }),
        });
        return r.ok ? json(200, origin, { ok: true }) : json(502, origin, { error: 'discord_' + r.status });
    }

    if (path === '/dm') {
        const ids = [...new Set(Array.isArray(body.userIds) ? body.userIds.map(String) : [])].filter(i => /^\d{5,25}$/.test(i));
        if (!ids.length) return json(400, origin, { error: 'no_recipients' });
        if (ids.length > MAX_DM_RECIPIENTS) return json(400, origin, { error: 'too_many', max: MAX_DM_RECIPIENTS });
        let officers;
        try { officers = await listOfficers(env); } catch (_) { return json(502, origin, { error: 'members_failed' }); }
        const byId = new Map(officers.map(o => [o.id, o]));
        const results = [];
        for (const id of ids) {
            const person = byId.get(id);
            if (!person) { results.push({ id, ok: false, error: 'not_member' }); continue; }   // jen členové SASP
            try {
                const ch = await fetch('https://discord.com/api/users/@me/channels', { method: 'POST', headers: botHeaders(env), body: JSON.stringify({ recipient_id: id }) });
                if (!ch.ok) { results.push({ id, name: person.name, ok: false, error: 'dm_channel' }); continue; }
                const dm = await ch.json();
                const r = await fetch(`https://discord.com/api/channels/${dm.id}/messages`, {
                    method: 'POST', headers: botHeaders(env),
                    body: JSON.stringify({ allowed_mentions: { parse: [] }, embeds: [officialEmbed('dm', text, who, env)] }),
                });
                results.push({ id, name: person.name, ok: r.ok, error: r.ok ? undefined : (r.status === 403 ? 'closed_dms' : 'discord_' + r.status) });
            } catch (_) { results.push({ id, name: person.name, ok: false, error: 'network' }); }
        }
        return json(200, origin, { results });
    }
    return reply(404, origin);
}

export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        if (url.pathname.startsWith('/submit/')) return handleSubmit(request, url, env);
        if (['/members', '/announce', '/dm'].includes(url.pathname)) return handleMessaging(request, url, env);
        if (url.pathname === '/' && request.method === 'GET') return handleLogin(url, env);
        return new Response('Not found', { status: 404 });
    },
};
