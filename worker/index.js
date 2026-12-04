/**
 * SASP — Cloudflare Worker: bezpečný proxy pro Discord webhooky z formulářů.
 *
 * Proč: webhook adresy nesmí být ve veřejném kódu stránek. Stránky volají jen tento worker,
 * který drží skutečné adresy v tajných proměnných (secrets) a před odesláním zprávu zkontroluje.
 *
 * Endpoint: POST /submit/<patrol|booking|traffic|complaint>
 *
 * Secrets (nastavují se v Cloudflare, nikdy v kódu):
 *   WEBHOOK_PATROL, WEBHOOK_BOOKING, WEBHOOK_TRAFFIC, WEBHOOK_COMPLAINT
 * Proměnné:
 *   ALLOWED_ORIGINS  např. "https://sanandreasstatepolice.org,https://www.sanandreasstatepolice.org"
 *   AVATAR_URL       (volitelné) URL loga pro odesílatele
 */

const FORMS = {
    patrol:    { secret: 'WEBHOOK_PATROL',    username: 'SASP Patrol Records' },
    booking:   { secret: 'WEBHOOK_BOOKING',   username: 'SASP Booking System' },
    traffic:   { secret: 'WEBHOOK_TRAFFIC',   username: 'SASP Traffic Records' },
    complaint: { secret: 'WEBHOOK_COMPLAINT', username: 'SASP Internal Affairs' },
};

const MAX_BODY_BYTES = 30_000;   // zprávy z formulářů jsou malé
const MAX_EMBED_CHARS = 5800;    // limit Discordu je 6000

const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : undefined);
const httpsUrl = (v) => (typeof v === 'string' && /^https:\/\/[^\s]{1,2000}$/.test(v) ? v : undefined);

/** Z příchozího embedu přepíše jen povolené vlastnosti a ořízne délky. Cokoli jiného zahodí. */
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
    if (e.footer && str(e.footer.text, 2048)) {
        out.footer = { text: str(e.footer.text, 2048) };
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
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Max-Age': '86400',
        'Vary': 'Origin',
    };
}

const reply = (status, origin, text) =>
    new Response(text || null, { status, headers: origin ? cors(origin) : {} });

export default {
    async fetch(request, env) {
        const url = new URL(request.url);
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

        // Rate limit (volitelné, viz wrangler.toml)
        if (env.RATE_LIMITER) {
            const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
            const { success } = await env.RATE_LIMITER.limit({ key: ip + ':' + m[1] });
            if (!success) return reply(429, origin, 'Too many requests');
        }

        // Velikost a tvar těla
        const len = Number(request.headers.get('Content-Length') || 0);
        if (len > MAX_BODY_BYTES) return reply(413, origin);
        const raw = await request.text();
        if (raw.length > MAX_BODY_BYTES) return reply(413, origin);

        let body;
        try { body = JSON.parse(raw); } catch (_) { return reply(400, origin, 'Bad JSON'); }
        if (!body || !Array.isArray(body.embeds) || body.embeds.length !== 1) return reply(400, origin, 'Bad payload');

        const embed = cleanEmbed(body.embeds[0]);
        if (!embed) return reply(400, origin, 'Bad embed');

        // Sestavujeme novou zprávu sami: žádný "content", žádné zmínky (@everyone), pevné jméno odesílatele.
        const payload = {
            username: form.username,
            allowed_mentions: { parse: [] },
            embeds: [embed],
        };
        if (httpsUrl(env.AVATAR_URL)) payload.avatar_url = env.AVATAR_URL;

        let res;
        try {
            res = await fetch(target, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
            });
        } catch (_) {
            return reply(502, origin, 'Upstream error');
        }
        return res.ok ? reply(204, origin) : reply(502, origin, 'Upstream error');
    },
};
