/* Einrichtungsassistent für die Erstinbetriebnahme.
 * Nutzt window.App (api, state, gcode, toast, …) aus app.js. */
"use strict";

class SetupWizard {
  constructor() {
    this.dlg = document.getElementById("wizard");
    this.body = document.getElementById("wizard-body");
    this.stepsEl = document.getElementById("wizard-steps");
    this.logEl = document.getElementById("wizard-log");
    this.btnBack = document.getElementById("wizard-back");
    this.btnSkip = document.getElementById("wizard-skip");
    this.btnNext = document.getElementById("wizard-next");
    this.busy = false;
    this.idx = 0;
    this.steps = [
      { id: "welcome", title: "Willkommen", render: (b) => this.stepWelcome(b), next: () => this.saveWelcome() },
      { id: "account", title: "Konto", render: (b) => this.stepAccount(b), next: () => this.saveAccount(), skip: true },
      { id: "selftest", title: "Selbsttest", render: (b) => this.stepSelftest(b), skip: true },
      { id: "pid", title: "Heizungen", render: (b) => this.stepPid(b), skip: true },
      { id: "zoffset", title: "Düsenabstand", render: (b) => this.stepZ(b), next: () => this.saveZ(), skip: true },
      { id: "mesh", title: "Bett", render: (b) => this.stepMesh(b), skip: true },
      { id: "extras", title: "Kamera & Co.", render: (b) => this.stepExtras(b), skip: true },
      { id: "done", title: "Fertig", render: (b) => this.stepDone(b), next: () => this.finish() },
    ];
    this.btnBack.onclick = () => this.go(this.idx - 1);
    this.btnSkip.onclick = () => this.go(this.idx + 1);
    this.btnNext.onclick = async () => {
      const step = this.steps[this.idx];
      if (step.next) {
        this.setBusy(true);
        let ok = false;
        try { ok = await step.next(); } catch (e) { App.toast(e.message, true); }
        this.setBusy(false);
        if (ok === false) return;
      }
      if (this.idx === this.steps.length - 1) this.dlg.close();
      else this.go(this.idx + 1);
    };
    this.dlg.addEventListener("cancel", (e) => { if (this.busy) e.preventDefault(); });
  }

  open() { this.idx = 0; this.render(); if (!this.dlg.open) this.dlg.showModal(); }
  go(i) { if (this.busy) return; this.idx = Math.max(0, Math.min(i, this.steps.length - 1)); this.render(); }

  render() {
    this.stepsEl.innerHTML = this.steps.map((s, i) =>
      `<li class="${i === this.idx ? "current" : i < this.idx ? "done" : ""}">${s.title}</li>`).join("");
    const step = this.steps[this.idx];
    this.body.innerHTML = "";
    this.logEl.hidden = true;
    this.logEl.textContent = "";
    step.render(this.body);
    this.btnBack.hidden = this.idx === 0;
    this.btnSkip.hidden = !step.skip;
    this.btnNext.textContent = this.idx === this.steps.length - 1 ? "Abschließen" : "Weiter";
  }

  setBusy(b) {
    this.busy = b;
    [this.btnBack, this.btnSkip, this.btnNext].forEach((x) => (x.disabled = b));
    this.body.querySelectorAll("button").forEach((x) => (x.disabled = b));
  }

  onGcode(line) {
    const m = /z_offset: (-?[\d.]+)/.exec(line);
    if (m) this.lastZOffset = parseFloat(m[1]);
    if (!this.dlg.open || this.logEl.hidden) return;
    this.logEl.textContent += line + "\n";
    this.logEl.scrollTop = this.logEl.scrollHeight;
  }

  /** G-Code ausführen und warten, bis Klipper fertig ist. */
  async run(script, label) {
    this.logEl.hidden = false;
    this.logEl.textContent += "> " + (label || script) + "\n";
    this.setBusy(true);
    try { await App.api.gcode(script); return true; }
    catch (e) {
      // SAVE_CONFIG startet Klipper neu – die Verbindung reißt dabei planmäßig ab
      if (/SAVE_CONFIG/.test(script) && /disconnect|shutdown|restart|getrennt/i.test(e.message)) {
        this.logEl.textContent += "Gespeichert – Klipper startet neu …\n";
        return true;
      }
      this.logEl.textContent += "Fehler: " + e.message + "\n";
      return false;
    }
    finally { this.setBusy(false); }
  }

  html(b, markup) { b.insertAdjacentHTML("beforeend", markup); }
  btn(b, label, fn, cls) {
    const el = document.createElement("button");
    el.className = "btn " + (cls || ""); el.textContent = label; el.type = "button";
    el.onclick = fn; b.appendChild(el); return el;
  }

  // ----------------------------------------------------------------- Schritte
  stepWelcome(b) {
    this.html(b, `<p>Willkommen beim <b>MonolithONE</b>! Der Assistent führt in wenigen Minuten durch die
      Erstinbetriebnahme. Jeder Schritt außer diesem lässt sich überspringen und später wiederholen.</p>
      <label class="label" for="wz-name">Name des Druckers</label>
      <input id="wz-name" type="text" maxlength="40" value="${escapeHtml(App.settings.name || "MonolithONE")}">`);
  }
  async saveWelcome() {
    const name = document.getElementById("wz-name").value.trim() || "MonolithONE";
    await App.saveSettings({ name });
    return true;
  }

  stepAccount(b) {
    if (App.loginRequired) {
      this.html(b, `<p>Es gibt bereits Benutzerkonten – die Anmeldung ist aktiv. Weitere Benutzer
        legst du unter <b>Einstellungen → Benutzer &amp; Rechte</b> an.</p>`);
      return;
    }
    this.html(b, `<p>Lege ein <b>Admin-Konto</b> an. Danach braucht jeder im Netzwerk eine Anmeldung,
      um den Drucker zu bedienen.</p>
      <p class="muted small">Ohne Konto hat jeder im selben Netzwerk vollen Zugriff. Das ist nur im
      privaten Heimnetz vertretbar.</p>
      <div class="stack">
        <input id="wz-user" type="text" placeholder="Benutzername" autocomplete="username">
        <input id="wz-pass" type="password" placeholder="Passwort (mind. 8 Zeichen)" autocomplete="new-password">
        <input id="wz-pass2" type="password" placeholder="Passwort wiederholen" autocomplete="new-password">
      </div>`);
  }
  async saveAccount() {
    if (App.loginRequired) return true;
    const u = document.getElementById("wz-user").value.trim();
    const p = document.getElementById("wz-pass").value;
    if (!u && !p) { App.toast("Kein Konto angelegt – Zugriff bleibt offen."); return true; }
    if (p.length < 8) throw new Error("Passwort muss mindestens 8 Zeichen haben");
    if (p !== document.getElementById("wz-pass2").value) throw new Error("Passwörter stimmen nicht überein");
    await App.createFirstAdmin(u, p);
    return true;
  }

  stepSelftest(b) {
    this.html(b, `<p>Prüft, ob alle Temperaturfühler plausible Werte liefern und alle Mikrocontroller verbunden sind.</p>
      <div id="wz-st-result" class="muted">Noch nicht ausgeführt.</div>`);
    const show = () => {
      const m = App.state.monolith;
      const el = document.getElementById("wz-st-result");
      if (!m || !el || m.selftest_state === "not_run") return;
      el.className = m.selftest_state === "passed" ? "ok-text" : "err-text";
      el.innerHTML = `<b>${m.selftest_state === "passed" ? "Bestanden ✓" : "Fehlgeschlagen ✗"}</b><br>` +
        (m.selftest_messages || []).map(escapeHtml).join("<br>");
    };
    this.btn(b, "Selbsttest starten", async () => { await this.run("MONOLITH_SELFTEST"); show(); }, "btn-primary");
    show();
  }

  stepPid(b) {
    this.html(b, `<p>Die Heizungen werden eingemessen, damit sie ihre Temperatur ruhig halten.
      Das dauert je 3–5 Minuten. Der Drucker wird dabei heiß – nichts berühren.</p>
      <p class="muted small">Am Ende wird die Konfiguration gespeichert; Klipper startet dabei kurz neu.</p>`);
    const row = document.createElement("div"); row.className = "row"; b.appendChild(row);
    let done = false;
    this.btn(row, "Düse einmessen (210 °C)", async () => {
      done = (await this.run("PID_CALIBRATE HEATER=extruder TARGET=210")) || done;
    });
    this.btn(row, "Bett einmessen (60 °C)", async () => {
      done = (await this.run("PID_CALIBRATE HEATER=heater_bed TARGET=60")) || done;
    });
    this.btn(row, "Speichern", async () => {
      if (!done) { App.toast("Erst eine Heizung einmessen."); return; }
      await this.run("SAVE_CONFIG");
    }, "btn-primary");
  }

  stepZ(b) {
    this.html(b, `<ol class="small">
        <li>Ein Blatt Papier unter die Düse legen.</li>
        <li><b>Starten</b> – der Drucker heizt das Bett auf 60 °C (es dehnt sich warm aus), referenziert und fährt die Düse über die Bettmitte.</li>
        <li>Mit den Pfeilen absenken, bis das Papier beim Hin- und Herschieben leicht schleift.</li>
        <li><b>Übernehmen</b>, dann <b>Weiter</b> (speichert, Klipper startet kurz neu).</li>
      </ol>
      <p class="mono" id="wz-z">Z: –</p>`);
    const row = document.createElement("div"); row.className = "row"; b.appendChild(row);
    // wie Kalibrierung → Z-Offset: warm messen, ohne alten Offset und ohne Netz
    this.btn(row, "Starten", () => this.run("SET_GCODE_OFFSET Z=0\nBED_MESH_CLEAR\nM140 S60\nM104 S150\nG28\nM190 S60\nM109 S150\nPROBE_CALIBRATE",
      "Aufheizen + G28 + PROBE_CALIBRATE"), "btn-primary");
    const row2 = document.createElement("div"); row2.className = "row"; b.appendChild(row2);
    for (const d of [-0.1, -0.025, 0.025, 0.1]) {
      this.btn(row2, (d > 0 ? "▲ +" : "▼ ") + d.toFixed(3).replace(".", ","), () => App.api.gcode(`TESTZ Z=${d}`).catch((e) => App.toast(e.message, true)));
    }
    const row3 = document.createElement("div"); row3.className = "row"; b.appendChild(row3);
    this.btn(row3, "Übernehmen", async () => { if (await this.run("ACCEPT")) this.zAccepted = true; }, "btn-primary");
    this.btn(row3, "Abbrechen", () => this.run("ABORT"));
    this.zAccepted = false;
    this.lastZOffset = null;
    this.updateZ = () => {
      const el = document.getElementById("wz-z"), mp = App.state.manual_probe;
      if (el && mp) el.textContent = mp.is_active ? `Z: ${(mp.z_position ?? 0).toFixed(3)} mm (aktiv)` : "Z: –";
    };
    this.updateZ();
  }
  async saveZ() {
    if (!this.zAccepted) return true;          // nichts zu speichern
    if (this.lastZOffset != null && (this.lastZOffset <= 0 || this.lastZOffset > 8)) {
      this.zAccepted = false;
      throw new Error(`Ergebnis unplausibel (Z-Offset ${this.lastZOffset} mm) – nicht gespeichert. ` +
        "Bitte erneut starten und die Düse mit ▼ bis aufs Papier absenken.");
    }
    this.logEl.hidden = false;
    return this.run("SAVE_CONFIG");
  }

  stepMesh(b) {
    this.html(b, `<p>Das Bett wird an vielen Punkten vermessen. Kleine Unebenheiten gleicht der Drucker
      danach automatisch aus. Dauer: etwa 2–5 Minuten.</p>`);
    this.btn(b, "Bett vermessen und speichern", async () => {
      if (await this.run("MONOLITH_MESH")) {
        await this.run("BED_MESH_PROFILE SAVE=default");
        await this.run("SAVE_CONFIG");
      }
    }, "btn-primary");
  }

  stepExtras(b) {
    const cams = App.webcams.length;
    this.html(b, `<p><b>Kamera:</b> ${cams ? `${cams} Kamera(s) eingerichtet ✓` :
      "Noch keine Kamera. Ist eine USB- oder Pi-Kamera angeschlossen, hier hinzufügen."}</p>`);
    if (!cams) {
      this.btn(b, "Kamera am Drucker hinzufügen", async () => {
        try {
          await App.saveWebcam({ name: "Bauraum", stream_url: "/webcam/?action=stream",
                                 snapshot_url: "/webcam/?action=snapshot" });
          App.toast("Kamera hinzugefügt");
          this.render();
        } catch (e) { App.toast(e.message, true); }
      });
    }
    this.html(b, `<p style="margin-top:16px"><b>Benachrichtigungen</b> aufs Handy (Druck fertig, Fehler)
      richtest du unter <b>Einstellungen → Benachrichtigungen</b> ein.</p>
      <p><b>Spulen</b> verwaltest du im Tab <b>Spulen</b>.</p>
      <p><b>Input Shaper und Pressure Advance</b> stellst du im Tab <b>Kalibrierung</b> ein – das bringt saubere Ecken
      und höhere Geschwindigkeit.</p>`);
  }

  stepDone(b) {
    this.html(b, `<p>Geschafft – der MonolithONE ist bereit. 🎉</p>
      <p class="muted">Den Assistenten kannst du jederzeit unter <b>Einstellungen → Einrichtung</b> erneut starten.</p>`);
  }
  async finish() {
    await App.saveSettings({ setup_done: true, setup_date: new Date().toISOString() });
    App.toast("Einrichtung abgeschlossen");
    return true;
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

window.SetupWizard = SetupWizard;
window.escapeHtml = escapeHtml;
