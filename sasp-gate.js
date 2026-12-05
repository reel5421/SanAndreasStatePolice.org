/* Brána webu: vyžaduje přihlášení přes Discord a vykreslí odznak (jméno, hodnost, vstup do interního systému).
   Neobsahuje žádné tajné údaje. Token vydává Cloudflare Worker (viz worker/README.md). */
(function () {
    var q = new URLSearchParams(location.search);
    if (q.get("token")) {
        try { sessionStorage.setItem("sasp_token", q.get("token")); } catch (e) {}
        history.replaceState({}, document.title, location.pathname);
    }
    var s = SASP.session();
    if (!s) { try { sessionStorage.clear(); } catch (e) {} location.replace("login.html"); return; }

    var officer = s.a !== 0;              // starší tokeny (bez příznaku) vydával worker jen příslušníkům
    var st = document.createElement("style");
    st.textContent =
        ".sasp-user{display:flex;align-items:center;gap:10px;flex-wrap:wrap;justify-content:flex-end;font-size:.9rem}" +
        ".sasp-user .av{width:40px;height:40px;border-radius:50%;object-fit:cover;border:2px solid #c59b27;background:#1e293b}" +
        ".sasp-user .nm{color:#fff;font-weight:700}.sasp-user .rk{color:#e3bd4f;border:1px solid #c59b27;padding:2px 9px;border-radius:4px;font-weight:700;font-size:.8rem}" +
        ".sasp-user .rk.civ{color:#cbd5e1;border-color:#64748b}" +
        ".sasp-user a,.sasp-user button{font:inherit;font-weight:700;font-size:.82rem;cursor:pointer;border-radius:5px;padding:5px 11px;text-decoration:none}" +
        ".sasp-user .go{background:#1e3a8a;color:#fff;border:1px solid #3b82f6}" +
        ".sasp-user .out{background:transparent;color:#f87171;border:1px solid #b91c1c}" +
        ".sasp-deny{position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:9999;max-width:92vw;background:#450a0a;color:#fecaca;border:1px solid #dc2626;border-radius:8px;padding:12px 18px;font:600 .95rem sans-serif;box-shadow:0 8px 30px rgba(0,0,0,.5)}";
    document.head.appendChild(st);

    function deny(msg) {
        var d = document.createElement("div");
        d.className = "sasp-deny";
        d.textContent = msg || "⛔ Interní systém je určen pouze pro členy San Andreas State Police.";
        document.body.appendChild(d);
        setTimeout(function () { d.remove(); }, 6000);
    }

    document.addEventListener("DOMContentLoaded", function () {
        var nav = document.querySelector("nav a[href='login.html']");
        if (nav) nav.remove();

        var box = document.querySelector("header > div:last-child");
        if (box) {
            var u = document.createElement("div");
            u.className = "sasp-user";
            var nm = document.createElement("span"); nm.className = "nm"; nm.textContent = s.u;
            var av = null;
            if (s.av && /^https:\/\/cdn\.discordapp\.com\//.test(s.av)) {
                av = document.createElement("img"); av.className = "av"; av.src = s.av; av.alt = ""; av.referrerPolicy = "no-referrer";
            } else {
                av = document.createElement("span"); av.className = "av"; av.textContent = (s.u || "?").trim().charAt(0).toUpperCase();
                av.style.cssText = "display:flex;align-items:center;justify-content:center;color:#fff;font-weight:800;font-size:1.1rem";
            }
            var rk = document.createElement("span"); rk.className = "rk" + (officer ? "" : " civ"); rk.textContent = officer ? s.r : "Civilista";
            var go = document.createElement("a"); go.className = "go"; go.textContent = "🔒 Interní systém"; go.href = "interni.html";
            var onInterni = /interni\.html$/.test(location.pathname);
            if (!officer) go.addEventListener("click", function (e) { e.preventDefault(); deny(); });
            var out = document.createElement("button"); out.className = "out"; out.textContent = "Odhlásit";
            out.addEventListener("click", function () { SASP.logout(); });
            [av, nm, rk, onInterni ? null : go, out].forEach(function (x) { if (x) u.appendChild(x); });
            box.innerHTML = "";                 // původní 911 / NONSTOP blok nahrazen profilem
            box.style.justifyContent = "flex-end";
            box.appendChild(u);
        }
        if (q.get("denied")) { deny(q.get("denied") === "command" ? "⛔ Tuto funkci mohou používat pouze hodnosti Captain a výše." : null); history.replaceState({}, document.title, location.pathname); }
    });
})();
