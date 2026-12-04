/**
 * Worker del sito Indisciplinato.
 * Le pagine statiche in public/ sono servite direttamente da Cloudflare (Workers Static Assets);
 * questo script risponde solo a /api/* (vedi "run_worker_first" in wrangler.jsonc).
 *
 * /api/captcha            GET  -> { domanda, token }            domanda di verifica firmata
 * /api/idee               GET  -> { idee: [...] }               idee visibili, dalla più recente
 * /api/idee               POST -> { ok } | { ok:false, errore } nuova idea (captcha + controlli)
 * /api/idee/nascondi      POST { id, chiave }                   moderazione (serve il secret ADMIN_KEY)
 * /api/idee/mostra        POST { id, chiave }
 * /api/proposte           GET  -> { proposte: [...] }           disposizioni della mappa inviate dalla pagina Michelerio
 * /api/proposte           POST -> { ok, id } | { ok:false, errore } nuova disposizione (captcha + controlli)
 * /api/proposte/nascondi  POST { id, chiave }                   moderazione (serve il secret ADMIN_KEY)
 * /api/proposte/mostra    POST { id, chiave }
 * /api/cad                GET  -> { cad: [...] }                file CAD caricati dalla pagina Michelerio (nome, tipo, anteprima)
 * /api/cad                POST multipart: file, nome, anteprima + controlli anti-spam -> { ok, id }
 * /api/cad/file?id=N      GET  -> il file, da scaricare
 * /api/cad/nascondi       POST { id, chiave }                   moderazione (serve il secret ADMIN_KEY)
 * /api/cad/mostra         POST { id, chiave }
 * /api/disponibilita      POST -> { ok } | { ok:false, errore } disponibilità dei produttori per sabato/domenica 2027
 * /api/disponibilita/elenco?t=TOKEN  GET -> { risposte: [...] } per la pagina riservata /disponibilita-95f986c475/
 *
 * I dati stanno in un Durable Object con database SQLite: niente da configurare a mano.
 */

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      const stub = env.IDEE.get(env.IDEE.idFromName("michelerio"));
      return stub.fetch(request);
    }
    return env.ASSETS.fetch(request);
  },
};

const IDEE_INIZIALI = [ // idee emerse all'incontro con il Liceo Artistico (10 novembre 2026)
  { data: "2026-11-10T15:00:00.000Z", nome: "Incontro con il Liceo Artistico", idea: "Inserire nella mappa anche un percorso." },
  { data: "2026-11-10T15:01:00.000Z", nome: "Incontro con il Liceo Artistico", idea: "Aggiungere un racconto audio non descrittivo." },
];

const json = (o, status = 200) => new Response(JSON.stringify(o), {
  status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex" },
});
const errore = (msg, status = 200) => json({ ok: false, errore: msg }, status);
const b64url = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
// token della pagina riservata con le risposte (stesso modello delle altre pagine riservate: chi ha il link vede)
const TOKEN_DISPONIBILITA = "d8bcafbfae805b1ebd249ed9";
// file CAD: fino a 10 MB, salvati a pezzi da 1 MB nel database del Durable Object
const CAD_MAX = 10 * 1024 * 1024, CAD_PEZZO = 1024 * 1024;
const CAD_TIPI = { dwg: "application/acad", dxf: "application/dxf", pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg" };
const pulisci = (s, max) => String(s ?? "").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").trim().slice(0, max);

export class Idee {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.sql = state.storage.sql;
    this.chiave = null;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS idee (
      id INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT NOT NULL, nome TEXT NOT NULL DEFAULT '',
      idea TEXT NOT NULL, visibile INTEGER NOT NULL DEFAULT 1, ip TEXT NOT NULL DEFAULT '')`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS usati (firma TEXT PRIMARY KEY, ts INTEGER NOT NULL)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS disponibilita (
      id INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT NOT NULL, azienda TEXT NOT NULL, referente TEXT NOT NULL DEFAULT '',
      contatto TEXT NOT NULL DEFAULT '', sabato INTEGER NOT NULL DEFAULT 0, domenica INTEGER NOT NULL DEFAULT 0,
      motivo TEXT NOT NULL DEFAULT '', ip TEXT NOT NULL DEFAULT '')`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS proposte (
      id INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT NOT NULL, nome TEXT NOT NULL DEFAULT '', titolo TEXT NOT NULL DEFAULT '',
      nota TEXT NOT NULL DEFAULT '', blocchi TEXT NOT NULL, visibile INTEGER NOT NULL DEFAULT 1, ip TEXT NOT NULL DEFAULT '')`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS cad (
      id INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT NOT NULL, nome TEXT NOT NULL, file TEXT NOT NULL, tipo TEXT NOT NULL,
      bytes INTEGER NOT NULL, anteprima TEXT NOT NULL DEFAULT '', visibile INTEGER NOT NULL DEFAULT 1, ip TEXT NOT NULL DEFAULT '')`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS cad_parti (cad_id INTEGER NOT NULL, n INTEGER NOT NULL, dati BLOB NOT NULL, PRIMARY KEY (cad_id, n))`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS conf (k TEXT PRIMARY KEY, v TEXT NOT NULL)`);
    if (!this.conf("semi-1")) {
      for (const i of IDEE_INIZIALI) this.sql.exec("INSERT INTO idee (data, nome, idea) VALUES (?, ?, ?)", i.data, i.nome, i.idea);
      this.setConf("semi-1", "1");
    }
  }

  conf(k) { const r = this.sql.exec("SELECT v FROM conf WHERE k = ?", k).toArray(); return r.length ? r[0].v : null; }
  setConf(k, v) { this.sql.exec("INSERT OR REPLACE INTO conf (k, v) VALUES (?, ?)", k, v); }

  async hmac(testo) {
    if (!this.chiave) {
      let s = this.conf("segreto");
      if (!s) {
        s = [...crypto.getRandomValues(new Uint8Array(32))].map(b => b.toString(16).padStart(2, "0")).join("");
        this.setConf("segreto", s);
      }
      this.chiave = await crypto.subtle.importKey("raw", new TextEncoder().encode(s), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    }
    return b64url(await crypto.subtle.sign("HMAC", this.chiave, new TextEncoder().encode(testo)));
  }

  async fetch(request) {
    const url = new URL(request.url);
    const p = url.pathname.replace(/\/+$/, "");
    try {
      if (request.method === "GET" && p === "/api/captcha") return this.captcha();
      if (request.method === "GET" && p === "/api/idee") return this.elenco();
      if (request.method === "GET" && p === "/api/proposte") return this.elencoProposte();
      if (request.method === "GET" && p === "/api/disponibilita/elenco") return this.elencoDisponibilita(url);
      if (request.method === "GET" && p === "/api/cad") return this.elencoCad();
      if (request.method === "GET" && p === "/api/cad/file") return this.fileCad(url);
      if (request.method === "POST" && p === "/api/cad") return this.nuovoCad(request);
      if (request.method === "POST") {
        const testo = await request.text();
        if (testo.length > 60000) return errore("Richiesta troppo grande.", 413);
        let dati;
        try { dati = JSON.parse(testo); } catch { return errore("Richiesta non valida.", 400); }
        if (p === "/api/idee") return this.nuova(dati, request);
        if (p === "/api/disponibilita") return this.nuovaDisponibilita(dati, request);
        if (p === "/api/proposte") return this.nuovaProposta(dati, request);
        if (p === "/api/cad/nascondi") return this.visibilita(dati, 0, "cad");
        if (p === "/api/cad/mostra") return this.visibilita(dati, 1, "cad");
        if (p === "/api/proposte/nascondi") return this.visibilita(dati, 0, "proposte");
        if (p === "/api/proposte/mostra") return this.visibilita(dati, 1, "proposte");
        if (p === "/api/idee/nascondi") return this.visibilita(dati, 0);
        if (p === "/api/idee/mostra") return this.visibilita(dati, 1);
      }
      return errore("Non trovato.", 404);
    } catch (e) {
      return errore("Errore interno, riprova.", 500);
    }
  }

  async captcha() {
    const a = 2 + Math.floor(Math.random() * 9), b = 1 + Math.floor(Math.random() * 9);
    const somma = a === b || Math.random() < 0.5;
    const ris = somma ? a + b : Math.max(a, b) - Math.min(a, b);
    const domanda = somma ? `${a} + ${b}` : `${Math.max(a, b)} − ${Math.min(a, b)}`;
    const ts = Date.now();
    return json({ ok: true, domanda, token: `${ts}.${await this.hmac(`${ris}|${ts}`)}` });
  }

  elenco() {
    const idee = this.sql.exec("SELECT id, data, nome, idea FROM idee WHERE visibile = 1 ORDER BY id DESC LIMIT 300").toArray();
    return json({ ok: true, idee });
  }

  // controlli anti-spam comuni: campo trappola, tempo minimo, domanda di verifica firmata e non riusata
  async verifica(d) {
    if (d.sito) return "Modulo non inviato.";
    if (!(Number(d.tempo) > 3000)) return "Troppo veloce: aspetta qualche secondo e riprova.";

    const [tsTxt, firma] = String(d.token || "").split(".");
    const ts = Number(tsTxt);
    if (!ts || !firma || Date.now() - ts > 30 * 60 * 1000 || ts > Date.now() + 60000) return "Domanda di verifica scaduta: rispondi a quella nuova.";
    const risposta = String(d.risposta ?? "").replace(/\s/g, "");
    if (!/^\d{1,3}$/.test(risposta) || (await this.hmac(`${Number(risposta)}|${ts}`)) !== firma) return "Risposta di verifica sbagliata: riprova con la nuova domanda.";
    this.sql.exec("DELETE FROM usati WHERE ts < ?", Date.now() - 2 * 3600 * 1000);
    if (this.sql.exec("SELECT 1 FROM usati WHERE firma = ?", firma).toArray().length) return "Domanda di verifica già usata: rispondi a quella nuova.";
    this.sql.exec("INSERT INTO usati (firma, ts) VALUES (?, ?)", firma, Date.now());
    return null;
  }

  async nuovaDisponibilita(d, request) {
    const no = await this.verifica(d);
    if (no) return errore(no);
    const azienda = pulisci(d.azienda, 120), referente = pulisci(d.referente, 80), contatto = pulisci(d.contatto, 120), motivo = pulisci(d.motivo, 1200);
    if (azienda.length < 2) return errore("Scrivi il nome della tua azienda.");
    if (referente.length < 2) return errore("Scrivi il nome del referente.");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contatto) && contatto.replace(/\D/g, "").length < 6) return errore("Scrivi un'email o un numero di telefono valido.");
    const ip = await this.hmac("ip|" + (request.headers.get("CF-Connecting-IP") || ""));
    const ora = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    if (this.sql.exec("SELECT COUNT(*) AS n FROM disponibilita WHERE ip = ? AND data > ?", ip, ora).toArray()[0].n >= 10) return errore("Troppi invii in poco tempo: riprova tra qualche minuto.");
    this.sql.exec("INSERT INTO disponibilita (data, azienda, referente, contatto, sabato, domenica, motivo, ip) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      new Date().toISOString(), azienda, referente, contatto, d.sabato ? 1 : 0, d.domenica ? 1 : 0, motivo, ip);
    return json({ ok: true });
  }

  elencoDisponibilita(url) {
    if (url.searchParams.get("t") !== TOKEN_DISPONIBILITA) return errore("Non autorizzato.", 403);
    const risposte = this.sql.exec("SELECT id, data, azienda, referente, contatto, sabato, domenica, motivo FROM disponibilita ORDER BY id DESC LIMIT 1000").toArray();
    return json({ ok: true, risposte });
  }

  async nuova(d, request) {
    const no = await this.verifica(d);
    if (no) return errore(no);

    const idea = pulisci(d.idea, 800), nome = pulisci(d.nome, 60);
    if (idea.length < 5) return errore("L'idea è troppo corta.");
    if ((idea.match(/https?:\/\//gi) || []).length > 2) return errore("Troppi link nel testo.");

    // limite gentile per indirizzo (una classe intera può scrivere dalla stessa rete)
    const ip = await this.hmac("ip|" + (request.headers.get("CF-Connecting-IP") || ""));
    const dieciMin = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const recenti = this.sql.exec("SELECT COUNT(*) AS n FROM idee WHERE ip = ? AND data > ?", ip, dieciMin).toArray()[0].n;
    if (recenti >= 30) return errore("Troppe idee in poco tempo da questa rete: riprova tra qualche minuto.");

    this.sql.exec("INSERT INTO idee (data, nome, idea, ip) VALUES (?, ?, ?, ?)", new Date().toISOString(), nome, idea, ip);
    return json({ ok: true });
  }

  elencoProposte() {
    const righe = this.sql.exec("SELECT id, data, nome, titolo, nota, blocchi FROM proposte WHERE visibile = 1 ORDER BY id DESC LIMIT 200").toArray();
    const proposte = righe.map(r => { let blocchi = []; try { blocchi = JSON.parse(r.blocchi); } catch {} return { ...r, blocchi }; });
    return json({ ok: true, proposte });
  }

  async nuovaProposta(d, request) {
    const no = await this.verifica(d);
    if (no) return errore(no);
    const nome = pulisci(d.nome, 60), titolo = pulisci(d.titolo, 80), nota = pulisci(d.nota, 600);
    if (nome.length < 2) return errore("Scrivi il tuo nome (o quello del gruppo).");
    const arr = Array.isArray(d.blocchi) ? d.blocchi : null;
    if (!arr || !arr.length) return errore("La mappa è vuota: aggiungi almeno un blocco.");
    if (arr.length > 120) return errore("Troppi blocchi (massimo 120).");
    const num = (v, a, b) => Number.isFinite(+v) && +v >= a && +v <= b;
    const blocchi = [];
    for (const b of arr) {
      if (!b || typeof b.nome !== "string" || !/^#[0-9a-f]{6}$/i.test(b.c || "")) return errore("Mappa non valida.");
      if (!num(b.x, -20, 60) || !num(b.y, -20, 60) || !num(b.w, 0.1, 40) || !num(b.d, 0.1, 40) || !num(b.h, 0.05, 5)) return errore("Mappa non valida: misure fuori dal cortile.");
      const r = v => Math.round(+v * 100) / 100;
      blocchi.push({ nome: pulisci(b.nome, 40) || "Senza nome", c: b.c.toLowerCase(), x: r(b.x), y: r(b.y), w: r(b.w), d: r(b.d), h: r(b.h), ...(b.tav === "vino" || b.tav === "cibo" ? { tav: b.tav } : {}) });
    }
    const ip = await this.hmac("ip|" + (request.headers.get("CF-Connecting-IP") || ""));
    const dieciMin = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    if (this.sql.exec("SELECT COUNT(*) AS n FROM proposte WHERE ip = ? AND data > ?", ip, dieciMin).toArray()[0].n >= 40) return errore("Troppe proposte in poco tempo da questa rete: riprova tra qualche minuto.");
    this.sql.exec("INSERT INTO proposte (data, nome, titolo, nota, blocchi, ip) VALUES (?, ?, ?, ?, ?, ?)",
      new Date().toISOString(), nome, titolo, nota, JSON.stringify(blocchi), ip);
    const id = this.sql.exec("SELECT last_insert_rowid() AS id").toArray()[0].id;
    return json({ ok: true, id });
  }

  elencoCad() {
    const cad = this.sql.exec("SELECT id, data, nome, file, tipo, bytes, anteprima FROM cad WHERE visibile = 1 ORDER BY id DESC LIMIT 150").toArray();
    return json({ ok: true, cad });
  }

  async nuovoCad(request) {
    if (Number(request.headers.get("content-length") || 0) > CAD_MAX + 300000) return errore("File troppo grande: massimo 10 MB.", 413);
    let f;
    try { f = await request.formData(); } catch { return errore("Richiesta non valida.", 400); }
    const no = await this.verifica({ sito: f.get("sito"), tempo: f.get("tempo"), token: f.get("token"), risposta: f.get("risposta") });
    if (no) return errore(no);
    const nome = pulisci(f.get("nome"), 60);
    if (nome.length < 2) return errore("Scrivi il tuo nome (o quello del gruppo).");
    const file = f.get("file");
    if (!file || typeof file === "string" || !file.size) return errore("Scegli il file CAD da caricare.");
    if (file.size > CAD_MAX) return errore("File troppo grande: massimo 10 MB.");
    const ext = String(file.name || "").toLowerCase().split(".").pop();
    if (!CAD_TIPI[ext]) return errore("Formato non accettato: carica un file .dwg, .dxf, .pdf, .png o .jpg.");
    const nomeFile = pulisci(String(file.name).replace(/[\\/]/g, "_"), 120) || "disegno." + ext;
    let ant = String(f.get("anteprima") || "");
    if (ant.length > 60000 || !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(ant)) ant = "";
    const ip = await this.hmac("ip|" + (request.headers.get("CF-Connecting-IP") || ""));
    const dieciMin = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    if (this.sql.exec("SELECT COUNT(*) AS n FROM cad WHERE ip = ? AND data > ?", ip, dieciMin).toArray()[0].n >= 20) return errore("Troppi file in poco tempo da questa rete: riprova tra qualche minuto.");
    const buf = new Uint8Array(await file.arrayBuffer());
    this.sql.exec("INSERT INTO cad (data, nome, file, tipo, bytes, anteprima, ip) VALUES (?, ?, ?, ?, ?, ?, ?)", new Date().toISOString(), nome, nomeFile, ext, buf.length, ant, ip);
    const id = this.sql.exec("SELECT last_insert_rowid() AS id").toArray()[0].id;
    for (let i = 0, n = 0; i < buf.length; i += CAD_PEZZO, n++) this.sql.exec("INSERT INTO cad_parti (cad_id, n, dati) VALUES (?, ?, ?)", id, n, buf.slice(i, i + CAD_PEZZO).buffer);
    return json({ ok: true, id });
  }

  fileCad(url) {
    const id = Number(url.searchParams.get("id"));
    const r = this.sql.exec("SELECT file, tipo, bytes FROM cad WHERE id = ? AND visibile = 1", id).toArray()[0];
    if (!r) return errore("File non trovato.", 404);
    const parti = this.sql.exec("SELECT dati FROM cad_parti WHERE cad_id = ? ORDER BY n", id).toArray();
    const out = new Uint8Array(r.bytes);
    let o = 0;
    for (const p of parti) { const a = new Uint8Array(p.dati); out.set(a, o); o += a.length; }
    const ascii = r.file.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
    return new Response(out, { headers: {
      "content-type": CAD_TIPI[r.tipo] || "application/octet-stream",
      "content-disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(r.file)}`,
      "x-content-type-options": "nosniff", "cache-control": "no-store", "x-robots-tag": "noindex",
    } });
  }

  visibilita(d, v, tabella = "idee") {
    const k = this.env.ADMIN_KEY;
    if (!k || d.chiave !== k) return errore("Non autorizzato.", 403);
    const t = ["proposte", "cad"].includes(tabella) ? tabella : "idee";
    this.sql.exec(`UPDATE ${t} SET visibile = ? WHERE id = ?`, v, Number(d.id));
    return json({ ok: true });
  }
}
