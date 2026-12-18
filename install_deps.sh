#!/usr/bin/env bash
# NumWorks Studio — Install dependencies (Linux / macOS)
# Usage: curl -fsSL https://raw.githubusercontent.com/Utitouan/numworks-studio/main/install_deps.sh | bash
#        or: ./install_deps.sh

set -euo pipefail

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m'

log_info()  { echo -e "${BLUE}[INFO]${NC} $*"; }
log_ok()    { echo -e "${GREEN}[OK]${NC} $*"; }
log_warn()  { echo -e "${YELLOW}[WARN]${NC} $*"; }
log_err()   { echo -e "${RED}[ERR]${NC} $*"; }

command_exists() { command -v "$1" >/dev/null 2>&1; }

detect_pkg_mgr() {
    if command_exists apt; then echo "apt"
    elif command_exists dnf; then echo "dnf"
    elif command_exists pacman; then echo "pacman"
    elif command_exists zypper; then echo "zypper"
    elif command_exists apk; then echo "apk"
    elif command_exists brew; then echo "brew"
    elif command_exists pkg; then echo "pkg"  # FreeBSD / Termux
    else echo "unknown"; fi
}

install_ffmpeg() {
    local pm="$1"
    case "$pm" in
        apt)    sudo apt update && sudo apt install -y ffmpeg ;;
        dnf)    sudo dnf install -y ffmpeg ;;
        pacman) sudo pacman -S --noconfirm ffmpeg ;;
        zypper) sudo zypper install -y ffmpeg ;;
        apk)    sudo apk add ffmpeg ;;
        brew)   brew install ffmpeg ;;
        pkg)    pkg install -y ffmpeg ;;  # Termux / FreeBSD
        *)      return 1 ;;
    esac
}

install_arm_gcc() {
    # ARM GCC 13.2 rel1 (arm-none-eabi) — official ARM release
    local version="13.2.rel1"
    local base_url="https://developer.arm.com/-/media/Files/downloads/gnu/13.2.rel1/binrel"
    local arch
    case "$(uname -m)" in
        x86_64) arch="x86_64" ;;
        aarch64|arm64) arch="aarch64" ;;
        *) log_err "Architecture $(uname -m) non supportée pour ARM GCC"; return 1 ;;
    esac
    local os
    case "$(uname -s)" in
        Linux) os="linux" ;;
        Darwin) os="darwin" ;;
        *) log_err "OS $(uname -s) non supporté pour ARM GCC"; return 1 ;;
    esac

    local tarball="arm-gnu-toolchain-${version}-${arch}-${os}.tar.xz"
    local url="${base_url}/arm-gnu-toolchain-${version}-${arch}-arm-none-eabi.tar.xz"  # ARM hosted URL pattern
    # Fallback to direct ARM URL if above fails
    local alt_url="https://developer.arm.com/-/media/Files/downloads/gnu/13.2.rel1/binrel/arm-gnu-toolchain-${version}-${arch}-arm-none-eabi.tar.xz"

    local install_dir="/opt/arm-gnu-toolchain"
    local bin_dir="${install_dir}/bin"

    if command_exists arm-none-eabi-gcc; then
        local cur_ver=$(arm-none-eabi-gcc --version | head -1)
        if [[ "$cur_ver" == *"13.2"* ]]; then
            log_ok "arm-none-eabi-gcc déjà présent (${cur_ver})"
            return 0
        fi
    fi

    log_info "Téléchargement ARM GCC ${version}..."
    local tmpdir=$(mktemp -d)
    cd "$tmpdir"
    if ! curl -fL -o "$tarball" "$url" 2>/dev/null; then
        log_warn "URL primaire échouée, essai alternative..."
        curl -fL -o "$tarball" "$alt_url"
    fi
    log_info "Extraction..."
    sudo mkdir -p "$install_dir"
    sudo tar -xf "$tarball" -C "$install_dir" --strip-components=1
    cd /
    rm -rf "$tmpdir"

    # Add to PATH for current session + persist
    export PATH="${bin_dir}:${PATH}"
    local shell_rc=""
    if [[ -n "${ZSH_VERSION:-}" ]]; then shell_rc="${ZDOTDIR:-$HOME}/.zshrc"
    elif [[ -n "${BASH_VERSION:-}" ]]; then shell_rc="${HOME}/.bashrc"
    fi
    if [[ -n "$shell_rc" ]] && ! grep -q "$bin_dir" "$shell_rc" 2>/dev/null; then
        echo "export PATH=\"${bin_dir}:\$PATH\"" >> "$shell_rc"
        log_info "Ajouté au PATH dans $shell_rc"
    fi
    log_ok "ARM GCC installé dans $install_dir"
}

install_node_nwlink() {
    if ! command_exists node; then
        log_info "Node.js non trouvé, installation via gestionnaire..."
        local pm="$1"
        case "$pm" in
            apt)    sudo apt update && sudo apt install -y nodejs npm ;;
            dnf)    sudo dnf install -y nodejs npm ;;
            pacman) sudo pacman -S --noconfirm nodejs npm ;;
            zypper) sudo zypper install -y nodejs npm ;;
            apk)    sudo apk add nodejs npm ;;
            brew)   brew install node ;;
            pkg)    pkg install -y nodejs-lts ;;
            *)      log_err "Impossible d'installer Node.js automatiquement"; return 1 ;;
        esac
    fi
    if ! command_exists nwlink; then
        log_info "Installation nwlink..."
        npm install -g nwlink
    else
        log_ok "nwlink déjà installé"
    fi
}

install_python_deps() {
    log_info "Installation dépendances Python (numpy, pillow)..."
    python3 -m pip install --upgrade pip >/dev/null 2>&1
    python3 -m pip install numpy pillow
    log_ok "Dépendances Python OK"
}

verify_all() {
    log_info "Vérification de l'installation..."
    local all_ok=1
    for cmd in ffmpeg arm-none-eabi-gcc node nwlink python3; do
        if command_exists "$cmd"; then
            local ver=$($cmd --version 2>&1 | head -1)
            log_ok "$cmd: $ver"
        else
            log_err "$cmd: MANQUANT"
            all_ok=0
        fi
    done
    # Python modules
    if python3 -c "import numpy, PIL" 2>/dev/null; then
        log_ok "Python modules: numpy, pillow"
    else
        log_err "Python modules: numpy/pillow MANQUANTS"
        all_ok=0
    fi
    return $all_ok
}

main() {
    echo "=========================================="
    echo "  NumWorks Studio — Installation deps"
    echo "=========================================="
    echo

    local pm=$(detect_pkg_mgr)
    if [[ "$pm" == "unknown" ]]; then
        log_err "Aucun gestionnaire de paquets supporté détecté (apt, dnf, pacman, zypper, apk, brew, pkg)."
        log_err "Installez manuellement : ffmpeg, arm-none-eabi-gcc, node, nwlink, python3+numpy+pillow"
        exit 1
    fi
    log_info "Gestionnaire détecté: $pm"

    # 1. FFmpeg
    if command_exists ffmpeg; then
        log_ok "ffmpeg déjà présent ($(ffmpeg -version | head -1))"
    else
        log_info "Installation ffmpeg..."
        install_ffmpeg "$pm" || { log_err "Échec installation ffmpeg"; exit 1; }
    fi

    # 2. ARM GCC
    install_arm_gcc || { log_err "Échec installation ARM GCC"; exit 1; }

    # 3. Node + nwlink
    install_node_nwlink "$pm" || { log_err "Échec installation Node/nwlink"; exit 1; }

    # 4. Python deps
    install_python_deps || { log_err "Échec installation Python deps"; exit 1; }

    echo
    echo "=========================================="
    if verify_all; then
        log_ok "TOUTES LES DÉPENDANCES INSTALLÉES AVEC SUCCÈS"
        echo
        echo "Lancez le serveur local avec :"
        echo "  ./start.sh"
        echo "Puis ouvrez http://127.0.0.1:8765"
        exit 0
    else
        log_err "CERTAINES DÉPENDANCES MANQUENT — voir ci-dessus"
        exit 1
    fi
}

main "$@"