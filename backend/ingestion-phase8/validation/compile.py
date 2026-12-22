"""Compile Phase8 native interoperability and combined ESP32/TLS transport; never flash."""
from pathlib import Path
import os,subprocess,json,re
p=Path(__file__).resolve().parent.parent
sketch=Path(r"C:\Users\ASUS\OneDrive\Documents\Arduino\LuminaGrid_GPRS_Secure_Ingestion_Isolation")
out=Path(os.environ["TEMP"])/"LuminaGrid-Phase8-build";out.mkdir(exist_ok=True)
vc=Path(r"C:\Program Files\Microsoft Visual Studio\18\Community\VC\Auxiliary\Build\vcvars64.bat")
exe=out/"client-native.exe";bat=out/"native-build.cmd"
bat.write_text('@echo off\ncall "'+str(vc)+'" >nul\nif errorlevel 1 exit /b 1\ncl /nologo /EHsc /std:c++17 /D_CRT_SECURE_NO_WARNINGS /I"'+str(sketch)+'" /I"'+str(p/"test")+'" /Fe:"'+str(exe)+'" /Fo:"'+str(out/"client-native.obj")+'" "'+str(p/"test/client-native.cpp")+'" bcrypt.lib\n')
r=subprocess.run([os.environ["COMSPEC"],"/d","/c",str(bat)],capture_output=True,text=True)
(p/"validation/native-compile.txt").write_text(r.stdout+r.stderr)
(p/"validation/native-fixture.json").write_text(json.dumps({"executable":str(exe)},indent=2)+"\n")
result={"native_compile_exit":r.returncode,"native_executable":str(exe),"hardware_flashed":False,"hardware_executed":False}
if r.returncode:print((r.stdout+r.stderr)[-6000:])
else:
 test=subprocess.run([str(exe)],capture_output=True,text=True);(p/"validation/native-results.txt").write_text(test.stdout+test.stderr);result["native_test_exit"]=test.returncode
 m=re.search(r"NATIVE TOTAL: (\d+) passed, (\d+) failed",test.stdout)
 if m:result.update(native_passed=int(m[1]),native_failed=int(m[2]))
 if test.returncode:print((test.stdout+test.stderr)[-6000:])
cli=Path(os.environ["LOCALAPPDATA"])/"Programs/Arduino IDE/resources/app/lib/backend/resources/arduino-cli.exe"
args=[str(cli),"compile","--fqbn","esp32:esp32:esp32","--build-path",str(out/"esp32"),"--library",str(sketch/"dependencies/TinyGSM-0.12.0"),"--library",str(sketch/"dependencies/ESP_SSLClient-3.1.3"),str(sketch)]
compiled=subprocess.run(args,capture_output=True,text=True)
(p/"validation/esp32-compile.txt").write_text(compiled.stdout+compiled.stderr)
result.update(esp32_compile_exit=compiled.returncode,board="esp32:esp32:esp32",core="3.3.12")
for label,regex in [("flash_bytes",r"Sketch uses (\d+) bytes"),("global_ram_bytes",r"Global variables use (\d+) bytes")]:
 m=re.search(regex,compiled.stdout)
 if m:result[label]=int(m[1])
(p/"validation/compile-results.json").write_text(json.dumps(result,indent=2)+"\n")
print(json.dumps(result,indent=2))
if compiled.returncode:print((compiled.stdout+compiled.stderr)[-7000:])
raise SystemExit(r.returncode or result.get("native_test_exit",1) or compiled.returncode)
