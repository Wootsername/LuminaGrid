"""Compile the reviewed portable BearSSL engine for a localhost client test."""
from pathlib import Path
import json
import os
import subprocess
import tempfile

here = Path(__file__).resolve().parent
test = here.parent / "test/native"
firmware = Path(r"C:\Users\ASUS\OneDrive\Documents\Arduino\LuminaGrid_GPRS_Node1_RAM_Lab_Test")
library = Path(r"C:\Users\ASUS\OneDrive\Documents\Arduino\LuminaGrid_GPRS_Secure_Ingestion_Isolation\dependencies\ESP_SSLClient-3.1.3\src\bssl")
vc = Path(r"C:\Program Files\Microsoft Visual Studio\18\Community\VC\Auxiliary\Build\vcvars64.bat")
out = Path(tempfile.mkdtemp(prefix="LuminaGrid-Phase18-BearSSL-"))
def quote(path):
    return '"' + str(path) + '"'
sources = sorted(library.glob("*.c"))
response = out / "compile.rsp"
response.write_text("/nologo /MP4 /O2 /std:c11 /c /I"+quote(test)+" /I"+quote(library)+"\n"+
                    "\n".join(quote(path) for path in sources)+"\n")
commands = out / "build.cmd"
binary = out / "bearssl-lab.exe"
commands.write_text(
    '@echo off\ncall ' + quote(vc) + ' >nul\nif errorlevel 1 exit /b 1\n'
    'cl @compile.rsp\nif errorlevel 1 exit /b 1\n'
    'lib /nologo /out:bearssl-lab.lib *.obj\nif errorlevel 1 exit /b 1\n'
    'cl /nologo /EHsc /std:c++17 /O2 /I' + quote(library) + ' /I' + quote(firmware) + ' /I' + quote(test) +
    ' /Fe:' + quote(binary) + ' ' + quote(test / "bearssl-lab.cpp") + ' bearssl-lab.lib ws2_32.lib advapi32.lib\n')
result = subprocess.run([os.environ["COMSPEC"], "/d", "/c", str(commands)], cwd=out,
                        capture_output=True, text=True, timeout=180)
(here / "native-build-output.txt").write_text(result.stdout+result.stderr, encoding="utf-8")
evidence = {"exit_code": result.returncode, "source_count": len(sources),
            "binary": str(binary) if result.returncode == 0 else None,
            "scope": "Windows loopback client, vendored ESP_SSLClient 3.1.3 portable BearSSL C engine"}
(here / "native-build-results.json").write_text(json.dumps(evidence, indent=2)+"\n")
print(json.dumps(evidence, indent=2))
if result.returncode:
    print((result.stdout+result.stderr)[-4500:])
raise SystemExit(result.returncode)
