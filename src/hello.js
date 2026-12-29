'use strict';
const { t: tr } = require('./i18n');
/* Windows Hello consent check via PowerShell + WinRT
   (Windows.Security.Credentials.UI.UserConsentVerifier).

   Electron has no built-in Windows Hello API and we do not want a
   native module in the cross-build, so a short PowerShell child
   process asks Windows to verify the user (Windows PIN / fingerprint /
   face) and prints exactly one result token line:

     PARADOX_HELLO:Verified            (consent granted)
     PARADOX_HELLO:Canceled            (user cancelled)
     PARADOX_HELLO:NotConfiguredForUser (no Windows Hello PIN set up)
     ... etc, mirroring UserConsentVerificationResult
     PARADOX_HELLO_AVAIL:Available     (availability check only)
     PARADOX_HELLO_DEBUG:<text>        (diagnostics for paradox.log)

   Desktop (unpackaged) apps must not call the plain
   UserConsentVerifier.RequestVerificationAsync: without a window
   association the system prompt may never appear (this is what
   happened on the user's machine in v0.3.8, where the child also ran
   with a hidden console). The verify path therefore uses the
   documented desktop route, IUserConsentVerifierInterop::
   RequestVerificationForWindowAsync, passing the Electron main
   window's HWND so the prompt is parented to ParadoX and comes to
   the foreground. The interop call is done from a small C# snippet
   compiled by Add-Type inside the PowerShell child, so no native
   module is needed in the cross-build. If the interop route fails
   for any reason we fall back to the plain WinRT call, and the
   verify child runs with a visible console so the prompt has a
   foreground window either way. CheckAvailabilityAsync is run for
   diagnostics only and never gates the verify attempt (v0.3.12:
   the prompt still never appeared on the user's machine, so the
   availability result/exception must not stop the request, the
   C# helper initializes COM as STA, and the PowerShell child is
   spawned with -STA -ExecutionPolicy Bypass). Failure details
   (result, debug lines, exit code, stderr) are returned to the
   renderer and shown in the dialog for reporting.

   Only the exact token "Verified" counts as success; anything else
   (garbage output, spawn failure, timeout) is a failure, so callers
   can fall back to the app PIN. The script is passed as an
   -EncodedCommand (base64 UTF-16LE) so the Japanese prompt text and
   quoting survive intact. */
const { execFile } = require('child_process');

const VERIFY_RESULTS = new Set([
  'Verified',
  'DeviceNotPresent',
  'NotConfiguredForUser',
  'DisabledByPolicy',
  'DeviceBusy',
  'RetriesExhausted',
  'Canceled'
]);
const AVAILABILITY_RESULTS = new Set([
  'Available',
  'DeviceNotPresent',
  'NotConfiguredForUser',
  'DisabledByPolicy'
]);

const DEFAULT_MESSAGE_KEY = 'ui.unlockTheParadoXPasswordVault';
const VERIFY_TIMEOUT_MS = 120 * 1000;
const AVAILABILITY_TIMEOUT_MS = 30 * 1000;

/* C# interop helper compiled inside the PowerShell child.
   - IUserConsentVerifierInterop (IID from UserConsentVerifierInterop.h)
     is an IUnknown interface on the UserConsentVerifier activation
     factory; its single method takes the owner HWND, the message as
     an HSTRING, and returns the IAsyncOperation<UserConsent
     VerificationResult> through an riid/void** pair. We ask for
     IInspectable and then QueryInterface to IAsyncInfo.
   - IAsyncOperation<T> extends IAsyncInfo; declaring the interface
     with IAsyncInfo's IID and the full vtable layout (IAsyncInfo
     methods first, then Completed put/get, then GetResults) lets
     GetTypedObjectForIUnknown succeed and GetResults land on the
     right vtable slot. Status is polled instead of blocking on a
     Task, so no STA synchronization-context deadlock. */
const INTEROP_CS = [
  'using System;',
  'using System.Runtime.InteropServices;',
  'using System.Threading;',
  '[ComImport, Guid("39E050C3-4E74-441A-8DC0-B81104DF949C"),',
  ' InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
  'interface IUserConsentVerifierInterop {',
  '  void RequestVerificationForWindowAsync(IntPtr appWindow,',
  '    IntPtr message, ref Guid riid, out IntPtr asyncOperation);',
  '}',
  '[ComImport, Guid("00000036-0000-0000-C000-000000000046"),',
  ' InterfaceType(ComInterfaceType.InterfaceIsIInspectable)]',
  'interface IAsyncOperationResult {',
  '  uint Id { get; }',
  '  int Status { get; }',
  '  int ErrorCode { get; }',
  '  void Cancel();',
  '  void Close();',
  '  void put_Completed(IntPtr handler);',
  '  IntPtr get_Completed();',
  '  int GetResults();',
  '}',
  'public static class ParadoxHello {',
  '  [DllImport("combase.dll")]',
  '  static extern int RoInitialize(int initType);',
  '  [DllImport("combase.dll")]',
  '  static extern int WindowsCreateString(',
  '    [MarshalAs(UnmanagedType.LPWStr)] string source,',
  '    int length, out IntPtr hstring);',
  '  [DllImport("combase.dll")]',
  '  static extern int WindowsDeleteString(IntPtr hstring);',
  '  [DllImport("combase.dll")]',
  '  static extern int RoGetActivationFactory(IntPtr classId,',
  '    ref Guid iid, out IntPtr factory);',
  '  [DllImport("user32.dll")]',
  '  static extern IntPtr GetForegroundWindow();',
  '  [DllImport("kernel32.dll")]',
  '  static extern IntPtr GetConsoleWindow();',
  '  static readonly string[] Names = { "Verified",',
  '    "DeviceNotPresent", "NotConfiguredForUser",',
  '    "DisabledByPolicy", "DeviceBusy", "RetriesExhausted",',
  '    "Canceled" };',
  '  public static string Verify(long hwndValue, string message) {',
  '    RoInitialize(1); /* STA: the consent prompt is UI */',
  '    IntPtr hwnd = new IntPtr(hwndValue);',
  '    if (hwnd == IntPtr.Zero) hwnd = GetForegroundWindow();',
  '    if (hwnd == IntPtr.Zero) hwnd = GetConsoleWindow();',
  '    IntPtr classId = IntPtr.Zero;',
  '    IntPtr msg = IntPtr.Zero;',
  '    IntPtr factoryPtr = IntPtr.Zero;',
  '    try {',
  '      string cls = "Windows.Security.Credentials.UI." +',
  '        "UserConsentVerifier";',
  '      int hr = WindowsCreateString(cls, cls.Length, out classId);',
  '      if (hr != 0) return "Error:create-class:" + hr;',
  '      Guid interopIid = new Guid(',
  '        "39E050C3-4E74-441A-8DC0-B81104DF949C");',
  '      hr = RoGetActivationFactory(classId, ref interopIid,',
  '        out factoryPtr);',
  '      if (hr != 0) return "Error:factory:" + hr;',
  '      object factoryObj = Marshal.GetObjectForIUnknown(factoryPtr);',
  '      IUserConsentVerifierInterop interop =',
  '        (IUserConsentVerifierInterop)factoryObj;',
  '      hr = WindowsCreateString(message, message.Length, out msg);',
  '      if (hr != 0) return "Error:create-msg:" + hr;',
  '      Guid inspectableIid = new Guid(',
  '        "AF86E2E0-B12D-4C6A-9C5A-D7AA65101E90");',
  '      IntPtr opPtr;',
  '      interop.RequestVerificationForWindowAsync(hwnd, msg,',
  '        ref inspectableIid, out opPtr);',
  '      if (opPtr == IntPtr.Zero) return "Error:null-op";',
  '      IAsyncOperationResult op = (IAsyncOperationResult)',
  '        Marshal.GetTypedObjectForIUnknown(opPtr,',
  '          typeof(IAsyncOperationResult));',
  '      for (int i = 0; i < 1100; i++) {',
  '        int status = op.Status;',
  '        if (status == 1) {',
  '          int r = op.GetResults();',
  '          if (r >= 0 && r < Names.Length) return Names[r];',
  '          return "Error:result:" + r;',
  '        }',
  '        if (status == 2) return "Canceled";',
  '        if (status == 3) return "Error:async:" + op.ErrorCode;',
  '        Thread.Sleep(100);',
  '      }',
  '      return "Error:poll-timeout";',
  '    } catch (Exception ex) {',
  '      return "Error:exception:" + ex.GetType().Name + ":" +',
  '        ex.Message;',
  '    } finally {',
  '      if (msg != IntPtr.Zero) WindowsDeleteString(msg);',
  '      if (classId != IntPtr.Zero) WindowsDeleteString(classId);',
  '      if (factoryPtr != IntPtr.Zero) Marshal.Release(factoryPtr);',
  '    }',
  '  }',
  '}'
].join('\n');

function buildHelloScript(action, message, hwnd) {
  const prompt = String(message || tr(DEFAULT_MESSAGE_KEY)).replace(/'/g, "''");
  const hwndValue = Number.isSafeInteger(hwnd) && hwnd > 0 ? hwnd : 0;
  const lines = [
    "$ErrorActionPreference = 'Stop'",
    'try {',
    '  Add-Type -AssemblyName System.Runtime.WindowsRuntime',
    '  [Windows.Security.Credentials.UI.UserConsentVerifier,' +
      ' Windows.Security.Credentials.UI, ContentType = WindowsRuntime]' +
      ' | Out-Null',
    '  $asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() |',
    '    Where-Object {',
    "      $_.Name -eq 'AsTask' -and",
    '      $_.GetParameters().Count -eq 1 -and',
    "      $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'",
    '    } | Select-Object -First 1',
    '  function Wait-WinRt($Operation, $ResultType) {',
    '    $method = $asTask.MakeGenericMethod($ResultType)',
    '    $task = $method.Invoke($null, @($Operation))',
    '    $task.Wait()',
    '    return $task.Result',
    '  }',
    /* Availability is diagnostic only and must never gate or abort
       the verify attempt: on the user's machine the prompt never
       appeared at all, and a CheckAvailability result other than
       Available (or an exception from it) used to stop the script
       before RequestVerificationForWindowAsync was ever called.
       Verify now goes straight to the interop request. */
    '  $availability = $null',
    '  try {',
    '    $availability = Wait-WinRt' +
      ' ([Windows.Security.Credentials.UI.UserConsentVerifier]' +
      '::CheckAvailabilityAsync())' +
      ' ([Windows.Security.Credentials.UI.' +
      'UserConsentVerifierAvailability])',
    '    Write-Output ("PARADOX_HELLO_DEBUG:availability=" +' +
      ' $availability.ToString() + " hwnd=' +
      hwndValue +
      '")',
    '  } catch {',
    '    Write-Output ("PARADOX_HELLO_DEBUG:availability-error=" +' +
      ' $_.Exception.Message + " hwnd=' +
      hwndValue +
      '")',
    '  }'
  ];
  if (action === 'availability') {
    lines.push(
      '  if ($availability) {' +
        ' Write-Output ("PARADOX_HELLO_AVAIL:" +' +
        ' $availability.ToString()) }' +
        ' else { Write-Output "PARADOX_HELLO_AVAIL:Error" }'
    );
  } else {
    lines.push(
      '  $result = $null',
      '  try {',
      "    Add-Type -TypeDefinition @'",
      INTEROP_CS,
      "'@",
      '    $interopResult = [ParadoxHello]::Verify(' +
        hwndValue +
        ", '" +
        prompt +
        "')",
      '    Write-Output ("PARADOX_HELLO_DEBUG:interop=" +' + ' $interopResult)',
      '    if ($interopResult -notlike "Error:*") {' +
        ' $result = $interopResult }',
      '  } catch {',
      '    Write-Output ("PARADOX_HELLO_DEBUG:interop-exception=" +' +
        ' $_.Exception.Message)',
      '  }',
      '  if (-not $result) {',
      '    Write-Output "PARADOX_HELLO_DEBUG:fallback=plain-winrt"',
      '    $plain = Wait-WinRt' +
        ' ([Windows.Security.Credentials.UI.UserConsentVerifier]' +
        "::RequestVerificationAsync('" +
        prompt +
        "'))" +
        ' ([Windows.Security.Credentials.UI.' +
        'UserConsentVerificationResult])',
      '    $result = $plain.ToString()',
      '  }',
      '  Write-Output ("PARADOX_HELLO:" + $result)'
    );
  }
  lines.push(
    '} catch {',
    '  Write-Output ("PARADOX_HELLO_ERROR:" + $_.Exception.Message)',
    '  if ($_.Exception.InnerException) {',
    '    Write-Output ("PARADOX_HELLO_ERROR:inner=" +' +
      ' $_.Exception.InnerException.Message)',
    '  }',
    '  exit 1',
    '}'
  );
  return lines.join('\r\n');
}

function encodePowerShellCommand(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

/* Extract the result token for a prefix ('PARADOX_HELLO' or
   'PARADOX_HELLO_AVAIL') from script output. Returns the token name
   or null when no well-formed line is present. */
function parseHelloOutput(stdout, prefix) {
  const valid =
    prefix === 'PARADOX_HELLO_AVAIL' ? AVAILABILITY_RESULTS : VERIFY_RESULTS;
  let found = null;
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const m = line.trim().match(/^([A-Z_]+):([A-Za-z]+)$/);
    if (m && m[1] === prefix && valid.has(m[2])) found = m[2];
  }
  return found;
}

/* Diagnostic lines (PARADOX_HELLO_DEBUG: / PARADOX_HELLO_ERROR:)
   for paradox.log, so a failed prompt can be diagnosed from the log
   the user sends back. */
function parseHelloDebug(stdout) {
  const out = [];
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const t = line.trim();
    if (
      t.startsWith('PARADOX_HELLO_DEBUG:') ||
      t.startsWith('PARADOX_HELLO_ERROR:')
    ) {
      out.push(t.slice(0, 300));
    }
  }
  return out;
}

function runHello(action, opts) {
  const o = opts || {};
  const platform = o.platform || process.platform;
  if (platform !== 'win32') {
    return Promise.resolve({
      ok: false,
      result: 'UnsupportedPlatform',
      error: 'unsupported'
    });
  }
  const exec = o.execFileImpl || execFile;
  const script = buildHelloScript(action, o.message, o.hwnd);
  const args = [
    '-STA',
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-EncodedCommand',
    encodePowerShellCommand(script)
  ];
  const timeout =
    o.timeoutMs ||
    (action === 'availability' ? AVAILABILITY_TIMEOUT_MS : VERIFY_TIMEOUT_MS);
  const prefix =
    action === 'availability' ? 'PARADOX_HELLO_AVAIL' : 'PARADOX_HELLO';
  const successToken = action === 'availability' ? 'Available' : 'Verified';
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };
    try {
      exec(
        'powershell.exe',
        args,
        {
          timeout,
          /* The verify prompt needs a foreground window: with a
             hidden console the v0.3.8 prompt never appeared. The
             availability check shows no UI, so it stays hidden. */
          windowsHide: action !== 'verify',
          maxBuffer: 256 * 1024
        },
        (err, stdout, stderr) => {
          const result = parseHelloOutput(stdout, prefix);
          const debug = parseHelloDebug(stdout);
          const detail = {
            debug,
            exitCode: err && typeof err.code === 'number' ? err.code : 0,
            stderr: String(stderr || '')
              .trim()
              .slice(0, 500)
          };
          if (result) {
            done({ ok: result === successToken, result, ...detail });
          } else if (err && err.killed) {
            done({ ok: false, result: null, error: 'timeout', ...detail });
          } else {
            done({
              ok: false,
              result: null,
              error: err ? 'spawn-failed' : 'bad-output',
              ...detail
            });
          }
        }
      );
    } catch (_e) {
      done({ ok: false, result: null, error: 'spawn-failed' });
    }
  });
}

function verifyHello(opts) {
  return runHello('verify', opts);
}
function checkHelloAvailability(opts) {
  return runHello('availability', opts);
}

module.exports = {
  buildHelloScript,
  encodePowerShellCommand,
  parseHelloOutput,
  parseHelloDebug,
  verifyHello,
  checkHelloAvailability
};
