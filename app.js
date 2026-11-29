(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const cfg = window.APP_CONFIG || {};
  const BUCKET = "facturas";
  const MESES = ["enero","febrero","marzo","abril","mayo","junio","julio","agosto","septiembre","octubre","noviembre","diciembre"];

  const fmt = (n) => "$" + (Number(n) || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const num = (v) => { const n = parseFloat(String(v ?? "").replace(/[^0-9.\-]/g, "")); return isFinite(n) ? Math.round(n * 100) / 100 : 0; };
  const mesLabel = (ym) => { const [y, m] = ym.split("-"); return MESES[+m - 1] + " " + y; };
  const fechaLabel = (f) => { if (!f) return "—"; const [y, m, d] = f.split("-"); return d + "/" + m + "/" + y; };

  function toast(msg) { const t = $("toast"); t.textContent = msg; t.hidden = false; clearTimeout(toast._t); toast._t = setTimeout(() => (t.hidden = true), 2800); }
  function show(view) { ["v-loading", "v-setup", "v-join", "v-app"].forEach((v) => ($(v).hidden = v !== view)); }
  function errMsg(e) { return (e && (e.message || e.error_description)) || "Error desconocido"; }

  if (!cfg.SUPABASE_URL || cfg.SUPABASE_URL === "PENDIENTE" || !window.supabase) {
    $("loading-msg").textContent = "La app aún no está conectada a la base de datos (falta config.js).";
    return;
  }
  const sb = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_KEY, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false },
  });

  let me = null;          // { user_id, nombre, rol }
  let facturas = [];
  let current = { image: null, pdf: null }; // image: Blob para mostrar/subir; pdf: File original

  /* ============ arranque ============ */
  async function boot() {
    try {
      let { data: { session } } = await sb.auth.getSession();
      if (!session) {
        const { data, error } = await sb.auth.signInAnonymously();
        if (error) throw error;
        session = data.session;
      }
      const { data: configurado, error: e1 } = await sb.rpc("portal_configurado");
      if (e1) throw e1;
      if (!configurado) { show("v-setup"); return; }
      await loadMe();
      if (!me) { show("v-join"); return; }
      enterApp();
    } catch (e) {
      $("loading-msg").textContent = /anonymous sign-ins are disabled/i.test(errMsg(e))
        ? "La app todavía no está habilitada: falta activar el acceso anónimo en Supabase (Authentication → Sign In / Providers). Si eres miembro, avísale a Ada."
        : "No se pudo conectar: " + errMsg(e) + ". Revisa tu internet y recarga.";
    }
  }

  async function loadMe() {
    const { data: { user } } = await sb.auth.getUser();
    if (!user) { me = null; return; }
    const { data } = await sb.from("miembros").select("user_id,nombre,rol").eq("user_id", user.id).maybeSingle();
    me = data || null;
  }

  function enterApp() {
    $("who").textContent = me.nombre + (me.rol === "admin" ? " · admin" : "");
    $("tab-ajustes").hidden = me.rol !== "admin";
    if (!$("f-miembro").value) $("f-miembro").value = me.nombre;
    show("v-app");
    setupInstall();
    loadFacturas();
  }

  /* ============ configuración inicial ============ */
  $("setup-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const st = $("setup-status"); st.className = "status"; st.textContent = "Guardando…";
    const { error } = await sb.rpc("configurar_portal", { p_pin_miembro: $("s-pin-m").value.trim(), p_pin_admin: $("s-pin-a").value.trim(), p_nombre: $("s-nombre").value.trim() });
    if (error) { st.className = "status err"; st.textContent = errMsg(error); return; }
    await loadMe(); enterApp(); toast("App configurada");
  });

  /* ============ unirse ============ */
  $("join-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const st = $("join-status"); st.className = "status"; st.textContent = "Verificando…"; $("join-btn").disabled = true;
    const { error } = await sb.rpc("unirse", { p_pin: $("j-pin").value.trim(), p_nombre: $("j-nombre").value.trim() });
    $("join-btn").disabled = false;
    if (error) { st.className = "status err"; st.textContent = /PIN incorrecto/.test(error.message) ? "PIN incorrecto. Pídeselo a Ada." : errMsg(error); return; }
    await loadMe(); enterApp();
  });

  /* ============ pestañas ============ */
  document.querySelectorAll("nav button[data-tab]").forEach((b) => b.addEventListener("click", () => {
    document.querySelectorAll("nav button[data-tab]").forEach((x) => x.removeAttribute("aria-current"));
    b.setAttribute("aria-current", "page");
    ["subir", "reporte", "ajustes"].forEach((t) => ($("t-" + t).hidden = t !== b.dataset.tab));
    if (b.dataset.tab === "reporte") loadFacturas();
    if (b.dataset.tab === "ajustes") loadPeople();
  }));

  /* ============ instalar como app ============ */
  let deferredPrompt = null;
  function setupInstall() {
    const standalone = window.matchMedia("(display-mode: standalone)").matches || navigator.standalone;
    if (standalone) return;
    if (/iphone|ipad|ipod/i.test(navigator.userAgent)) $("ios-box").hidden = false;
    if (deferredPrompt) $("install-box").hidden = false;
  }
  window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); deferredPrompt = e; if (me) $("install-box").hidden = false; });
  $("install-btn").addEventListener("click", async () => { if (!deferredPrompt) return; deferredPrompt.prompt(); await deferredPrompt.userChoice; deferredPrompt = null; $("install-box").hidden = true; });
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});

  /* ============ leer factura (gratis, en el celular) ============ */
  function loadScript(src) { return new Promise((ok, ko) => { const s = document.createElement("script"); s.src = src; s.onload = ok; s.onerror = ko; document.head.append(s); }); }
  let pdfjsP = null, tessP = null;
  function pdfjs() {
    if (!pdfjsP) {
      const base = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/";
      pdfjsP = loadScript(base + "pdf.min.js").then(() => { window.pdfjsLib.GlobalWorkerOptions.workerSrc = base + "pdf.worker.min.js"; return window.pdfjsLib; });
      pdfjsP.catch(() => (pdfjsP = null));
    }
    return pdfjsP;
  }
  function tesseract() {
    if (!tessP) { tessP = loadScript("https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js").then(() => window.Tesseract); tessP.catch(() => (tessP = null)); }
    return tessP;
  }

  async function pdfRead(file) {
    const lib = await pdfjs();
    const pdf = await lib.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
    let text = "";
    for (let p = 1; p <= Math.min(pdf.numPages, 2); p++) {
      const page = await pdf.getPage(p);
      const tc = await page.getTextContent();
      // agrupa por línea usando la coordenada vertical
      const lines = {};
      tc.items.forEach((it) => { const y = Math.round(it.transform[5]); (lines[y] = lines[y] || []).push(it); });
      Object.keys(lines).sort((a, b) => b - a).forEach((y) => { text += lines[y].sort((a, b) => a.transform[4] - b.transform[4]).map((i) => i.str).join(" ") + "\n"; });
    }
    const page1 = await pdf.getPage(1);
    const base = page1.getViewport({ scale: 1 });
    const vp = page1.getViewport({ scale: Math.min(2.5, 1600 / Math.max(base.width, base.height)) });
    const cv = document.createElement("canvas"); cv.width = Math.ceil(vp.width); cv.height = Math.ceil(vp.height);
    const ctx = cv.getContext("2d"); ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, cv.width, cv.height);
    await page1.render({ canvasContext: ctx, viewport: vp }).promise;
    const image = await new Promise((r) => cv.toBlob(r, "image/jpeg", 0.85));
    return { text, image };
  }

  async function compressImage(file) {
    const bmp = await createImageBitmap(file).catch(() => null);
    if (!bmp) return file;
    const scale = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
    const cv = document.createElement("canvas"); cv.width = Math.round(bmp.width * scale); cv.height = Math.round(bmp.height * scale);
    cv.getContext("2d").drawImage(bmp, 0, 0, cv.width, cv.height);
    return await new Promise((r) => cv.toBlob(r, "image/jpeg", 0.82));
  }

  async function ocr(blob) {
    const T = await tesseract();
    const { data } = await T.recognize(blob, "spa", { logger: (m) => { if (m.status === "recognizing text") setStatus("Leyendo la factura… " + Math.round(m.progress * 100) + " %"); } });
    return data.text || "";
  }

  // Extrae montos y fecha del texto de la factura
  function parseFactura(text) {
    const out = {};
    const amountRe = /(\d{1,3}(?:[,\s]\d{3})*[.,]\d{2}|\d+[.,]\d{2})(?!\d)/g;
    const toNum = (s) => { s = s.replace(/\s/g, ""); if (/,\d{2}$/.test(s) && !/\.\d{2}$/.test(s)) s = s.replace(/\./g, "").replace(",", "."); else s = s.replace(/,/g, ""); return parseFloat(s); };
    const lastAmount = (line) => { const m = line.match(amountRe); return m ? toNum(m[m.length - 1]) : null; };
    const totals = [];
    text.split(/\r?\n/).forEach((raw) => {
      const line = raw.toUpperCase();
      const amt = lastAmount(line);
      if (amt == null) return;
      if (/SUB\s*-?\s*TOTAL/.test(line)) out.subtotal = amt;
      else if (/I\.?\s?T\.?\s?B\.?\s?M\.?\s?S|IMPUESTO|\bIMP\b|\bTAX\b|\bIVA\b/.test(line)) out.itbms = amt;
      else if (/\bTOTAL\b/.test(line)) totals.push(amt);
    });
    if (totals.length) out.total = Math.max(...totals);
    if (out.total == null && out.subtotal != null) out.total = Math.round((out.subtotal + (out.itbms || 0)) * 100) / 100;
    if (out.itbms == null && out.total != null && out.subtotal != null && out.total >= out.subtotal) out.itbms = Math.round((out.total - out.subtotal) * 100) / 100;
    if (out.subtotal == null && out.total != null && out.itbms != null) out.subtotal = Math.round((out.total - out.itbms) * 100) / 100;

    let m = text.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
    if (m) out.fecha = `${m[1]}-${m[2]}-${m[3]}`;
    else if ((m = text.match(/\b(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})\b/))) {
      let [, d, mo, y] = m; if (y.length === 2) y = "20" + y;
      if (+mo >= 1 && +mo <= 12 && +d >= 1 && +d <= 31) out.fecha = `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    }
    for (const mm of text.matchAll(/(?:FACTURA|FACT\.?|N[°ºo]\.?|NO\.?|#)\s*[:#]?\s*([A-Z0-9][A-Z0-9\-]{2,20})/gi)) {
      if (/\d/.test(mm[1])) { out.numero = mm[1]; break; }
    }
    return out;
  }

  /* ============ subir ============ */
  function setStatus(msg, kind) { const s = $("status"); s.textContent = msg; s.className = "status" + (kind ? " " + kind : ""); }
  $("file").addEventListener("change", (ev) => { const f = ev.target.files[0]; if (f) handleFile(f); ev.target.value = ""; });

  async function handleFile(f) {
    const isPdf = f.type === "application/pdf" || /\.pdf$/i.test(f.name || "");
    $("preview").hidden = false;
    if (!isPdf && !/^image\//.test(f.type)) { setStatus("Ese archivo no es una foto ni un PDF.", "err"); return; }
    if (f.size > 15 * 1024 * 1024) { setStatus("El archivo pesa más de 15 MB. Prueba con otro.", "err"); return; }
    current = { image: null, pdf: null };
    try {
      let text = "";
      if (isPdf) {
        setStatus("Abriendo el PDF…");
        const r = await pdfRead(f);
        current = { image: r.image, pdf: f }; $("thumb").src = URL.createObjectURL(r.image);
        text = r.text;
        if (text.replace(/\s/g, "").length < 30) { setStatus("El PDF es una imagen; leyendo el texto…"); text = await ocr(r.image); }
      } else {
        const img = await compressImage(f);
        current = { image: img, pdf: null }; $("thumb").src = URL.createObjectURL(img);
        setStatus("Leyendo la factura… (la primera vez tarda un poco más)");
        text = await ocr(img);
      }
      const d = parseFactura(text);
      if (d.fecha) $("f-fecha").value = d.fecha;
      if (d.numero && !$("f-numero").value) $("f-numero").value = d.numero;
      if (d.subtotal != null) $("f-subtotal").value = d.subtotal.toFixed(2);
      if (d.itbms != null) $("f-itbms").value = d.itbms.toFixed(2);
      if (d.total != null) $("f-total").value = d.total.toFixed(2);
      checkSum(); checkDup();
      const found = ["fecha", "total"].filter((k) => d[k] != null).length;
      setStatus(found === 2 ? "Listo. Revisa que los datos coincidan con la factura antes de guardar." : "No pude leer todo. Completa a mano lo que falte.", found === 2 ? "ok" : "err");
    } catch (e) {
      setStatus("No se pudo leer el archivo. Completa los datos a mano.", "err");
    }
  }

  function checkSum() {
    const s = num($("f-subtotal").value), i = num($("f-itbms").value), t = num($("f-total").value), h = $("sum-hint");
    if (s && t && Math.abs(s + i - t) > 0.02) { h.textContent = "Subtotal + ITBMS = " + fmt(s + i) + ", no coincide con el total."; h.className = "hint warn"; }
    else { h.textContent = ""; h.className = "hint"; }
  }
  function checkDup() {
    const n = $("f-numero").value.trim(), h = $("dup-hint");
    const d = n && facturas.find((x) => (x.numero || "").trim() === n);
    if (d) { h.textContent = "Ya existe una factura con este número (" + d.miembro_nombre + ", " + fechaLabel(d.fecha) + ")."; h.className = "hint warn"; }
    else { h.textContent = ""; h.className = "hint"; }
  }
  ["f-subtotal", "f-itbms", "f-total"].forEach((id) => $(id).addEventListener("input", checkSum));
  $("f-numero").addEventListener("input", checkDup);
  $("calc7").addEventListener("click", () => {
    const s = num($("f-subtotal").value), t = num($("f-total").value);
    if (s) { const i = Math.round(s * 7) / 100; $("f-itbms").value = i.toFixed(2); if (!t) $("f-total").value = (s + i).toFixed(2); }
    else if (t) { const sub = Math.round((t / 1.07) * 100) / 100; $("f-subtotal").value = sub.toFixed(2); $("f-itbms").value = (t - sub).toFixed(2); }
    checkSum();
  });

  function resetForm() {
    $("form").reset(); $("preview").hidden = true; current = { image: null, pdf: null };
    $("sum-hint").textContent = ""; $("dup-hint").textContent = ""; $("save-status").textContent = "";
    if (me) $("f-miembro").value = me.nombre;
  }
  $("btn-limpiar").addEventListener("click", resetForm);

  $("form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const st = $("save-status"); st.className = "status err";
    const miembro = $("f-miembro").value.trim(), fecha = $("f-fecha").value, total = num($("f-total").value);
    if (miembro.length < 2) { st.textContent = "Escribe el nombre del miembro."; return; }
    if (!fecha) { st.textContent = "Falta la fecha de la factura."; return; }
    if (!total) { st.textContent = "Falta el total."; return; }
    $("save").disabled = true; st.className = "status"; st.textContent = "Guardando…";
    try {
      let path = null;
      const file = current.pdf || current.image;
      if (file) {
        const ext = current.pdf ? "pdf" : "jpg";
        path = me.user_id + "/" + crypto.randomUUID() + "." + ext;
        const { error } = await sb.storage.from(BUCKET).upload(path, file, { contentType: current.pdf ? "application/pdf" : "image/jpeg" });
        if (error) path = null; // el archivo es opcional
      }
      const { error } = await sb.from("facturas").insert({
        miembro_nombre: miembro, fecha, numero: $("f-numero").value.trim(),
        subtotal: num($("f-subtotal").value), itbms: num($("f-itbms").value), total,
        notas: $("f-notas").value.trim(), archivo_path: path,
      });
      if (error) {
        if (path) await sb.storage.from(BUCKET).remove([path]);
        throw error;
      }
      resetForm(); toast("Factura guardada"); loadFacturas();
    } catch (e) {
      st.className = "status err";
      st.textContent = e && e.code === "23505" ? "Ya existe una factura con ese número." : "No se pudo guardar: " + errMsg(e);
    } finally { $("save").disabled = false; }
  });

  /* ============ reporte ============ */
  async function loadFacturas() {
    $("r-note").textContent = "Cargando…";
    const { data, error } = await sb.from("facturas").select("*").order("fecha", { ascending: false }).order("creado_en", { ascending: false });
    if (error) { $("r-note").textContent = "No se pudieron cargar las facturas."; return; }
    facturas = data || []; $("r-note").textContent = ""; render(); checkDup();
  }
  $("refresh").addEventListener("click", loadFacturas);
  ["r-mes", "r-estado", "r-miembro"].forEach((id) => $(id).addEventListener("change", render));

  function filtered() {
    const mes = $("r-mes").value, est = $("r-estado").value, mie = $("r-miembro").value;
    return facturas.filter((f) => (!mes || f.fecha.startsWith(mes)) && (!est || f.estado === est) && (!mie || f.miembro_nombre === mie));
  }
  function fillSelect(sel, values, labeler) {
    const cur = sel.value, first = sel.options[0]; sel.replaceChildren(first);
    values.forEach((v) => { const o = document.createElement("option"); o.value = v; o.textContent = labeler ? labeler(v) : v; sel.append(o); });
    if (values.includes(cur)) sel.value = cur;
  }
  const td = (text, cls) => { const c = document.createElement("td"); c.textContent = text; if (cls) c.className = cls; return c; };
  const btn = (text, cls, fn) => { const b = document.createElement("button"); b.type = "button"; b.className = "small " + (cls || ""); b.textContent = text; b.addEventListener("click", fn); return b; };
  const emptyRow = (cols, text) => { const tr = document.createElement("tr"); const c = document.createElement("td"); c.colSpan = cols; c.className = "empty"; c.textContent = text; tr.append(c); return tr; };

  function render() {
    fillSelect($("r-mes"), [...new Set(facturas.map((f) => f.fecha.slice(0, 7)))].sort().reverse(), mesLabel);
    const nombres = [...new Set(facturas.map((f) => f.miembro_nombre))].sort((a, b) => a.localeCompare(b, "es"));
    fillSelect($("r-miembro"), nombres);
    $("dl-miembros").replaceChildren(...nombres.map((n) => { const o = document.createElement("option"); o.value = n; return o; }));

    const list = filtered();
    const sum = (k) => list.reduce((a, f) => a + Number(f[k] || 0), 0);
    $("k-n").textContent = list.length; $("k-sub").textContent = fmt(sum("subtotal")); $("k-itbms").textContent = fmt(sum("itbms")); $("k-total").textContent = fmt(sum("total"));
    $("export").disabled = !list.length;

    const tb = $("rows"); tb.replaceChildren();
    if (!list.length) tb.append(emptyRow(8, facturas.length ? "No hay facturas con estos filtros." : "Todavía no hay facturas. Sube la primera desde “Subir factura”."));
    list.forEach((f) => {
      const tr = document.createElement("tr");
      tr.append(td(fechaLabel(f.fecha)), td(f.miembro_nombre), td(f.numero || "—"), td(fmt(f.subtotal), "num"), td(fmt(f.itbms), "num"), td(fmt(f.total), "num"));
      const ce = document.createElement("td"); const p = document.createElement("span");
      p.className = "pill " + (f.estado === "registrado" ? "reg" : "pend"); p.textContent = f.estado === "registrado" ? "Registrado" : "Pendiente"; ce.append(p); tr.append(ce);
      const ca = document.createElement("td"); const acts = document.createElement("div"); acts.className = "acts";
      acts.append(btn("Copiar para BNI", "", () => copyBNI(f)));
      if (f.archivo_path) acts.append(btn("Ver factura", "ghost", () => openFile(f.archivo_path)));
      if (me.rol === "admin") acts.append(btn(f.estado === "registrado" ? "Marcar pendiente" : "Marcar registrado", "ghost", () => toggleEstado(f)));
      if (me.rol === "admin" || (f.creado_por === me.user_id && f.estado === "pendiente")) acts.append(btn("Borrar", "ghost danger", (ev) => askDelete(ev.currentTarget.parentNode, f)));
      ca.append(acts); tr.append(ca); tb.append(tr);
    });
    const ft = $("foot"); ft.replaceChildren();
    if (list.length) { const tr = document.createElement("tr"); tr.append(td("Total (" + list.length + ")"), td(""), td(""), td(fmt(sum("subtotal")), "num"), td(fmt(sum("itbms")), "num"), td(fmt(sum("total")), "num"), td(""), td("")); ft.append(tr); }

    const by = {};
    list.forEach((f) => { const k = f.miembro_nombre; by[k] = by[k] || { n: 0, itbms: 0, total: 0, pend: 0 }; by[k].n++; by[k].itbms += Number(f.itbms); by[k].total += Number(f.total); if (f.estado !== "registrado") by[k].pend += Number(f.total); });
    const bm = $("by-member"); bm.replaceChildren();
    const keys = Object.keys(by).sort((a, b) => by[b].total - by[a].total);
    if (!keys.length) bm.append(emptyRow(5, "Sin datos todavía."));
    keys.forEach((k) => { const r = by[k]; const tr = document.createElement("tr"); tr.append(td(k), td(String(r.n), "num"), td(fmt(r.itbms), "num"), td(fmt(r.total), "num"), td(fmt(r.pend), "num")); bm.append(tr); });
  }

  async function copyBNI(f) {
    const text = "Gracias por negocio concretado (TYFCB)\nGracias a: " + f.miembro_nombre +
      "\nMonto: " + num(f.total).toFixed(2) + " USD (subtotal " + num(f.subtotal).toFixed(2) + " + ITBMS " + num(f.itbms).toFixed(2) + ")" +
      "\nFecha: " + fechaLabel(f.fecha) + (f.numero ? "\nFactura: " + f.numero : "") + "\nComentario: Consumo en Cake Fit" + (f.notas ? " — " + f.notas : "");
    try { await navigator.clipboard.writeText(text); toast("Copiado"); } catch (e) { toast("No se pudo copiar"); }
  }
  async function openFile(path) {
    const w = window.open("", "_blank");
    const { data, error } = await sb.storage.from(BUCKET).createSignedUrl(path, 300);
    if (error || !data) { if (w) w.close(); toast("No se pudo abrir el archivo"); return; }
    if (w) w.location = data.signedUrl; else location.href = data.signedUrl;
  }
  async function toggleEstado(f) {
    const reg = f.estado !== "registrado";
    const { error } = await sb.from("facturas").update({ estado: reg ? "registrado" : "pendiente", registrado_en: reg ? new Date().toISOString() : null }).eq("id", f.id);
    if (error) toast("No se pudo actualizar"); else loadFacturas();
  }
  function askDelete(box, f) {
    const wrap = document.createElement("span"); wrap.className = "row"; wrap.style.fontSize = "13px"; wrap.textContent = "¿Borrar? ";
    wrap.append(btn("Sí, borrar", "danger", async () => {
      const { error } = await sb.from("facturas").delete().eq("id", f.id);
      if (error) { toast("No se pudo borrar"); return; }
      if (f.archivo_path) await sb.storage.from(BUCKET).remove([f.archivo_path]);
      toast("Factura borrada"); loadFacturas();
    }), btn("Cancelar", "ghost", render));
    box.replaceChildren(wrap);
  }

  $("export").addEventListener("click", () => {
    const list = filtered();
    const esc = (v) => { const s = String(v ?? ""); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
    const lines = [["Fecha", "Miembro", "Factura", "Subtotal", "ITBMS", "Total", "Estado BNI Connect", "Notas"].join(",")]
      .concat(list.map((f) => [f.fecha, f.miembro_nombre, f.numero, num(f.subtotal).toFixed(2), num(f.itbms).toFixed(2), num(f.total).toFixed(2), f.estado, f.notas].map(esc).join(",")));
    const blob = new Blob(["﻿" + lines.join("\n")], { type: "text/csv;charset=utf-8" });
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = "facturas-cakefit-" + ($("r-mes").value || "todas") + ".csv";
    document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  });

  /* ============ ajustes (admin) ============ */
  $("pins-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const m = $("p-m").value.trim(), a = $("p-a").value.trim(), st = $("pins-status");
    if (!m && !a) { st.className = "status err"; st.textContent = "Escribe al menos un PIN nuevo."; return; }
    if ((m && m.length < 4) || (a && a.length < 6)) { st.className = "status err"; st.textContent = "PIN de miembros: mínimo 4. PIN de admin: mínimo 6."; return; }
    const { error } = await sb.rpc("cambiar_pins", { p_pin_miembro: m || null, p_pin_admin: a || null });
    st.className = "status " + (error ? "err" : "ok"); st.textContent = error ? errMsg(error) : "PINs actualizados.";
    if (!error) { $("p-m").value = ""; $("p-a").value = ""; }
  });

  async function loadPeople() {
    const { data, error } = await sb.from("miembros").select("user_id,nombre,rol,creado_en").order("nombre");
    const tb = $("people"); tb.replaceChildren();
    if (error || !data) { tb.append(emptyRow(4, "No se pudo cargar la lista.")); return; }
    data.forEach((p) => {
      const tr = document.createElement("tr");
      tr.append(td(p.nombre + (p.user_id === me.user_id ? " (tú)" : "")), td(p.rol === "admin" ? "Admin" : "Miembro"), td(fechaLabel(p.creado_en.slice(0, 10))));
      const ca = document.createElement("td");
      if (p.user_id !== me.user_id) ca.append(btn("Quitar acceso", "ghost danger", async () => {
        const { error: e } = await sb.from("miembros").delete().eq("user_id", p.user_id);
        if (e) toast("No se pudo quitar"); else { toast("Acceso quitado"); loadPeople(); }
      }));
      tr.append(ca); tb.append(tr);
    });
  }

  boot();
})();
