# NumWorks Studio

Convertissez vos **vidéos** et vos **galeries photos** en véritables applications externes **`.nwa`** pour calculatrice NumWorks (N0120 / N0110, Epsilon officiel) — **100 % dans votre navigateur** ou via serveur local.

## Fonctionnalités

- **Studio Vidéo (codec NWM2)** :
  - **3 résolutions adaptatives** : `320×240` natif, `240×180` lissé ×4/3 (images complètes, zéro carré) et `160×120` lissé ×2 (jusqu'à **24 IPS** ou plusieurs minutes dans les 2496 Ko de flash).
  - **Optimisation Huffman partagée sans perte** (`docs/jpeg-huff-opt.js`) : économise 10 à 25 % de mémoire flash sans aucune perte visuelle.
  - **P-Frames propres sans retard** : détection sensible dans les ombres + repli automatique en image complète sur les fondus et travellings.
  - Découpage Début/Fin, aperçu temps réel au vrai nombre d'IPS, sous-titres synchronisés, icône 55×56 personnalisable.
- **Galerie Photo** : jusqu'à 100+ photos avec réorganisation, légendes et diaporama automatique.
- **Double moteur** :
  - **GitHub Pages (100 % statique)** : tout tourne localement dans le navigateur via `docs/nwa-builder.js`, `docs/jpeg-huff-opt.js` et le binaire ARM précompilé `docs/assets/template.nwa` (aucun fichier envoyé sur un serveur).
  - **Serveur local (`server.py`)** : utilise `ffmpeg`, `arm-none-eabi-gcc` et `nwlink` sur votre PC (tous formats vidéo + installation directe USB).

## Lancer en local

```bash
./start.sh
```

Puis ouvrez [http://127.0.0.1:8765](http://127.0.0.1:8765).

## Publier sur GitHub Pages

1. Initialisez et poussez le dépôt sur GitHub :
   ```bash
   git init
   git add .
   git commit -m "Initial release: NumWorks Studio (NWM2)"
   git branch -M main
   git remote add origin https://github.com/<votre-utilisateur>/numworks-studio.git
   git push -u origin main
   ```
2. Sur GitHub : **Settings → Pages → Build and deployment** :
   - **Source** : `Deploy from a branch`
   - **Branch** : `main` — dossier **`/docs`**
3. Après ~1 minute, votre site est en ligne sur `https://<votre-utilisateur>.github.io/numworks-studio/`.

## Contrôles sur la NumWorks

- **Vidéo** : `OK` / `EXE` = Pause/Lecture · `◀` / `▶` = ±2 s · `Back` / `Home` = Quitter.
- **Galerie Photo** : `◀` / `▶` ou `▲` / `▼` = Naviguer · `OK` = Compteur/Légende · `EXE` = Diaporama auto · `Back` / `Home` = Quitter.
