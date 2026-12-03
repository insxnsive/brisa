/* Live, clickable copy of the Brisa client for the website.
   Layout comes from the app's XAML (MainWindow, SettingsView, RouteView, AccountView, AdvancedView,
   NotificationsPopover), colours from Services/SettingsStore.cs, strings from Strings*.resx, all at
   the 125% Windows scale of the reference screenshots (XAML value x1.25 on a 557 x 628 stage that
   is then scaled to fit). Motion follows the app: 170 ms cubic ease-out fades (StatusMotion), a
   140 ms ease-in exit, a 170 ms fade plus 8 px slide for pages (PageTransition), a 1.1 s ring
   spin, sliding route and filter indicators. The connect flow walks the backend's real stage order
   and texts. Nothing here touches a network, an account or a file. */
(function () {
  var STR = {
    "pt-BR": {
      disconnected: "Desconectado", connecting: "Conectando…", connected: "Conectado", disconnecting: "Desconectando…", optimizing: "Otimizando a rota…",
      route: "Rota", automatic: "Automático", connect: "Conectar", disconnect: "Desconectar",
      confirm: "Tem certeza? O Brisa vai reiniciar o Discord",
      lockedRoute: "Desconecte para trocar a rota",
      stage: {
        prepare: "Preparando sua rota de VPN…", closeDiscord: "Fechando a sessão antiga do Discord…",
        tunnel: "Iniciando e estabilizando o túnel…", reopen: "Reabrindo o Discord…",
        verify: "Verificando a rota do Discord…", restore: "Restaurando a conexão normal…",
        optimize: "Escolhendo a melhor rota para a sua seleção…"
      },
      connectedFor: "Tempo conectado", totalTraffic: "Tráfego total", protocol: "Protocolo", discordTraffic: "Tráfego do Discord",
      settings: "Configurações", theme: "Tema", system: "Sistema", light: "Claro", dark: "Escuro",
      general: "Geral", startup: "Iniciar com o Windows", onLaunch: "Conectar ao abrir o Brisa",
      details: "Mostrar detalhes da conexão", language: "Idioma",
      tray: "Fechar a janela mantém o Brisa na bandeja. Use Sair no menu da bandeja para encerrar.",
      advanced: "Avançado", cancel: "Cancelar", save: "Salvar",
      bell: "Notificações", account: "Conta", back: "Voltar", decimal: ",",
      chooseRoute: "Escolher rota", routeHelper: "Escolha automaticamente ou selecione um país para otimizar dentro dele.",
      bestRoute: "Melhor rota", useRoute: "Usar rota",
      countries: { CA: "Canadá", DE: "Alemanha", JP: "Japão", NL: "Países Baixos", US: "Estados Unidos" },
      signInHelper: "Entre com sua conta Proton para conectar.", accountSubtitle: "Sua conta Proton.",
      newToProton: "Novo no Proton?", createFree: "Criar uma conta gratuita",
      username: "Usuário", password: "Senha", signIn: "Entrar", signOut: "Sair da conta", signedInAs: "Conta:",
      demoAccount: "Conta de demonstração",
      credHelper: "Credenciais e sessões ficam apenas na pasta de dados isolada do aplicativo nativo.",
      useConf: "Usar um arquivo .conf do WireGuard",
      advSubtitle: "Importe um perfil ou gere um log para enviar junto com um pedido de suporte.",
      importCfg: "Importar configuração", genLog: "Gerar log", noLog: "Nenhum log gerado ainda.",
      saveLog: "Salvar…", copyLog: "Copiar", logCopied: "Log copiado.",
      checkUpdates: "Verificar atualizações", updateIdle: "As atualizações são verificadas automaticamente.",
      updateChecking: "Verificando atualizações…", updateUpToDate: "O Brisa está atualizado.",
      markAll: "Marcar todas como lidas", filterAll: "Todas", filterUnread: "Não lidas", caughtUp: "Tudo em dia"
    },
    en: {
      disconnected: "Disconnected", connecting: "Connecting…", connected: "Connected", disconnecting: "Disconnecting…", optimizing: "Optimizing route…",
      route: "Route", automatic: "Automatic", connect: "Connect", disconnect: "Disconnect",
      confirm: "Are you sure? Brisa will restart Discord",
      lockedRoute: "Disconnect to change the route",
      stage: {
        prepare: "Preparing your VPN route…", closeDiscord: "Closing the old Discord session…",
        tunnel: "Starting and settling the tunnel…", reopen: "Reopening Discord…",
        verify: "Checking Discord’s route…", restore: "Restoring the normal connection…",
        optimize: "Choosing the best route for your selection…"
      },
      connectedFor: "Connected for", totalTraffic: "Total traffic", protocol: "Protocol", discordTraffic: "Discord traffic",
      settings: "Settings", theme: "Theme", system: "System", light: "Light", dark: "Dark",
      general: "General", startup: "Start with Windows", onLaunch: "Connect when Brisa opens",
      details: "Show connection details", language: "Language",
      tray: "Closing the window keeps Brisa running in the tray. Use Exit in the tray menu to quit.",
      advanced: "Advanced", cancel: "Cancel", save: "Save",
      bell: "Notifications", account: "Account", back: "Back", decimal: ".",
      chooseRoute: "Choose route", routeHelper: "Choose automatically, or select a country to optimize within that location.",
      bestRoute: "Best route", useRoute: "Use Route",
      countries: { CA: "Canada", DE: "Germany", JP: "Japan", NL: "Netherlands", US: "United States" },
      signInHelper: "Sign in with your Proton account to connect.", accountSubtitle: "Your Proton account.",
      newToProton: "New to Proton?", createFree: "Create a Free Account",
      username: "Username", password: "Password", signIn: "Sign In", signOut: "Sign Out", signedInAs: "Signed in as",
      demoAccount: "Demo account",
      credHelper: "Credentials and sessions are stored only in the native app’s isolated data folder.",
      useConf: "Use a WireGuard .conf file instead",
      advSubtitle: "Import a profile, or generate a log to send with a support report.",
      importCfg: "Import Configuration", genLog: "Generate Log", noLog: "No log generated yet.",
      saveLog: "Save…", copyLog: "Copy", logCopied: "Log copied.",
      checkUpdates: "Check for Updates", updateIdle: "Updates are checked automatically.",
      updateChecking: "Checking for updates…", updateUpToDate: "Brisa is up to date.",
      markAll: "Mark all read", filterAll: "All", filterUnread: "Unread", caughtUp: "All caught up"
    }
  };
  var LANGS = [["system", "Sistema", "System"], ["en", "English", "English"], ["pt-BR", "Português (Brasil)", "Português (Brasil)"]];
  /* RouteView.Offered, in the app's order. Latencies are example values, as in the app's own UI test backend. */
  var ROUTES = [["", 0], ["CA", 120], ["DE", 190], ["JP", 270], ["NL", 200], ["US", 130]];
  var VERSION = "1.0.4";
  /* backend.mjs stage order. Durations are a demo pace; the real stages take as long as they take. */
  var CONNECT_STAGES = [["prepare", 1100], ["closeDiscord", 1000], ["tunnel", 1500], ["reopen", 1100], ["verify", 900]];
  var DISCONNECT_STAGES = [["closeDiscord", 900], ["restore", 1200], ["reopen", 1000]];
  var CHART_SAMPLES = 60, MIN_SCALE = 64000, HEADROOM = 1.15;

  var ICON = {
    bell: '<svg viewBox="0 0 24 24"><path d="M6.5 16.5V11a5.5 5.5 0 0 1 11 0v5.5l1.5 1.5H5z"/><path d="M10 20.2a2.1 2.1 0 0 0 4 0"/></svg>',
    account: '<svg viewBox="0 0 24 24"><circle cx="12" cy="8" r="3.6"/><path d="M5.2 15.6c0-1 .8-1.6 1.8-1.6h10c1 0 1.8.6 1.8 1.6 0 2.8-3 4.6-6.8 4.6s-6.8-1.8-6.8-4.6z"/></svg>',
    gear: '<svg viewBox="0 0 24 24"><path d="M10.3 3.6h3.4l.5 2.3 1.6.9 2.2-.8 1.7 2.9-1.8 1.6v1.9l1.8 1.6-1.7 2.9-2.2-.8-1.6.9-.5 2.3h-3.4l-.5-2.3-1.6-.9-2.2.8-1.7-2.9 1.8-1.6v-1.9L4.3 8.9 6 6l2.2.8 1.6-.9z"/><circle cx="12" cy="12" r="2.8"/></svg>',
    unlock: '<svg viewBox="0 0 24 24"><rect x="6.2" y="10.6" width="11.6" height="9" rx="2"/><path d="M8.8 10.6V7.7a3.2 3.2 0 0 1 6.2-1.1"/><path d="M12 14.2v2"/></svg>',
    lock: '<svg viewBox="0 0 24 24"><rect x="6.2" y="10.6" width="11.6" height="9" rx="2"/><path d="M8.8 10.6V7.8a3.2 3.2 0 0 1 6.4 0v2.8"/></svg>',
    tick: '<svg viewBox="0 0 24 24"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>',
    chev: '<svg viewBox="0 0 24 24"><path d="m9.5 6.5 5.5 5.5-5.5 5.5"/></svg>',
    down: '<svg viewBox="0 0 24 24"><path d="m6.5 9.5 5.5 5.5 5.5-5.5"/></svg>',
    back: '<svg viewBox="0 0 24 24"><path d="M20 12H4.5M10.5 5.5 4 12l6.5 6.5"/></svg>',
    check: '<svg viewBox="0 0 24 24"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>',
    arrowDown: '<svg viewBox="0 0 24 24"><path d="M12 4v15m0 0-6-6m6 6 6-6"/></svg>',
    arrowUp: '<svg viewBox="0 0 24 24"><path d="M12 20V5m0 0-6 6m6-6 6 6"/></svg>',
    file: '<svg viewBox="0 0 24 24"><path d="M14 3.5H7.5a1.5 1.5 0 0 0-1.5 1.5v14a1.5 1.5 0 0 0 1.5 1.5h9a1.5 1.5 0 0 0 1.5-1.5V7.5z"/><path d="M14 3.5v4h4"/><circle cx="10" cy="15.5" r="2.2"/><path d="m11.6 17.1 1.6 1.6"/></svg>'
  };
  var REDUCED = window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches;
  var EASE_OUT = "cubic-bezier(.33,1,.68,1)", EASE_IN = "cubic-bezier(.32,0,.67,0)";

  function el(html) { var t = document.createElement("template"); t.innerHTML = html.trim(); return t.content.firstChild; }
  function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); }

  /* StatusMotion and PageTransition, ported. */
  function fadeIn(node, ms) {
    if (REDUCED || !node || !node.animate) return;
    node.animate([{ opacity: 0 }, { opacity: 1 }], { duration: ms || 170, easing: EASE_OUT });
  }
  function fadeOut(node, done) {
    if (REDUCED || !node.animate) { done(); return; }
    node.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 140, easing: EASE_IN }).onfinish = done;
  }
  function pageIn(node) {
    if (REDUCED || !node || !node.animate) return;
    node.animate([{ opacity: 0, transform: "translateX(10px)" }, { opacity: 1, transform: "none" }], { duration: 170, easing: EASE_OUT });
  }

  function mount(frame) {
    var pageLang = frame.dataset.lang || "pt-BR";
    var state = {
      view: frame.dataset.view || "home", from: null,
      prefs: { theme: "dark", startup: false, onLaunch: false, details: true, uiLang: pageLang },
      draft: null, open: false,
      phase: "disconnected", stageKey: null, run: 0, confirm: false,
      country: "", pick: 0, pinged: false,
      signedIn: false,
      log: null, notice: "", update: "idle",
      pop: false, filter: "all",
      since: 0, total: 0, down: [], up: [], rateDown: 0, rateUp: 0, tick: 0
    };
    var timers = [], ticker = null, refs = {};
    var stage = el('<div class="bx-stage" role="application"></div>');
    stage.setAttribute("aria-label", frame.getAttribute("aria-label") || "Brisa");
    frame.appendChild(stage);

    function langCode(p) { p = p || state.prefs; return p.uiLang === "system" ? pageLang : p.uiLang; }
    function s() { return STR[langCode()]; }
    function langName(code) {
      var row = LANGS.filter(function (r) { return r[0] === code; })[0];
      return langCode() === "en" ? row[2] : row[1];
    }
    function busy() { return state.phase === "connecting" || state.phase === "disconnecting" || state.phase === "optimizing"; }
    function later(fn, ms) { timers.push(setTimeout(fn, ms)); }

    function applyTheme() {
      var t = state.prefs.theme;
      var light = t === "light" || (t === "system" && window.matchMedia && matchMedia("(prefers-color-scheme: light)").matches);
      stage.classList.toggle("bx-light", light);
      frame.style.background = light ? "#f3f3f3" : "";
    }

    /* MetricsFormat.Size / Duration: three significant digits, m:ss below an hour. */
    function size(v) {
      var units = ["B", "KB", "MB", "GB"], u = 0;
      while (v >= 999.5 && u < units.length - 1) { v /= 1000; u++; }
      if (u === 0) return Math.round(v) + " B";
      var text = v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2);
      return text.replace(".", s().decimal) + " " + units[u];
    }
    function duration(ms) {
      var sec = Math.floor(ms / 1000), m = Math.floor(sec / 60), h = Math.floor(m / 60);
      var pad = function (n) { return (n < 10 ? "0" : "") + n; };
      return h >= 1 ? h + ":" + pad(m % 60) + ":" + pad(sec % 60) : m + ":" + pad(sec % 60);
    }

    /* ---------- home ---------- */
    function home() {
      var t = s();
      return '' +
        '<button class="bx-tool" style="left:30px" data-act="bell" title="' + t.bell + '" aria-label="' + t.bell + '" aria-expanded="' + state.pop + '">' + ICON.bell + '</button>' +
        '<button class="bx-tool" style="left:431px" data-act="account" title="' + t.account + '" aria-label="' + t.account + '">' + ICON.account + '</button>' +
        '<button class="bx-tool" style="left:481px" data-act="settings" title="' + t.settings + '" aria-label="' + t.settings + '">' + ICON.gear + '</button>' +
        '<div class="bx-page">' +
        '<div class="bx-card" style="left:30px;top:95px;width:497px;height:430px">' +
          '<div class="bx-block" data-ref="block">' +
            '<div class="bx-ring" data-ref="ring" hidden><svg viewBox="0 0 80 80"><circle cx="40" cy="40" r="38.75"/></svg></div>' +
            '<div class="bx-badge" data-ref="badge"></div>' +
            '<div class="bx-status" data-ref="status" role="status"></div>' +
            '<div class="bx-status bx-ghost" data-ref="ghost" aria-hidden="true" hidden></div>' +
            '<div class="bx-detail" data-ref="detail"></div>' +
          '</div>' +
          '<div class="bx-details" data-ref="panel" hidden>' +
            '<div class="bx-compact"><span class="bx-compact-badge">' + ICON.tick + '</span><span>' + t.connected + '</span></div>' +
            '<div class="bx-stats">' +
              '<div><span>' + t.connectedFor + '</span><b data-ref="dur">0:00</b></div>' +
              '<div><span>' + t.totalTraffic + '</span><b data-ref="tot">0 B</b></div>' +
              '<div><span>' + t.protocol + '</span><b>WireGuard (UDP)</b></div>' +
            '</div>' +
            '<div class="bx-traffic">' +
              '<div class="bx-traffic-head"><span class="bx-dim">' + t.discordTraffic + '</span>' +
                '<span class="bx-rates"><i class="bx-down">' + ICON.arrowDown + '</i><span data-ref="rd">0 B/s</span>' +
                '<i class="bx-up">' + ICON.arrowUp + '</i><span class="bx-dim" data-ref="ru">0 B/s</span></span></div>' +
              '<svg class="bx-chart" viewBox="0 0 415 70" preserveAspectRatio="none" aria-hidden="true">' +
                '<polygon data-ref="area" points=""/><polyline class="bx-line-down" data-ref="lineDown" points=""/><polyline class="bx-line-up" data-ref="lineUp" points=""/></svg>' +
            '</div>' +
          '</div>' +
          '<button class="bx-route" data-act="route" data-ref="route">' +
            '<span class="bx-route-label">' + t.route + '</span>' +
            '<span class="bx-route-value"><b>' + (state.country ? t.countries[state.country] : t.automatic) + '</b></span>' +
            '<span class="bx-route-chev" data-ref="chev">' + ICON.chev + '</span>' +
          '</button>' +
        '</div>' +
        '<button class="bx-btn bx-accent" style="left:30px;top:550px;width:497px;height:48px" data-act="primary" data-ref="primary"></button>' +
        '</div>' +
        (state.pop ? popover() : '');
    }

    var shown = { status: null, glyph: null, panel: false, label: null };
    function paintHome(animate) {
      if (state.view !== "home" || !refs.status) return;
      var t = s(), phase = state.phase, connected = phase === "connected";
      var status = t[phase];
      var visibleBlock = !refs.block.hidden;
      if (shown.status !== status) {
        refs.status.textContent = status;
        if (animate && visibleBlock && shown.status && !REDUCED && refs.ghost.animate) {
          refs.ghost.textContent = shown.status;
          refs.ghost.hidden = false;
          fadeIn(refs.status);
          refs.ghost.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 170, easing: EASE_OUT }).onfinish = function () { refs.ghost.hidden = true; };
        }
        shown.status = status;
      }
      var glyph = connected ? "tick" : "unlock";
      if (shown.glyph !== glyph) {
        refs.badge.innerHTML = ICON[glyph];
        refs.badge.classList.toggle("is-connected", connected);
        if (animate && visibleBlock && shown.glyph) fadeIn(refs.badge);
        shown.glyph = glyph;
      }
      refs.ring.hidden = !busy();
      refs.detail.textContent = state.stageKey ? t.stage[state.stageKey] : "";
      /* PrimaryLabel follows HasOwnedTunnel: still "Disconnect" while the tunnel is coming down. */
      var label = state.confirm ? t.confirm : (connected || phase === "disconnecting") ? t.disconnect : t.connect;
      if (shown.label !== label) {
        refs.primary.textContent = label;
        if (animate && state.confirm) fadeIn(refs.primary);
        shown.label = label;
      }
      refs.primary.disabled = busy();
      stage.querySelectorAll('.bx-tool').forEach(function (b) { b.disabled = busy(); });
      if (busy() && state.pop) openPop(false);
      refs.primary.setAttribute("aria-label", label);
      var locked = phase !== "disconnected";
      refs.route.disabled = locked;
      refs.route.title = locked ? t.lockedRoute : "";
      refs.chev.innerHTML = locked ? ICON.lock : ICON.chev;
      var wantPanel = connected && state.prefs.details;
      if (wantPanel !== shown.panel) {
        if (wantPanel) {
          refs.block.hidden = true; refs.panel.hidden = false; drawStats();
          if (animate) pageIn(refs.panel);
        } else if (animate && !refs.panel.hidden) {
          refs.block.hidden = true;
          fadeOut(refs.panel, function () { refs.panel.hidden = true; refs.block.hidden = false; fadeIn(refs.block); });
        } else { refs.panel.hidden = true; refs.block.hidden = false; }
        shown.panel = wantPanel;
      }
      if (wantPanel) drawStats();
    }

    /* Services/TrafficCounters.cs SimulatedTrafficSource, ported tick for tick: a slow walk with a
       periodic spike, upload a fifth to a third of download. The app uses it for isolated sessions. */
    function sample() {
      state.tick++;
      var phase = (state.tick % 40) / 40;
      var down = 900000 + 700000 * Math.sin(phase * Math.PI * 2) + (state.tick % 7) * 41000;
      var up = down * (0.22 + 0.1 * Math.sin(phase * Math.PI * 4 + 1));
      state.rateDown = Math.max(12000, down); state.rateUp = Math.max(2000, up);
      state.total += state.rateDown + state.rateUp;
      state.down.push(state.rateDown); state.up.push(state.rateUp);
      if (state.down.length > CHART_SAMPLES) { state.down.shift(); state.up.shift(); }
    }
    function drawStats() {
      if (!refs.dur) return;
      refs.dur.textContent = duration(Date.now() - state.since);
      refs.tot.textContent = size(state.total);
      refs.rd.textContent = size(state.rateDown) + "/s";
      refs.ru.textContent = size(state.rateUp) + "/s";
      drawChart();
    }
    function drawChart() {
      if (!refs.lineDown) return;
      var peak = Math.max.apply(null, state.down.concat(state.up, [0]));
      var scale = Math.max(peak * HEADROOM, MIN_SCALE), W = 415, H = 70, step = W / (CHART_SAMPLES - 1);
      var offset = CHART_SAMPLES - state.down.length;
      function pts(arr) { return arr.map(function (v, i) { return ((offset + i) * step).toFixed(1) + "," + (H - (v / scale) * H).toFixed(1); }).join(" "); }
      var d = pts(state.down);
      refs.lineDown.setAttribute("points", d);
      refs.lineUp.setAttribute("points", pts(state.up));
      refs.area.setAttribute("points", state.down.length ? d + " " + W + "," + H + " " + (offset * step).toFixed(1) + "," + H : "");
    }

    function runStages(list, phase, after) {
      var run = ++state.run;
      state.phase = phase; state.stageKey = null; state.confirm = false; paintHome(true);
      var at = 300;
      list.forEach(function (st) {
        later(function () { if (run === state.run) { state.stageKey = st[0]; paintHome(true); } }, at);
        at += st[1];
      });
      later(function () { if (run === state.run) { state.stageKey = null; after(); paintHome(true); } }, at);
    }
    function startTraffic() {
      state.since = Date.now(); state.total = 0; state.down = []; state.up = []; state.tick = 0;
      sample();
      clearInterval(ticker);
      ticker = setInterval(function () { sample(); if (state.view === "home" && state.prefs.details) drawStats(); }, 1000);
    }
    function primary() {
      if (busy()) return;
      if (state.phase === "disconnected") {
        /* Discord is open, so Connect is a two-click action, exactly as in the app. */
        if (!state.confirm) { state.confirm = true; paintHome(true); return; }
        runStages(CONNECT_STAGES, "connecting", function () { state.phase = "connected"; startTraffic(); });
      } else {
        runStages(DISCONNECT_STAGES, "disconnecting", function () { clearInterval(ticker); state.phase = "disconnected"; });
      }
    }
    function optimize(country) {
      var run = ++state.run;
      state.phase = "optimizing"; state.stageKey = "optimize"; state.confirm = false; paintHome(true);
      later(function () { if (run !== state.run) return; state.country = country; state.phase = "disconnected"; state.stageKey = null; render(); paintHome(true); }, 1800);
    }

    /* ---------- notifications popover ---------- */
    function popover() {
      var t = s();
      return '<div class="bx-pop" data-ref="pop" role="dialog" aria-label="' + t.bell + '">' +
        '<div class="bx-pop-head"><div class="bx-pop-title">' + t.bell + '</div>' +
          '<div class="bx-pills"><span class="bx-pill-ind" data-ref="pillInd"></span>' +
            '<button class="bx-pill" data-filter="all" aria-pressed="' + (state.filter === "all") + '">' + t.filterAll + '</button>' +
            '<button class="bx-pill" data-filter="unread" aria-pressed="' + (state.filter === "unread") + '">' + t.filterUnread + '</button>' +
          '</div></div>' +
        '<div class="bx-pop-list" data-ref="popList">' + t.caughtUp + '</div></div>';
    }
    function placePill(animate) {
      if (!refs.pillInd) return;
      var on = stage.querySelector('.bx-pill[aria-pressed="true"]');
      if (!animate) refs.pillInd.style.transition = "none";
      refs.pillInd.style.width = on.offsetWidth + "px";
      refs.pillInd.style.transform = "translateX(" + on.offsetLeft + "px)";
      if (!animate) { void refs.pillInd.offsetWidth; refs.pillInd.style.transition = ""; }
    }
    function openPop(open) {
      state.pop = open;
      var bell = stage.querySelector("[data-act=bell]");
      if (bell) bell.setAttribute("aria-expanded", String(open));
      if (refs.pop) { refs.pop.remove(); refs.pop = null; }
      if (!open) return;
      var node = el(popover());
      stage.appendChild(node);
      node.querySelectorAll("[data-ref]").forEach(function (n) { refs[n.dataset.ref] = n; });
      placePill(false);
      if (!REDUCED && node.animate) node.animate([{ opacity: 0, transform: "translateY(-7.5px) scale(.95)" }, { opacity: 1, transform: "none" }], { duration: 200, easing: EASE_OUT });
    }

    /* ---------- settings ---------- */
    function radio(p, key, label, left) {
      var on = p.theme === key;
      return '<button class="bx-radio" role="radio" aria-checked="' + on + '" data-theme="' + key + '" style="left:' + left + 'px;top:151px">' +
        '<span class="bx-radio-dot"></span><span>' + label + '</span></button>';
    }
    function check(p, key, label, top) {
      return '<button class="bx-check" role="checkbox" aria-checked="' + p[key] + '" data-check="' + key + '" style="top:' + top + 'px">' +
        '<span class="bx-check-box">' + ICON.check + '</span><span>' + label + '</span></button>';
    }
    function settings() {
      var t = s(), p = state.draft;
      var items = LANGS.map(function (r) {
        return '<button class="bx-opt" role="option" aria-selected="' + (p.uiLang === r[0]) + '" data-lang="' + r[0] + '">' + langName(r[0]) + '</button>';
      }).join("");
      return '' +
        '<button class="bx-tool" style="left:30px" data-act="home" title="' + t.back + '" aria-label="' + t.back + '">' + ICON.back + '</button>' +
        '<h3 class="bx-title">' + t.settings + '</h3>' +
        '<div class="bx-page">' +
        '<div class="bx-card" style="left:30px;top:95px;width:497px;height:105px"><div class="bx-group" style="top:16px">' + t.theme + '</div></div>' +
        '<div role="radiogroup" aria-label="' + t.theme + '">' + radio(p, "system", t.system, 52) + radio(p, "light", t.light, 229) + radio(p, "dark", t.dark, 407) + '</div>' +
        '<div class="bx-card" style="left:30px;top:211px;width:497px;height:291px">' +
          '<div class="bx-group" style="top:14px">' + t.general + '</div>' +
          '<div class="bx-label" style="left:21px;top:195px">' + t.language + '</div>' +
          '<p class="bx-hint">' + t.tray + '</p>' +
        '</div>' +
        check(p, "startup", t.startup, 265) + check(p, "onLaunch", t.onLaunch, 310) + check(p, "details", t.details, 355) +
        '<button class="bx-combo" aria-haspopup="listbox" aria-expanded="' + state.open + '" data-act="combo">' +
          '<span>' + langName(p.uiLang) + '</span><span class="bx-combo-chev">' + ICON.down + '</span></button>' +
        '<div class="bx-list" role="listbox"' + (state.open ? '' : ' hidden') + '>' + items + '</div>' +
        '<button class="bx-btn" style="left:30px;top:557px;width:113px;height:40px" data-act="advanced">' + t.advanced + '</button>' +
        '<button class="bx-btn" style="left:302px;top:557px;width:103px;height:40px" data-act="cancel">' + t.cancel + '</button>' +
        '<button class="bx-btn bx-accent" style="left:415px;top:557px;width:112px;height:40px" data-act="save">' + t.save + '</button>' +
        '</div>';
    }

    /* ---------- route picker ---------- */
    function header(title, backAct) {
      var t = s();
      return '<button class="bx-tool" style="left:30px" data-act="' + backAct + '" title="' + t.back + '" aria-label="' + t.back + '">' + ICON.back + '</button>' +
        '<h3 class="bx-title">' + title + '</h3>';
    }
    function routePage() {
      var t = s();
      var rows = ROUTES.map(function (r, i) {
        var auto = !r[0];
        var ping = auto ? t.bestRoute : state.pinged ? r[1] + " ms" : null;
        return '<button class="bx-ropt" role="option" data-pick="' + i + '" aria-selected="' + (state.pick === i) + '">' +
          '<span>' + (auto ? t.automatic : t.countries[r[0]]) + '</span>' +
          '<span class="bx-ping">' + (ping === null ? '<span class="bx-dots" aria-label="…"><i></i><i></i><i></i></span>' : ping) + '</span></button>';
      }).join("");
      return header(t.chooseRoute, "home") +
        '<div class="bx-page"><div class="bx-flow">' +
          '<p class="bx-sec">' + t.routeHelper + '</p>' +
          '<div class="bx-rcard"><div class="bx-rtrack" data-ref="track" role="listbox" tabindex="0" aria-label="' + t.route + '">' +
            '<span class="bx-rind hover" data-ref="hov"></span><span class="bx-rind sel" data-ref="sel"></span>' + rows +
          '</div></div>' +
          '<div class="bx-row end" style="margin-top:20px">' +
            '<button class="bx-btn" style="min-width:113px" data-act="home">' + t.cancel + '</button>' +
            '<button class="bx-btn bx-accent" data-act="useRoute">' + t.useRoute + '</button>' +
          '</div>' +
        '</div></div>';
    }
    function placeSel(animate) {
      if (!refs.sel) return;
      if (!animate) refs.sel.style.transition = "none";
      refs.sel.style.transform = "translateY(" + state.pick * 50 + "px)";
      if (!animate) { void refs.sel.offsetWidth; refs.sel.style.transition = ""; }
    }
    function choose(i, animate) {
      state.pick = Math.max(0, Math.min(ROUTES.length - 1, i));
      stage.querySelectorAll(".bx-ropt").forEach(function (b) { b.setAttribute("aria-selected", String(+b.dataset.pick === state.pick)); });
      placeSel(animate);
      if (refs.hov) refs.hov.style.opacity = 0;
    }

    /* ---------- account ---------- */
    function accountPage() {
      var t = s();
      var body = state.signedIn
        ? '<p class="bx-sec">' + t.accountSubtitle + '</p>'
        : '<p class="bx-sec">' + t.signInHelper + '</p>' +
          '<p class="bx-sec" style="margin-top:7.5px">' + t.newToProton + ' <a class="bx-link" href="https://account.protonvpn.com/signup?plan=free" target="_blank" rel="noopener">' + t.createFree + '</a></p>';
      var card = state.signedIn
        ? '<p class="bx-sec">' + t.signedInAs + '</p><div class="bx-acct-name">' + t.demoAccount + '</div>' +
          '<p class="bx-sec" style="margin-top:22.5px">' + t.credHelper + '</p>'
        : '<div>' + t.username + '</div><div class="bx-field" aria-hidden="true"></div>' +
          '<div>' + t.password + '</div><div class="bx-field" aria-hidden="true"></div>';
      return header(t.account, "home") +
        '<div class="bx-page"><div class="bx-flow">' +
          '<div style="margin-bottom:20px">' + body + '</div>' +
          '<div class="bx-acard">' + card + '</div>' +
          '<div class="bx-row" style="margin-top:25px;align-items:center;justify-content:space-between">' +
            (state.signedIn ? '<span></span>' : '<button class="bx-link" data-act="noop">' + t.useConf + '</button>') +
            '<button class="bx-btn bx-accent" data-act="' + (state.signedIn ? "signOut" : "signIn") + '">' + (state.signedIn ? t.signOut : t.signIn) + '</button>' +
          '</div>' +
        '</div></div>';
    }

    /* ---------- advanced ---------- */
    function makeLog() {
      var now = new Date().toISOString();
      var phase = { disconnected: "DISCONNECTED", connected: "CONNECTED", connecting: "CONNECTING", disconnecting: "DISCONNECTING", optimizing: "OPTIMIZING" }[state.phase];
      return ["Brisa log. Generated " + now + ". Contains no account names, passwords, file paths or IP addresses.", "",
        "Discord client: STABLE", "WireSock SDK version: 3.4.8.1", "Elevated: true", "WireSock trust: TRUSTED",
        "Mode: PROTON", "Protocol: WIREGUARD_UDP", "Phase: " + phase, "Stage: idle",
        "Route country: " + (state.country || "AUTO"), "Route check: " + (state.phase === "connected" ? "verified" : "idle")].join("\n");
    }
    function advancedPage() {
      var t = s();
      var status = state.update === "checking" ? t.updateChecking : state.update === "done" ? t.updateUpToDate : t.updateIdle;
      return header(t.advanced, "fromAdvanced") +
        '<div class="bx-page"><div class="bx-scroll">' +
          '<p class="bx-sec">' + t.advSubtitle + '</p>' +
          '<div class="bx-row bx-flow-row" style="margin-top:20px">' +
            '<button class="bx-btn" data-act="noop" style="position:relative;height:40px;gap:10px;grid-auto-flow:column" title="' + t.importCfg + '"><span style="display:grid">' + ICON.file.replace('<svg', '<svg style="width:20px;height:20px"') + '</span><span>' + t.importCfg + '</span></button>' +
            '<button class="bx-btn" data-act="genLog" style="position:relative;height:40px">' + t.genLog + '</button>' +
          '</div>' +
          '<div class="bx-log" tabindex="0" role="textbox" aria-readonly="true" aria-label="Log">' + esc(state.log || t.noLog) + '</div>' +
          '<div class="bx-row" style="margin-top:7.5px">' +
            '<button class="bx-btn" data-act="saveLog" style="position:relative;height:40px;min-width:113px"' + (state.log ? '' : ' disabled') + '>' + t.saveLog + '</button>' +
            '<button class="bx-btn" data-act="copyLog" style="position:relative;height:40px;min-width:113px"' + (state.log ? '' : ' disabled') + '>' + t.copyLog + '</button>' +
            '<span class="bx-notice" role="status">' + esc(state.notice) + '</span>' +
          '</div>' +
          '<div class="bx-ver"><div style="font-weight:600">Brisa ' + VERSION + '</div>' +
            '<p class="bx-sec" style="margin-top:2.5px;font-size:15px;line-height:20px">' + status + '</p>' +
            '<div class="bx-row" style="margin-top:10px"><button class="bx-btn" data-act="checkUpdate" style="position:relative;height:40px"' + (state.update === "checking" ? ' disabled' : '') + '>' + t.checkUpdates + '</button></div>' +
          '</div>' +
        '</div></div>';
    }

    /* ---------- navigation ---------- */
    function render(transition) {
      if (state.view === "settings" && !state.draft) state.draft = JSON.parse(JSON.stringify(state.prefs));
      if (state.view !== "home") { state.pop = false; state.confirm = false; }
      applyTheme();
      stage.innerHTML = state.view === "settings" ? settings()
        : state.view === "route" ? routePage()
        : state.view === "account" ? accountPage()
        : state.view === "advanced" ? advancedPage()
        : home();
      refs = {};
      stage.querySelectorAll("[data-ref]").forEach(function (n) { refs[n.dataset.ref] = n; });
      if (state.view === "home") { shown = { status: null, glyph: null, panel: false, label: null }; paintHome(false); if (state.pop) placePill(false); }
      if (state.view === "route") placeSel(false);
      if (transition) pageIn(stage.querySelector(".bx-page"));
    }
    function go(view, focusSel) {
      state.view = view; state.open = false;
      render(true);
      var f = focusSel && stage.querySelector(focusSel);
      if (f) f.focus({ preventScroll: true });
    }
    function openRoute() {
      state.pick = Math.max(0, ROUTES.map(function (r) { return r[0]; }).indexOf(state.country));
      state.pinged = REDUCED;
      go("route", "[data-ref=track]");
      if (!state.pinged) later(function () { state.pinged = true; if (state.view === "route") { stage.querySelectorAll(".bx-ropt").forEach(function (b, i) { if (i) b.querySelector(".bx-ping").textContent = ROUTES[i][1] + " ms"; }); } }, 1100);
    }

    stage.addEventListener("click", function (e) {
      frame.dispatchEvent(new CustomEvent("brisa-interact", { bubbles: true }));
      var b = e.target.closest("button");
      if (state.pop && !e.target.closest(".bx-pop") && !(b && b.dataset.act === "bell")) openPop(false);
      if (!b) { if (state.open) { state.open = false; render(); } return; }
      if (b.disabled) return;
      if (b.dataset.theme) { state.draft.theme = b.dataset.theme; render(); return; }
      if (b.dataset.check) { state.draft[b.dataset.check] = !state.draft[b.dataset.check]; render(); return; }
      if (b.dataset.lang) { state.draft.uiLang = b.dataset.lang; state.open = false; render(); stage.querySelector("[data-act=combo]").focus(); return; }
      if (b.dataset.pick) { choose(+b.dataset.pick, true); return; }
      if (b.dataset.filter) { state.filter = b.dataset.filter; stage.querySelectorAll(".bx-pill").forEach(function (p) { p.setAttribute("aria-pressed", String(p === b)); }); placePill(true); fadeIn(refs.popList, 160); return; }
      var act = b.dataset.act;
      if (act === "bell") openPop(!state.pop);
      else if (act === "settings") { state.draft = JSON.parse(JSON.stringify(state.prefs)); go("settings", "[data-act=home]"); }
      else if (act === "account") go("account", "[data-act=home]");
      else if (act === "route") openRoute();
      else if (act === "home" || act === "cancel") { state.draft = null; go("home", "[data-act=settings]"); }
      else if (act === "save") {
        var details = state.prefs.details;
        state.prefs = state.draft; state.draft = null;
        go("home", "[data-act=settings]");
        if (details !== state.prefs.details) paintHome(false);
      }
      else if (act === "advanced") { state.from = "settings"; go("advanced", "[data-act=fromAdvanced]"); }
      else if (act === "fromAdvanced") { state.notice = ""; go(state.from || "home", "[data-act=home]"); }
      else if (act === "combo") { state.open = !state.open; render(); stage.querySelector("[data-act=combo]").focus(); }
      else if (act === "primary") primary();
      else if (act === "useRoute") {
        var country = ROUTES[state.pick][0];
        go("home", "[data-act=primary]");
        if (country !== state.country) optimize(country);
      }
      else if (act === "signIn") { state.signedIn = true; render(); }
      else if (act === "signOut") { state.signedIn = false; render(); }
      else if (act === "genLog") { state.log = makeLog(); state.notice = ""; keepScroll(render); }
      else if (act === "copyLog") {
        if (navigator.clipboard) navigator.clipboard.writeText(state.log).catch(function () {});
        state.notice = s().logCopied; keepScroll(render);
      }
      else if (act === "saveLog") {
        var a = document.createElement("a");
        a.href = URL.createObjectURL(new Blob([state.log], { type: "text/plain" }));
        a.download = "brisa-log.txt"; a.click();
        setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
      }
      else if (act === "checkUpdate") {
        state.update = "checking"; keepScroll(render);
        later(function () { state.update = "done"; if (state.view === "advanced") keepScroll(render); }, 1400);
      }
    });
    function keepScroll(fn) {
      var sc = stage.querySelector(".bx-scroll"), top = sc ? sc.scrollTop : 0;
      fn();
      sc = stage.querySelector(".bx-scroll"); if (sc) sc.scrollTop = top;
    }
    stage.addEventListener("mouseover", function (e) {
      var row = e.target.closest(".bx-ropt");
      if (!row || !refs.hov) return;
      var i = +row.dataset.pick;
      if (i === state.pick) { refs.hov.style.opacity = 0; return; }
      if (refs.hov.style.opacity !== "1") { refs.hov.style.transition = "none"; refs.hov.style.transform = "translateY(" + i * 50 + "px)"; void refs.hov.offsetWidth; refs.hov.style.transition = ""; }
      refs.hov.style.transform = "translateY(" + i * 50 + "px)";
      refs.hov.style.opacity = 1;
    });
    stage.addEventListener("mouseout", function (e) {
      if (refs.hov && refs.track && !refs.track.contains(e.relatedTarget)) refs.hov.style.opacity = 0;
    });
    stage.addEventListener("keydown", function (e) {
      if (e.key === "Escape") {
        if (state.open) { state.open = false; render(); stage.querySelector("[data-act=combo]").focus(); }
        else if (state.pop) { openPop(false); stage.querySelector("[data-act=bell]").focus(); }
      }
      if (state.view === "route" && e.target === refs.track && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
        e.preventDefault(); choose(state.pick + (e.key === "ArrowDown" ? 1 : -1), true);
      }
    });
    if (window.matchMedia) {
      var mq = matchMedia("(prefers-color-scheme: light)");
      var onScheme = function () { if (state.prefs.theme === "system") applyTheme(); };
      if (mq.addEventListener) mq.addEventListener("change", onScheme);
    }

    function fit() {
      var scale = frame.clientWidth / 557;
      stage.style.transform = "scale(" + scale + ")";
      frame.style.height = 628 * scale + "px";
    }
    render();
    fit();
    if ("ResizeObserver" in window) new ResizeObserver(fit).observe(frame);
    else window.addEventListener("resize", fit);

    frame.brisa = {
      primaryButton: function () { return state.view === "home" && state.phase === "disconnected" && !state.confirm && !state.pop ? refs.primary : null; },
      /* Test hook for the screenshot diff: jump to a state without motion. */
      debugSet: function (patch, samples) {
        Object.keys(patch).forEach(function (k) { state[k] = patch[k]; });
        if (samples) { state.since = Date.now() - samples * 1000; state.total = 0; state.down = []; state.up = []; state.tick = 0; for (var i = 0; i < samples; i++) sample(); }
        if (state.view === "settings" && !state.draft) state.draft = JSON.parse(JSON.stringify(state.prefs));
        render();
        if (state.pop) openPop(true);
      }
    };
  }

  document.querySelectorAll("[data-brisa-app]").forEach(mount);

  /* Invitation: a soft outer glow on Conectar, only while the hero app is on screen, the visitor
     has not scrolled for 5 s and has not touched the app yet. It never changes the app itself. */
  var hero = document.querySelector("[data-brisa-app][data-invite]");
  if (!hero || REDUCED) return;
  var lastScroll = Date.now(), touched = false, visible = false;
  window.addEventListener("scroll", function () { lastScroll = Date.now(); }, { passive: true });
  hero.addEventListener("brisa-interact", function () { touched = true; });
  if ("IntersectionObserver" in window) new IntersectionObserver(function (e) { visible = e[0].isIntersecting; }, { threshold: .6 }).observe(hero);
  setInterval(function () {
    if (touched || !visible || Date.now() - lastScroll < 5000 || document.hidden) return;
    var btn = hero.brisa && hero.brisa.primaryButton();
    if (!btn || btn.matches(":hover")) return;
    btn.classList.remove("bx-invite"); void btn.offsetWidth; btn.classList.add("bx-invite");
  }, 6500);
})();
