import { describe, expect, it } from 'vitest';
import { classifyNativeLoadError, InitStatus, isMissingRuntimeDlopenError } from '../src/index';

function dlopenError(message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = 'ERR_DLOPEN_FAILED';
  return err;
}

describe('classifyNativeLoadError', () => {
  it('classifies Windows missing VC++ runtime dlopen failures as missing-runtime', () => {
    const en = dlopenError(
      'The specified module could not be found.\n\\\\?\\C:\\WeQ\\native\\win32\\x64\\nt_helper.node',
    );
    const zh = dlopenError(
      '找不到指定的模块。\n\\\\?\\C:\\WeQ\\native\\win32\\x64\\nt_helper.node',
    );
    const dll = new Error('LoadLibraryExW failed: VCRUNTIME140.dll missing');
    const localized = dlopenError('Das angegebene Modul wurde nicht gefunden.');

    for (const err of [en, zh, dll, localized]) {
      expect(isMissingRuntimeDlopenError(err, 'win32')).toBe(true);
      expect(classifyNativeLoadError(err, 'win32')).toEqual({
        kind: 'missing-runtime',
        status: null,
      });
    }
  });

  it('classifies Linux and macOS missing shared library errors as missing-runtime', () => {
    const linuxLib = dlopenError(
      'libssl.so.3: cannot open shared object file: No such file or directory',
    );
    const linuxGlibc = dlopenError(
      "/lib/x86_64-linux-gnu/libc.so.6: version `GLIBC_2.39' not found",
    );
    const macLib = dlopenError(
      'dlopen(/app/nt_helper.node, 0x0001): Library not loaded: @rpath/libfoo.dylib',
    );

    expect(classifyNativeLoadError(linuxLib, 'linux')).toEqual({
      kind: 'missing-runtime',
      status: null,
    });
    expect(classifyNativeLoadError(linuxGlibc, 'linux')).toEqual({
      kind: 'missing-runtime',
      status: null,
    });
    expect(classifyNativeLoadError(macLib, 'darwin')).toEqual({
      kind: 'missing-runtime',
      status: null,
    });
  });

  it('keeps corrupt binary, wrong arch, provenance tamper, and host auth failures as damaged', () => {
    const cases: Array<[unknown, NodeJS.Platform]> = [
      [dlopenError('%1 is not a valid Win32 application.'), 'win32'],
      [dlopenError('%1 不是有效的 Win32 应用程序。'), 'win32'],
      [dlopenError('/app/nt_helper.node: invalid ELF header'), 'linux'],
      [dlopenError('/app/nt_helper.node: wrong ELF class: ELFCLASS32'), 'linux'],
      [dlopenError('dlopen(/app/nt_helper.node): not a mach-o file'), 'darwin'],
      [dlopenError('dlopen(/app/nt_helper.node): incompatible architecture'), 'darwin'],
      [
        new Error(
          'nt_helper initialization failed: [-201] Binary file tampered (SHA-256 mismatch)',
        ),
        'win32',
      ],
      [
        new Error('nt_helper initialization failed: [-200] Binary file damaged (truncated)'),
        'win32',
      ],
      [new Error('Failed to load nt_helper.node: Native host authentication failed'), 'win32'],
      [new Error('Required native asset missing: nt_helper.node'), 'win32'],
    ];

    for (const [err, platform] of cases) {
      expect(isMissingRuntimeDlopenError(err, platform)).toBe(false);
      expect(classifyNativeLoadError(err, platform).kind).toBe('damaged');
    }
  });

  it('classifies InitStatus.Expired as expired', () => {
    const err = new Error(`nt_helper initialization failed: [${InitStatus.Expired}] Build expired`);
    expect(classifyNativeLoadError(err, 'win32')).toEqual({
      kind: 'expired',
      status: InitStatus.Expired,
    });
  });

  it('honors explicit missing-runtime marker from loadNative', () => {
    const err = Object.assign(new Error('wrapped'), { weqNativeKind: 'missing-runtime' as const });
    expect(classifyNativeLoadError(err, 'linux')).toEqual({
      kind: 'missing-runtime',
      status: null,
    });
  });
});
