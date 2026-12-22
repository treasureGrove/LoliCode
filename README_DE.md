<h1 align="center">LoliCode</h1>

<p align="center"><strong>Eine KI-Programmierumgebung mit Anime-Begleiterin auf dem Desktop.</strong><br>
Verbinde dein bevorzugtes Modell, öffne ein Projekt und prüfe die Änderungen und Testergebnisse des Agenten.</p>

<p align="center">
  <strong><a href="https://lolicode.com/#download">Für Windows x64 herunterladen</a></strong><br>
  <a href="https://github.com/treasureGrove/LoliCode-Releases/releases/latest">Installer und portable ZIP auf GitHub</a> ·
  <a href="https://lolicode.com/#film">Demo ansehen</a> ·
  <a href="docs/README.md">Dokumentation</a>
</p>

<p align="center">
  <a href="README.md">English</a> · <a href="README_ZH.md">简体中文</a> · <a href="README_JA.md">日本語</a>
</p>

<p align="center">
  <a href="https://lolicode.com/#film"><img src="docs/images/lolicode/companion-tour-still.webp" width="760" alt="LoliCode-Demo mit der Desktop-Begleiterin 小笨狗 ansehen"></a>
</p>

<p align="center">Wenn dir LoliCode gefällt, kannst du es oben im Repository mit <strong>Star</strong> speichern.</p>

## Bereits verfügbar

Übergib ein GitHub-Issue an [Loli Secretary (Chinesisch)](docs/guides/lolicode-secretary.md). Der Agent bearbeitet es in einem eigenen Git-Worktree. Du gibst angeforderte Aktionen frei, prüfst die Änderungen und kannst anschließend einen Pull Request als Entwurf erstellen.

- **Ein zentraler Agent:** gestreamte Gespräche, Projektdateien, Terminalwerkzeuge, Berechtigungsabfragen, Rückfragen und Auswahlmöglichkeiten, Abbruch, Gesprächsverlauf und Änderungsansicht.
- **Gemeinsame Modelle und Zugänge:** API-Anbieter, unterstützte Kontoanmeldungen, Modellverzeichnisse und verfügbare Modelloptionen verwalten. Kontextgrenzen und Denkstufen hängen von den Angaben und Fähigkeiten des jeweiligen Dienstes ab.
- **Zentrale Konfiguration:** Gemeinsame Modelle für unterstützte Werkzeuge wie WorkBuddy, DeepSeek Harness, ZCode und MiMo einrichten, bestehende Einstellungen erhalten und Ergebnisse pro Werkzeug anzeigen.
- **Gedächtnis und wiederkehrende Aufgaben:** Lokale persönliche und Projekt-Erinnerungen bearbeiten oder deaktivieren, Markdown-Abläufe speichern und geplante oder Leerlauf-Aufgaben ausführen. Geprüfte CLI-Skills werden bei Bedarf geladen; CLI-Werkzeuge und Konten benötigen eine separate Einrichtung. Allgemeine JS/MCP-Plugins werden noch nicht ausgeführt.
- **Ein Desktop mit Charakter:** Anime-Design, ein rosahaariges Chibi-Maskottchen, kompakte Werkzeugfortschritte und Dateivorschau in einer Seitenleiste.
- **Verbrauch und Updates:** erfasste Nutzung anzeigen und eigenständige LoliCode-Updates prüfen. Das Community-Konto ist von den Konten der Modellanbieter getrennt.

Die mitgelieferte Laufzeit **DeepSeek Harness** führt die Agentenaufgaben aus. **Tauri 2 und Rust** stellen die Werkzeuge und den Modellzugang bereit. Die Oberfläche ist in **React und TypeScript** geschrieben. [Architektur (Chinesisch)](ARCHITECTURE.md)

Windows, macOS und Linux sind Zielplattformen. Derzeit sind **Windows-x64-NSIS-Installer und portable ZIPs** veröffentlicht; Pakete für macOS und Linux stehen noch aus. Der geprüfte Umfang steht in den jeweiligen Versionshinweisen.

## Installation und erster Start

1. Ein passendes Paket von der [LoliCode-Downloadseite](https://lolicode.com/) herunterladen.
2. In der Modell- und Zugangsverwaltung einen Zugang hinzufügen und ein Modell auswählen.
3. Im Arbeitsbereich einen Projektordner öffnen, eine Aufgabe beschreiben und Berechtigungen sowie Änderungen prüfen.

Updates lassen sich über das Avatar-Menü unten links oder den Update-Eintrag prüfen. Die installierte Ausgabe verwendet das [signierte LoliCode-Update-Manifest](https://tools.treasuregrove.art/lolicode/updates/stable.json). Bei portablen Ausgaben die Programmdateien gemäß Downloadseite und Versionshinweisen ersetzen und die eigenen Daten behalten.

LoliCode behält aus Kompatibilitätsgründen das historische Datenverzeichnis `~/.tai-switch` bei. Weitere Hinweise enthält die [Installationsanleitung](docs/user-manual/en/1-getting-started/1.2-installation.md).

## Geplante Erweiterungen

**UE-Werkzeuge** und **Tavern-artige Charaktergespräche** sollen als gleichrangige Anwendungen ausgewählte Fähigkeiten desselben Haupt-Agenten nutzen. Erweiterte Gedächtnisanbieter, Sprache, weitere Maskottchen-Interaktionen und das leichte, auf Frontend und 3D ausgerichtete Modell **sillyDog** sind weitere Entwicklungsziele.

Diese Funktionen sind noch nicht vollständig ausgeliefert. Wir binden gezielte Fähigkeiten und Komponenten ein. Die vollständigen Programme der Referenzprojekte werden dadurch nicht automatisch übernommen. Siehe [Produktvision](docs/guides/lolicode-product-vision.md), [erster Meilenstein](docs/guides/lolicode-phase-one-plan.md) und [Funktions- und Quellenverzeichnis](docs/guides/lolicode-platform-capabilities.json).

## Lokal entwickeln

Für die Codepflege: [Architektur und Verzeichnisse](ARCHITECTURE.md). [LoliCode.code-workspace](LoliCode.code-workspace) blendet Abhängigkeiten, Build-Ausgaben und Protokolle aus.

Für die lokale Entwicklung brauchst du die in `.node-version` festgelegte Node.js-Version (Harness benötigt mindestens 24.9.0), pnpm 10.12.3, die Rust-Version aus `rust-toolchain.toml` und die [Tauri-Plattformabhängigkeiten](https://v2.tauri.app/start/prerequisites/).

```sh
git clone https://github.com/treasureGrove/LoliCode.git
cd LoliCode
pnpm install --frozen-lockfile
pnpm prepare:harness-runtime
pnpm dev
```

Vite aktualisiert das Frontend während der Entwicklung. Rust-Änderungen bauen und starten den Entwicklungsprozess neu; ein neues Installationspaket ist dafür nicht nötig. Auch den Agent-Crate überwachen:

```sh
pnpm dev --additional-watch-folders ../crates/lolicode-agent
```

Prüfungen stehen im [Beitragsleitfaden](CONTRIBUTING.md), Paketbau und Signierung im [Release-Leitfaden](docs/guides/lolicode-release.md).

## Hilfe, Herkunft und Lizenz

Für Rückmeldungen stehen [LoliCode Issues](https://github.com/treasureGrove/LoliCode/issues), [Support](SUPPORT.md), [Sicherheitsrichtlinie](SECURITY.md) und [Verhaltenskodex](CODE_OF_CONDUCT.md) bereit.

[Community und Konto](https://lolicode.com/all) · [Änderungen](CHANGELOG.md)

Für den eigenen Code von treasureGrove gilt [MIT + NO CLAUDE (MITNC-1.0)](LICENSE).

LoliCode wird unabhängig gepflegt. Die Konfigurationsgrundlage stammt aus CC Switch; die ursprüngliche [MIT-Lizenz](LICENSE), Urheberrechtshinweise und die [Basisrevision](FORK_BASELINE.md) bleiben erhalten. Weitere übernommene Komponenten stehen in den [Drittanbieterhinweisen](THIRD_PARTY_NOTICES.md). Die Nennung eines Referenzprojekts bedeutet keine vollständige Integration oder Plugin-Kompatibilität.
