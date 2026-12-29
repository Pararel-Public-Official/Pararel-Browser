"""Build distribution artifacts into ~/workspace/your_files/paradox/.
Run after dist:win / dist / flatpak build. See README."""
import zipfile, tarfile, pathlib, shutil, hashlib

home = pathlib.Path.home()
src = home / 'workspace/paradox-electron'
out = home / 'workspace/your_files/paradox'
out.mkdir(parents=True, exist_ok=True)


def zip_dir(zf, base, arc):
    for p in sorted(base.rglob('*')):
        if p.is_file():
            zf.write(p, f"{arc}/{p.relative_to(base)}")


win_zip = out / 'ParadoX-1.0.1-win-x64-unpacked.zip'
with zipfile.ZipFile(win_zip, 'w', zipfile.ZIP_DEFLATED,
                     compresslevel=6) as zf:
    zip_dir(zf, src / 'dist/win-unpacked', 'ParadoX-1.0.1-win-x64')
shutil.copy2(src / 'dist/ParadoX-1.0.1-x86_64.flatpak',
             out / 'ParadoX-1.0.1-x86_64.flatpak')
shutil.copy2(src / 'dist/paradox-browser-1.0.1.tar.gz',
             out / 'paradox-browser-1.0.1.tar.gz')
shutil.copy2(src / 'README.md', out / 'README.md')
for name in ('PKGBUILD', 'LICENSE'):
    if (src / name).exists():
        shutil.copy2(src / name, out / name)

items = ['PKGBUILD', 'LICENSE', 'README.md', 'package.json',
         'package-lock.json', 'flatpak', 'build', 'test', 'src',
         'scripts', 'samples', '.prettierrc.json']
src_tar = out / 'paradox-1.0.1.tar.gz'
with tarfile.open(src_tar, 'w:gz') as tf:
    for it in items:
        p = src / it
        if p.exists():
            tf.add(p, arcname=f'paradox-1.0.1/{it}')
src_zip = out / 'paradox-1.0.1-source.zip'
with zipfile.ZipFile(src_zip, 'w', zipfile.ZIP_DEFLATED) as zf:
    for it in items:
        p = src / it
        if p.is_dir():
            zip_dir(zf, p, f'paradox-1.0.1/{it}')
        elif p.exists():
            zf.write(p, f'paradox-1.0.1/{it}')

srv = home / 'workspace/paradox-sync-server'
srv_zip = out / 'paradox-sync-server-1.0.1.zip'
with zipfile.ZipFile(srv_zip, 'w', zipfile.ZIP_DEFLATED) as zf:
    for name in ['server.js', 'package.json', 'Dockerfile',
                 'docker-compose.yml', 'README.md']:
        zf.write(srv / name, f'paradox-sync-server/{name}')

bundle = out / 'paradox-server-bundle-1.0.1.zip'
ws = home / 'workspace'
readme = """# ParadoX + 十語帳・千問帳 サーバー一式

サーバーを貸してくれる人へ。そのまま渡せる一式です。
秘密情報（トークン・APIキー等）は入っていません。
トークンは各自で発行・設定してください。

## 中身

- `paradox-sync-server/` — ParadoX同期＋更新配信サーバー
  （Node.js、依存なし）。既存Webサーバーのリバースプロキシ
  配下でHTTPS 443のパス（例 /paradox-sync/）として動かすのが
  標準。nginx／Caddyの設定例・キャッシュ等のバッファ層・
  TLS案内は中の README.md を参照。
- `paradox/ParadoX-1.0.1-win-x64-unpacked.zip` — ParadoX Windows版
- `paradox/ParadoX-1.0.1-x86_64.flatpak` — ParadoX Linux版（Flatpak）
- `paradox/ParadoX-API.md` — ParadoX API（本体とChromium間の
  抽象化層）の仕様
- `jugochou/jugochou.html` — 十語帳 v1.3（単体HTML）
- `senmoncho/index.html` — 千問帳（Netlify版の現行サイト）
- `senmoncho/fn/` — 千問帳のNetlify Functions（対戦・同期API）
- `senmoncho/node-port/` — 十語帳・千問帳を自前Node.jsサーバーで
  動かす移植版（依存ゼロ）。自前サーバーでホストする場合は
  こちらが本命。README参照。

## ポートについて

公開するのはWebサーバーの443だけです。同期サーバー（8787）と
node-portはlocalhostで待ち受け、nginx／Caddyから
リバースプロキシしてください。専用ポートを外に開ける必要は
ありません。
"""
with zipfile.ZipFile(bundle, 'w', zipfile.ZIP_DEFLATED,
                     compresslevel=6) as zf:
    zf.writestr('paradox-server-bundle/README.md', readme)
    for name in ['server.js', 'package.json', 'Dockerfile',
                 'docker-compose.yml', 'README.md']:
        zf.write(srv / name,
                 f'paradox-server-bundle/paradox-sync-server/{name}')
    zf.write(win_zip,
             'paradox-server-bundle/paradox/'
             'ParadoX-1.0.1-win-x64-unpacked.zip')
    zf.write(out / 'ParadoX-1.0.1-x86_64.flatpak',
             'paradox-server-bundle/paradox/'
             'ParadoX-1.0.1-x86_64.flatpak')
    zf.write(ws / 'paradox-electron/src/paradox-api/README.md',
             'paradox-server-bundle/paradox/ParadoX-API.md')
    sample = ws / 'paradox-electron/samples/paradox-tree-sample'
    for p in sorted(sample.rglob('*')):
        if p.is_file():
            zf.write(p, 'paradox-server-bundle/paradox/'
                        f'sample-extension/{p.relative_to(sample)}')
    zf.write(ws / 'your_files/jugochou.html',
             'paradox-server-bundle/jugochou/jugochou.html')
    zf.write(ws / 'netlify-sukusho/index.html',
             'paradox-server-bundle/senmoncho/index.html')
    fn_src = ws / 'netlify-sukusho/fn/src'
    for p in sorted(fn_src.rglob('*')):
        if p.is_file():
            zf.write(p, 'paradox-server-bundle/senmoncho/fn/src/'
                     f'{p.relative_to(fn_src)}')
    for name in ['server.js', 'senmoncho.html', 'jugochou.html',
                 'package.json', 'README.md', 'test_port.js']:
        p = ws / 'netlify-sukusho/node-port' / name
        if p.exists():
            zf.write(p, f'paradox-server-bundle/senmoncho/'
                        f'node-port/{name}')

for f in [win_zip, out / 'ParadoX-1.0.1-x86_64.flatpak',
          out / 'paradox-browser-1.0.1.tar.gz', src_tar, src_zip,
          srv_zip, bundle]:
    h = hashlib.sha256(f.read_bytes()).hexdigest()
    print(f.name, f.stat().st_size, h)
