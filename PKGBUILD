# Maintainer: ParadoX
pkgname=paradox-browser
# Display version is 1.0-p1.4-x1.0-xp1.0 (public: 1.0-x1.0);
# pkgver cannot contain hyphens, so it carries the internal
# semver from package.json instead.
pkgver=1.0.0
pkgrel=1
pkgdesc="ParadoX - browser with branching worldline history, temporary tabs, sections and a library"
arch=('x86_64')
url="https://example.invalid/paradox"
license=('MIT')
depends=('gtk3' 'nss' 'alsa-lib' 'libxss' 'libxtst' 'xdg-utils' 'at-spi2-core' 'libdrm' 'mesa' 'libxkbcommon')
makedepends=('nodejs' 'npm')
options=('!strip')
source=("paradox-${pkgver}.tar.gz")
sha256sums=('SKIP')

build() {
  cd "$srcdir/paradox-${pkgver}"
  npm install --no-audit --no-fund
  npx electron-builder --linux dir
}

package() {
  cd "$srcdir/paradox-${pkgver}"
  install -dm755 "$pkgdir/opt/paradox"
  cp -a dist/linux-unpacked/. "$pkgdir/opt/paradox/"
  install -dm755 "$pkgdir/usr/bin"
  ln -s /opt/paradox/paradox-browser "$pkgdir/usr/bin/paradox"
  # 16-48px use the bold-ribbon small-size logo, 64px+ the matte logo
  for _size in 16 24 32 48 64 128 256 512; do
    install -Dm644 "build/icons/${_size}x${_size}.png" \
      "$pkgdir/usr/share/icons/hicolor/${_size}x${_size}/apps/paradox.png"
  done
  install -Dm644 /dev/stdin "$pkgdir/usr/share/applications/paradox.desktop" <<'EOF'
[Desktop Entry]
Name=ParadoX
Comment=Browser with branching worldline history
Exec=/opt/paradox/paradox-browser %U
Icon=paradox
Terminal=false
Type=Application
Categories=Network;WebBrowser;
EOF
}
