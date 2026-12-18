# NumWorks Studio

[![CI](https://github.com/Utitouan/numworks-studio/actions/workflows/ci.yml/badge.svg)](https://github.com/Utitouan/numworks-studio/actions/workflows/ci.yml)
[![Deploy Pages](https://github.com/Utitouan/numworks-studio/actions/workflows/deploy.yml/badge.svg)](https://github.com/Utitouan/numworks-studio/actions/workflows/deploy.yml)
[![GitHub Pages](https://img.shields.io/badge/GitHub%20Pages-live-brightgreen)](https://utitouan.github.io/numworks-studio/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

Convertissez vos **vidéos** et **galeries photos** en véritables applications externes **`.nwa`** pour calculatrices NumWorks (N0120 / N0110, Epsilon officiel) — **100 % dans votre navigateur** (GitHub Pages) ou via **serveur local** (tous formats, installation USB directe).

🌐 **Essayez en ligne** : https://utitouan.github.io/numworks-studio/

---

## Fonctionnalités

### Studio Vidéo (codec NWM2 unifié)
- **3 résolutions adaptatives** :
  - `320×240` natif (qualité max, durée courte)
  - `240×180` upscale ×4/3 — images complètes, zéro crop (équilibre durée/qualité)
  - `160×120` upscale ×2 bilinéaire — jusqu'à **24 IPS** ou **plusieurs minutes** dans 2496 Ko flash
- **Optimisation Huffman partagée sans perte** (`docs/jpeg-huff-opt.js`) : économise **10–25 %** de flash, **zéro perte visuelle** (decode bit-for-bit identical)
- **P-Frames tile-delta "propres sans retard"** :
  - Détection per-tile avec pondération perceptuelle (×1.55 dans ombres <64, ×1.22 <104)
  - Garde-fou staleness ≤2 frames (rafraîchit les tiles qui dérivent subtilement)
  - Détecteur global fondu/pan (>46 % tiles changées ou >56 % dérive subtile → I-frame propre)
  - **Jamais de carrés en damier qui traînent**
- **Auto-profiling intelligent** : échantillonne la vidéo réelle → choisit le tier optimal (résolution + FPS + qualité) sans deviner
- Découpage Début/Fin, aperçu temps réel au vrai FPS, sous-titres synchronisés, icône 55×56 personnalisable (arrondie optionnelle, capture depuis vidéo/photo/upload)

### Galerie Photo
- Jusqu'à **100+ photos** avec réorganisation drag-and-drop, légendes, diaporama auto
- Mode **Burst** optionnel : compression P-frame inter-photos pour rafales/timelapses (gain 3×–8×)

### Double moteur
| Moteur | Usage | Dépendances |
|--------|-------|-------------|
| **GitHub Pages** (100 % statique) | Navigateur uniquement, aucun serveur, rien n'en sort | Aucune (WASM-free) |
| **Serveur local** (`server.py`) | Tous formats vidéo (FFmpeg), compilation ARM native, install USB directe | `ffmpeg` + `arm-none-eabi-gcc` + `node`/`nwlink` + Python (`numpy`, `pillow`) |

---

## Démarrage rapide

### Option A — En ligne (recommandé)
Ouvrez https://utitouan.github.io/numworks-studio/ — rien à installer.

### Option B — Serveur local (tous formats + USB)
```bash
# 1. Cloner
git clone https://github.com/Utitouan/numworks-studio.git
cd numworks-studio

# 2. Installer les dépendances (une seule fois)
# Linux / macOS :
./install_deps.sh
# Windows (PowerShell) :
# .\install_deps.ps1

# 3. Lancer
./start.sh
# ou : python server.py
```
Puis ouvrez **http://127.0.0.1:8765**.

> **Besoin d'aide ?** Les scripts `install_deps.sh` / `install_deps.ps1` installent tout automatiquement (FFmpeg, ARM GCC 13.2, Node/nwlink, Python deps) et vérifient l'installation.

---

## Publier votre propre instance GitHub Pages

1. **Fork** ce repo ou créez le vôtre :
   ```bash
   git clone https://github.com/Utitouan/numworks-studio.git
   cd numworks-studio
   git remote rename origin upstream
   git remote add origin https://github.com/<VOTRE_USER>/numworks-studio.git
   git push -u origin main
   ```
2. Sur GitHub : **Settings → Pages → Build and deployment**
   - Source : **Deploy from a branch**
   - Branch : **main** — dossier **`/docs`**
3. Attendez ~1 minute → votre site est en ligne sur `https://<VOTRE_USER>.github.io/numworks-studio/`

Le workflow `.github/workflows/deploy.yml` déploie automatiquement à chaque push sur `main`.

---

## Architecture technique (pour contributeurs)

```
numworks-studio/
├── docs/                    # GitHub Pages (statique)
│   ├── index.html           # UI principale
│   ├── app.js               # Logique UI (dropzones, preview, build)
│   ├── nwa-builder.js       # Builder .nwa pur JS (LZ4 + patch ELF template)
│   ├── jpeg-huff-opt.js     # Optimiseur Huffman partagé (Node)
│   ├── styles.css
│   └── assets/template.nwa  # Template ARM ELF32 relocatable précompilé
├── firmware/                # Firmware NumWorks (C + Makefile)
│   ├── src/main.c           # Player NWM2 (700 lignes, zero-allocation)
│   ├── src/tjpgd.c/.h       # Tiny JPEG Decoder (modifié)
│   ├── Makefile             # Build ARM via nwlink
│   └── package.json         # nwlink + eslint/prettier
├── server.py                # Serveur local Python (1500+ lignes)
│   ├── FFmpeg orchestration (extract, probe, encode)
│   ├── NWM2 encoding (shared DHT, tile-delta P-frames, exact skip frames)
│   ├── Huffman opt bridge (Node subprocess)
│   ├── ARM compilation (make + nwlink)
│   └── HTTP API (/api/build-video, /api/build-gallery, /api/install, /api/health)
├── scripts/                 # Utilitaires CI/test
│   ├── gen_synthetic_video.py
│   ├── gen_test_photos.py
│   ├── verify_build.py
│   └── verify_gallery.py
├── .github/workflows/
│   ├── ci.yml               # Lint, type-check, build firmware, smoke tests
│   └── deploy.yml           # Auto-deploy GitHub Pages
├── install_deps.sh          # Install cross-platform (Linux/macOS)
├── install_deps.ps1         # Install Windows (winget/choco/scoop)
└── start.sh                 # Lance server.py
```

### Format NWM2 (unifié vidéo + galerie)
```
Magic: "NWM2" (0x4E574D32)
Header: 32 octets (mode, frame_count, frame_ms, flags, shared_tables_off/len, reserved)
Frame entries: N × 12 octets (offset, length+flags, caption_off)
Shared JPEG tables (SOI+DQT+DHT, aligned 4B) — optionnel
Caption string pool (dédupliqué, aligned 4B)
Frame payloads (aligned 4B) :
  - Keyframe: entropy seul (SOF0+SOS reconstruits à la volée)
  - P-frame: atlas W/H + tile bitmask + entropy (tile-delta)
  - Skip frame: 0 octet (flag SHARED_HDR seulement)
  - Gallery: JPEG complet autonome par frame
```

### Player firmware (`firmware/src/main.c`)
- Strip-buffered bilinear upscaling **seamless** (16 lignes, tear-free, vblank-synced)
- Virtual JPEG stream 4-parties (zero-copy) : tables partagées + SOF0/SOS dynamiques + entropy + EOI
- Reconstruction seek depuis keyframe précédente (navigation fluide)
- Branchless RGB565 avg, tile 2× upscale, 12.8 KB workspace TJpgDec

---

## Développement

### Lancer les tests localement
```bash
# Générer fixtures de test
python scripts/gen_synthetic_video.py
python scripts/gen_test_photos.py

# Lancer serveur + tester API
python server.py &
curl -X POST -F 'video=@tests/fixtures/synthetic_video.mp4' \
     -F 'appName=Test' -F 'compressionMode=auto' \
     http://127.0.0.1:8765/api/build-video
```

### Lint / Format
```bash
# Python
ruff check server.py
ruff format server.py

# JavaScript (depuis firmware/)
cd firmware
npm run lint
npm run format:check
```

### CI GitHub Actions
À chaque push/PR sur `main` :
1. **Lint & type-check** : `ruff`, `pyright`, `eslint`, `prettier`
2. **Build firmware** : `arm-none-eabi-gcc` 13.2 + `nwlink` → vérifie `.nwa` produit
3. **Smoke test video** : vidéo synthétique → build via API → flash ≤ 2496 KB
4. **Smoke test gallery** : 5 photos → build via API → flash ≤ 2496 KB
5. **Deploy Pages** (sur `main` seulement) : upload `docs/` → GitHub Pages

---

## Dépannage courant

| Problème | Solution |
|----------|----------|
| `ffmpeg: command not found` | Lancez `./install_deps.sh` (ou `.ps1` sur Windows) |
| `arm-none-eabi-gcc: not found` | Idem — le script installe ARM GCC 13.2 rel1 officiel |
| `nwlink: command not found` | `cd firmware && npm install` (ou script install) |
| `ModuleNotFoundError: numpy` | `python -m pip install numpy pillow` |
| Erreur FFmpeg "Codec non supporté (HEVC/VP9/AV1)" | Réencodez en H.264 : `ffmpeg -i in.mp4 -c:v libx264 -crf 23 out.mp4` |
| Flash overflow (>2496 KB) | Baissez durée / FPS / qualité, ou choisissez profil `max` / `balanced` |
| Install USB échoue | Vérifiez câble / mode USB NumWorks, ou utilisez my.numworks.com/apps avec le `.nwa` téléchargé |

---

## Licence

MIT — voir [LICENSE](LICENSE).

---

## Remerciements

- **NumWorks** pour l'écosystème Epsilon / EADK / nwlink
- **TJpgDec** (ChaN) — decodeur JPEG minimal embarqué
- **LZ4** (Yann Collet) — compression icône
- Communauté NumWorks (discord, GitHub) pour les retours et tests