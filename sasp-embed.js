/* SASP — společné pomocné funkce pro oficiální Discord zprávy z formulářů */
(function () {
    var LOGO = "https://raw.githubusercontent.com/reel5421/SanAndreasStatePolice.org/main/logo.png";
    var p2 = function (n) { return String(n).padStart(2, '0'); };

    window.SASP = {
        // ---- Relace (podepsaný token z Workeru; platnost 12 h) ----
        token: function () { try { return sessionStorage.getItem("sasp_token") || ""; } catch (e) { return ""; } },
        session: function () {
            var t = SASP.token(); if (!t) return null;
            try {
                var p = t.split(".")[0].replace(/-/g, "+").replace(/_/g, "/");
                while (p.length % 4) p += "=";
                var d = JSON.parse(decodeURIComponent(escape(atob(p))));
                if (!d.exp || d.exp * 1000 < Date.now()) return null;
                return d;
            } catch (e) { return null; }
        },
        logout: function () { try { sessionStorage.clear(); } catch (e) {} location.href = "login.html"; },
        requireLogin: function () { var s = SASP.session(); if (!s) SASP.logout(); return s; },
        requireOfficer: function () {
            var s = SASP.requireLogin();
            if (s && s.a === 0) { location.replace("index.html?denied=1"); return null; }
            return s;
        },
        requireCommand: function () {
            var s = SASP.requireLogin();
            if (s && s.c !== 1) { location.replace("interni.html?denied=command"); return null; }
            return s;
        },
        authHeaders: function () {
            return { "Content-Type": "application/json", "Authorization": "Bearer " + SASP.token() };
        },
        check401: function (res) { if (res && res.status === 401) SASP.logout(); },

        logo: LOGO,
        NAVY: 0x1E3A8A,
        RED: 0xB42318,

        // Číslo záznamu, např. SASP-BK-20261203-4821
        docNo: function (code) {
            var d = new Date();
            var rnd = Math.floor(Math.random() * 9000) + 1000;
            return "SASP-" + code + "-" + d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate()) + "-" + rnd;
        },

        // Ořez textu na limit Discordu (pole max. 1024 znaků) a náhrada prázdných hodnot
        cut: function (v, max) {
            max = max || 1000;
            v = (v === undefined || v === null) ? "" : String(v).trim();
            if (!v) return "—";
            return v.length > max ? v.slice(0, max - 1) + "…" : v;
        },

        stamp: function () {
            var d = new Date();
            return d.toLocaleDateString('cs-CZ', { day: '2-digit', month: '2-digit', year: 'numeric' }) +
                   " " + p2(d.getHours()) + ":" + p2(d.getMinutes());
        },

        // Sestaví oficiální embed: hlavička, číslo záznamu, sekce, patička
        embed: function (o) {
            var e = {
                author: { name: "STATE OF SAN ANDREAS  •  SAN ANDREAS STATE POLICE", icon_url: LOGO },
                title: o.title,
                description:
                    "**Číslo záznamu:** `" + o.no + "`\n" +
                    "**Formulář:** " + o.form + "\n" +
                    "**Vyhotoveno:** " + SASP.stamp() + "\n" +
                    "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━",
                color: o.color || SASP.NAVY,
                thumbnail: { url: LOGO },
                fields: o.fields,
                footer: { text: "SASP  •  Pouze pro služební použití — Official Use Only  •  " + o.no, icon_url: LOGO },
                timestamp: new Date().toISOString()
            };
            if (o.image) e.image = { url: o.image };
            return e;
        }
    };
})();
