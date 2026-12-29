'use strict';
/* Maintainer-only: sign a release manifest with Ed25519.
   Usage:
     node scripts/sign-release.js genkey
       -> prints a keypair. Embed the PUBLIC key in
          src/update.js (UPDATE_PUBLIC_KEY). Keep the private
          key offline; never put it in the repo or any zip.
     PARADOX_SIGN_KEY=<private PEM file> \
       node scripts/sign-release.js manifest.json
       -> prints the manifest with "signature" added, ready
          for PUT /admin/release. */
const crypto = require('crypto');
const fs = require('fs');
const { canonicalManifest } = require('../src/update');
if (process.argv[2] === 'genkey') {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  console.log(publicKey.export({ type: 'spki', format: 'pem' }));
  console.log(privateKey.export({ type: 'pkcs8', format: 'pem' }));
} else {
  const manifest = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  const key = fs.readFileSync(process.env.PARADOX_SIGN_KEY, 'utf8');
  manifest.signature = crypto
    .sign(null, Buffer.from(canonicalManifest(manifest), 'utf8'), key)
    .toString('base64');
  console.log(JSON.stringify(manifest, null, 2));
}
