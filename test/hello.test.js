'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const {
  buildHelloScript,
  encodePowerShellCommand,
  parseHelloOutput,
  parseHelloDebug,
  verifyHello,
  checkHelloAvailability
} = require('../src/hello.js');

test('hello script: WinRT consent verifier, token output, encoded', () => {
  const verify = buildHelloScript('verify', null, 123456);
  assert.ok(
    verify.includes('Windows.Security.Credentials.UI.UserConsentVerifier')
  );
  assert.ok(verify.includes('CheckAvailabilityAsync'));
  assert.ok(
    verify.includes('RequestVerificationForWindowAsync'),
    'desktop route: prompt parented to the app window'
  );
  assert.ok(
    verify.includes('39E050C3-4E74-441A-8DC0-B81104DF949C'),
    'IUserConsentVerifierInterop IID'
  );
  assert.ok(
    verify.includes('[ParadoxHello]::Verify(123456,'),
    'main window HWND is passed through'
  );
  assert.ok(verify.includes('PARADOX_HELLO_DEBUG:availability='));
  assert.ok(
    verify.includes('availability-error='),
    'availability failure is diagnostic only'
  );
  assert.ok(
    !verify.includes('exit 0'),
    'availability must never gate the verify attempt'
  );
  assert.ok(
    verify.includes('RoInitialize(1)'),
    'COM initialized as STA for the consent prompt UI'
  );
  assert.ok(verify.includes('PARADOX_HELLO:'));
  const avail = buildHelloScript('availability');
  assert.ok(avail.includes('CheckAvailabilityAsync'));
  assert.ok(
    !avail.includes('RequestVerification'),
    'availability check must not prompt'
  );
  assert.ok(avail.includes('PARADOX_HELLO_AVAIL:'));
  // -EncodedCommand payload round-trips back to the script (UTF-16LE).
  const decoded = Buffer.from(
    encodePowerShellCommand(verify),
    'base64'
  ).toString('utf16le');
  assert.strictEqual(decoded, verify);
  // Braces balance in both scripts (no pwsh here to syntax-check).
  for (const script of [verify, avail]) {
    const open = (script.match(/\{/g) || []).length;
    const close = (script.match(/\}/g) || []).length;
    assert.strictEqual(open, close);
  }
});

test('hello output parsing: only well-formed tokens count', () => {
  assert.strictEqual(
    parseHelloOutput('noise\nPARADOX_HELLO:Verified\n', 'PARADOX_HELLO'),
    'Verified'
  );
  assert.strictEqual(
    parseHelloOutput('PARADOX_HELLO:Canceled', 'PARADOX_HELLO'),
    'Canceled'
  );
  assert.strictEqual(
    parseHelloOutput('PARADOX_HELLO:Whatever', 'PARADOX_HELLO'),
    null
  );
  assert.strictEqual(parseHelloOutput('', 'PARADOX_HELLO'), null);
  assert.strictEqual(
    parseHelloOutput('PARADOX_HELLO_AVAIL:Available', 'PARADOX_HELLO_AVAIL'),
    'Available'
  );
  assert.strictEqual(
    parseHelloOutput('PARADOX_HELLO:Verified', 'PARADOX_HELLO_AVAIL'),
    null,
    'prefixes do not cross-match'
  );
});

function fakeExec(stdout, err, seen) {
  return (cmd, args, opts, cb) => {
    assert.strictEqual(cmd, 'powershell.exe');
    assert.ok(args.includes('-EncodedCommand'));
    if (seen) seen.opts = opts;
    cb(err || null, stdout, '');
  };
}

test('hello verify: Verified only is success', async () => {
  const ok = await verifyHello({
    platform: 'win32',
    execFileImpl: fakeExec('PARADOX_HELLO:Verified\r\n')
  });
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.result, 'Verified');

  const canceled = await verifyHello({
    platform: 'win32',
    execFileImpl: fakeExec('PARADOX_HELLO:Canceled\r\n')
  });
  assert.strictEqual(canceled.ok, false);
  assert.strictEqual(canceled.result, 'Canceled');

  const notConfigured = await verifyHello({
    platform: 'win32',
    execFileImpl: fakeExec('PARADOX_HELLO:NotConfiguredForUser\r\n')
  });
  assert.strictEqual(notConfigured.ok, false);
  assert.strictEqual(notConfigured.result, 'NotConfiguredForUser');

  const garbage = await verifyHello({
    platform: 'win32',
    execFileImpl: fakeExec('something else entirely')
  });
  assert.strictEqual(garbage.ok, false);
  assert.strictEqual(garbage.error, 'bad-output');

  const killed = new Error('timeout');
  killed.killed = true;
  const timeout = await verifyHello({
    platform: 'win32',
    execFileImpl: fakeExec('', killed)
  });
  assert.strictEqual(timeout.ok, false);
  assert.strictEqual(timeout.error, 'timeout');

  const linux = await verifyHello({ platform: 'linux' });
  assert.strictEqual(linux.ok, false);
  assert.strictEqual(linux.result, 'UnsupportedPlatform');
});

test('hello availability: Available only is success', async () => {
  const avail = await checkHelloAvailability({
    platform: 'win32',
    execFileImpl: fakeExec('PARADOX_HELLO_AVAIL:Available\r\n')
  });
  assert.strictEqual(avail.ok, true);
  assert.strictEqual(avail.result, 'Available');
  const none = await checkHelloAvailability({
    platform: 'win32',
    execFileImpl: fakeExec('PARADOX_HELLO_AVAIL:NotConfiguredForUser\r\n')
  });
  assert.strictEqual(none.ok, false);
  assert.strictEqual(none.result, 'NotConfiguredForUser');
});

test('hello verify: visible console, debug lines surfaced', async () => {
  const seen = {};
  const res = await verifyHello({
    platform: 'win32',
    hwnd: 4242,
    execFileImpl: fakeExec(
      'PARADOX_HELLO_DEBUG:availability=Available hwnd=4242\r\n' +
        'PARADOX_HELLO_DEBUG:interop=Verified\r\n' +
        'PARADOX_HELLO:Verified\r\n',
      null,
      seen
    )
  });
  assert.strictEqual(
    seen.opts.windowsHide,
    false,
    'verify child must not run with a hidden console'
  );
  assert.strictEqual(res.ok, true);
  assert.deepStrictEqual(res.debug, [
    'PARADOX_HELLO_DEBUG:availability=Available hwnd=4242',
    'PARADOX_HELLO_DEBUG:interop=Verified'
  ]);
  assert.strictEqual(res.exitCode, 0);

  const seenAvail = {};
  await checkHelloAvailability({
    platform: 'win32',
    execFileImpl: fakeExec('PARADOX_HELLO_AVAIL:Available', null, seenAvail)
  });
  assert.strictEqual(
    seenAvail.opts.windowsHide,
    true,
    'availability check stays hidden'
  );

  assert.deepStrictEqual(parseHelloDebug('PARADOX_HELLO_ERROR:boom\nnoise'), [
    'PARADOX_HELLO_ERROR:boom'
  ]);
});
