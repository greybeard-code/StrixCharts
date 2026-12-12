/**
 * The "Local data" dialog: show order flow from trade files on this computer (history and replay, no live mode).
 *
 * A local symbol is a folder of .csv / .csv.gz trade files plus a name, tick size, value of one point and the time
 * zone of times that have none. "Check folder" shows what the app finds there before anything is saved.
 */
import { localPreview, localRemove, localSave, type LocalPreview, type SymbolInfo } from "./api";

type Symbols = Record<string, SymbolInfo>;

export interface LocalDialogHost {
  symbols(): Symbols;
  /** the symbols changed; `select`: the one just added or edited */
  changed(symbols: Symbols, select?: string): void;
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

export function initLocalDialog(host: LocalDialogHost) {
  const dlg = $("local-dlg"), list = $("local-list"), out = $("local-preview");
  const f = {
    folder: $<HTMLInputElement>("local-folder"), name: $<HTMLInputElement>("local-name"),
    tick: $<HTMLInputElement>("local-tick"), pv: $<HTMLInputElement>("local-pv"), tz: $<HTMLInputElement>("local-tz"),
  };
  const check = $<HTMLButtonElement>("local-check"), save = $<HTMLButtonElement>("local-save");

  const say = (html: string, error = false) => { out.innerHTML = html; out.classList.toggle("error", error); };

  function renderList() {
    const local = Object.entries(host.symbols()).filter(([, s]) => s.source === "local");
    list.innerHTML = local.length
      ? local.map(([name, s]) =>
        `<div class="local-item"><b>${esc(name)}</b><span title="${esc(s.folder ?? "")}">${esc(s.folder ?? "")}</span>` +
        `<button class="btn small" data-edit="${esc(name)}">Edit</button>` +
        `<button class="btn small" data-remove="${esc(name)}" title="Take it out of the app. Your files are not touched.">Remove</button></div>`).join("")
      : "";
    for (const b of list.querySelectorAll<HTMLButtonElement>("[data-edit]")) {
      b.onclick = () => {
        const s = host.symbols()[b.dataset.edit!];
        f.name.value = b.dataset.edit!;
        f.folder.value = s.folder ?? "";
        f.tick.value = String(s.tick);
        f.pv.value = String(s.point_value ?? 1);
        f.tz.value = s.tz ?? "UTC";
        say("");
      };
    }
    for (const b of list.querySelectorAll<HTMLButtonElement>("[data-remove]")) {
      b.onclick = async () => {
        const name = b.dataset.remove!;
        if (b.dataset.sure !== "1") { b.dataset.sure = "1"; b.textContent = "Really remove?"; return; }
        try {
          const r = await localRemove(name);
          host.changed(r.symbols);
          renderList();
          say(`${esc(name)} was removed from the app. Your files are untouched.`);
        } catch (e) { say(esc((e as Error).message), true); }
      };
    }
  }

  function showPreview(p: LocalPreview) {
    const span = p.named_from ? ` File names run from ${p.named_from} to ${p.named_to}.` : "";
    const rows = p.sample.map((r) =>
      `<tr><td>${new Date(r.time_ms).toISOString().replace("T", " ").replace("Z", "")}</td><td>${r.price}</td><td>${r.size}</td><td>${r.aggressor}</td></tr>`).join("");
    say(
      `<b>${p.files.toLocaleString()}</b> file${p.files === 1 ? "" : "s"} found.${span}<br>` +
      `Layout: ${p.format === "databento" ? "Databento trades" : "generic CSV"} ` +
      `(time: ${esc(p.columns.time)}, price: ${esc(p.columns.price)}, size: ${esc(p.columns.size)}, ` +
      `aggressor: ${esc(p.columns.side ?? p.columns.buyer_maker)}).<br>` +
      `First file ${esc(p.first_file)}: ${p.trades_in_first.toLocaleString()} trades` +
      `${p.skipped_in_first ? `, ${p.skipped_in_first.toLocaleString()} rows skipped (no side, or no size / price)` : ""}. ` +
      `Its first trades as the app reads them (UTC):` +
      `<table class="local-sample"><tr><th>Time (UTC)</th><th>Price</th><th>Size</th><th>Aggressor</th></tr>${rows}</table>` +
      (p.tick_guess ? `Smallest price step in that file: <b>${p.tick_guess}</b>.` : ""));
    if (!f.tick.value.trim() && p.tick_guess) f.tick.value = String(p.tick_guess);
  }

  check.onclick = async () => {
    if (!f.folder.value.trim()) return say("Type or paste the folder that holds the trade files.", true);
    check.disabled = true;
    say("Reading the first file...");
    try { showPreview(await localPreview(f.folder.value, f.tz.value || "UTC")); }
    catch (e) { say(esc((e as Error).message), true); }
    check.disabled = false;
  };

  save.onclick = async () => {
    const tick = Number(f.tick.value.replace(",", ".")), pv = Number((f.pv.value || "1").replace(",", "."));
    if (!f.folder.value.trim()) return say("Type or paste the folder that holds the trade files.", true);
    if (!f.name.value.trim()) return say("Give it a name, for example NQ.", true);
    if (!(tick > 0)) return say("Type the tick size (the smallest price step), for example 0.25. Check folder suggests one.", true);
    if (!(pv > 0)) return say("The value of 1 point must be a positive number (1 if you do not need it).", true);
    save.disabled = true;
    say("Checking the folder...");
    try {
      const r = await localSave({ name: f.name.value, folder: f.folder.value, tick, point_value: pv, tz: f.tz.value || "UTC" });
      host.changed(r.symbols, r.symbol);
      renderList();
      say(`<b>${esc(r.symbol)}</b> is ready: it is selected in the Symbol list. Pick the days and press Load.`);
    } catch (e) { say(esc((e as Error).message), true); }
    save.disabled = false;
  };

  const close = () => dlg.classList.add("hidden");
  $("local-close").onclick = close;
  dlg.addEventListener("pointerdown", (e) => { if (e.target === dlg) close(); });
  dlg.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Escape") close(); });

  return {
    open() {
      renderList();
      say("");
      dlg.classList.remove("hidden");
      f.folder.focus();
    },
  };
}
