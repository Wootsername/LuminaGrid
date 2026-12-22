"""Compile isolated ESP32 prototype and native canonicalization; never flash."""
from pathlib import Path
import subprocess,os,json
p=Path(__file__).resolve().parent.parent
out=Path(os.environ["TEMP"])/"LuminaGrid-Phase7-Signing-build"
out.mkdir(exist_ok=True)
cli=Path(os.environ["LOCALAPPDATA"])/"Programs/Arduino IDE/resources/app/lib/backend/resources/arduino-cli.exe"
sketch=p/"firmware/LuminaGrid_Phase7_Signing_Prototype"
args=[str(cli),"compile","--fqbn","esp32:esp32:esp32","--build-path",str(out/"esp32"),str(sketch)]
r=subprocess.run(args,capture_output=True,text=True)
(p/"validation/firmware-compile.txt").write_text(r.stdout+r.stderr,encoding="utf-8")
vc=Path(r"C:\Program Files\Microsoft Visual Studio\18\Community\VC\Auxiliary\Build\vcvars64.bat")
bat=out/"native-build.cmd";exe=out/"signing-core.exe"
bat.write_text('@echo off\ncall "'+str(vc)+'" >nul\nif errorlevel 1 exit /b 1\ncl /nologo /std:c++17 /W4 /WX /EHsc /Fe:"'+str(exe)+'" /Fo:"'+str(out/"signing-core.obj")+'" "'+str(p/"test/signing-core.cpp")+'"\n',encoding="ascii")
native=subprocess.run([os.environ["COMSPEC"],"/d","/c",str(bat)],capture_output=True,text=True)
result={"board":"esp32:esp32:esp32","firmware_compile_exit":r.returncode,"native_compile_exit":native.returncode,"flashed":False,"hardware_executed":False,"mbedtls_on_device_execution":"NOT VERIFIED","build_directory":str(out)}
log=native.stdout+native.stderr
if native.returncode==0:
 run=subprocess.run([str(exe)],capture_output=True,text=True);log+=run.stdout+run.stderr;result["native_test_exit"]=run.returncode
 import re
 m=re.search(r"passed=(\d+) failed=(\d+)",run.stdout)
 if m:result.update(native_passed=int(m[1]),native_failed=int(m[2]))
(p/"validation/native-tests.txt").write_text(log,encoding="utf-8")
(p/"validation/compile-results.json").write_text(json.dumps(result,indent=2)+"\n")
print(json.dumps(result,indent=2))
if r.returncode:print((r.stdout+r.stderr)[-7000:])
if native.returncode:print(log[-7000:])
raise SystemExit(r.returncode or native.returncode or result.get("native_test_exit",1))
