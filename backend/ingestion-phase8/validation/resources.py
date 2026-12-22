"""Record linked resource/dependency evidence without hardware execution."""
from pathlib import Path
import os,subprocess,json,hashlib,re
p=Path(__file__).resolve().parent.parent
sketch=Path(r"C:\Users\ASUS\OneDrive\Documents\Arduino\LuminaGrid_GPRS_Secure_Ingestion_Isolation")
phase5=sketch.parent/"LuminaGrid_GPRS_Firebase_Endpoint_Isolation"
root=p.parents[1];build=Path(os.environ["TEMP"])/"LuminaGrid-Phase8-build/esp32"
tools=Path(os.environ["LOCALAPPDATA"])/"Arduino15/packages/esp32/tools"
nm=tools/"esp-x32/2601/bin/xtensa-esp32-elf-nm.exe"
elf=build/"LuminaGrid_GPRS_Secure_Ingestion_Isolation.ino.elf"
r=subprocess.run([str(nm),"-C","-S",str(elf)],capture_output=True,text=True)
if r.returncode:raise SystemExit("ELF resource inspection failed")
names=["br_ssl_client_reset","BoardSecurePath::tlsConnect","IngestionApplication::send","MbedCrypto::hmac"]
evidence={name:any(name in line for line in r.stdout.splitlines()) for name in names}
def object_size(name):
 for line in r.stdout.splitlines():
  parts=line.split()
  if len(parts)>=4 and parts[-1]==name:
   try:return int(parts[1],16)
   except ValueError:pass
 return None
def sha(file):return hashlib.sha256(file.read_bytes()).hexdigest()
different=[];count=0
for f in (sketch/"dependencies").rglob("*"):
 if f.is_file():
  count+=1;relative=f.relative_to(sketch);old=phase5/relative
  if not old.is_file() or sha(f)!=sha(old):different.append(str(relative))
mbed=tools/"esp32-libs/3.3.12/include/mbedtls/mbedtls/include/mbedtls/build_info.h"
version=re.search(r'MBEDTLS_VERSION_STRING\s+"([^"]+)"',mbed.read_text()).group(1)
result={"combined_binary_present":elf.is_file(),"linked_implementation_symbols":evidence,"linked_global_object_bytes":{n:object_size(n) for n in ["secure","operation","modemSerial"]},
 "tinygsm_version":"0.12.0","esp_sslclient_version":"3.1.3","mbedtls_hmac_version":version,"bearssl_version":"vendored snapshot inside pinned ESP_SSLClient; independent release tag NOT VERIFIED",
 "copied_library_files":count,"library_copy_mismatches":different,"hostname_buffer_bytes":254,"max_endpoint_hostname_bytes":253,
 "phase7_signing_core_identical":sha(sketch/"SigningCore.h")==sha(root/"backend/ingestion-phase7/firmware/LuminaGrid_Phase7_Signing_Prototype/SigningCore.h"),
 "phase7_vectors_identical":sha(sketch/"SyntheticVectors.h")==sha(root/"backend/ingestion-phase7/firmware/LuminaGrid_Phase7_Signing_Prototype/SyntheticVectors.h"),
 "static_tls_record_buffers_bytes":16709+16469,"minimum_pre_tls_free_heap_guard_bytes":100000,
 "tls_dynamic_heap_peak":"NOT VERIFIED","heap_fragmentation_and_stack_peak":"NOT VERIFIED",
 "bounds":{"request_bytes":1536,"canonical_body_bytes":512,"canonical_signing_buffer_bytes":768,"response_wire_bytes":2304,"response_header_bytes":2048,"response_line_bytes":256,"response_body_bytes":256,"journal_slots":2},
 "timeouts_seconds":{"tcp":75,"tls_handshake":90,"tls_wrapper_io":15,"application_receive_total":45,"at_default":5,"gprs_activation":90,"packet_attach":80,"gprs_cleanup":65,"operator_ipv4_max_age_before_dial":120},
 "physical_execution":False}
(p/"validation/resource-evidence.json").write_text(json.dumps(result,indent=2)+"\n")
print(json.dumps(result,indent=2))
raise SystemExit(bool(different) or not all(evidence.values()) or not result["phase7_signing_core_identical"] or not result["phase7_vectors_identical"])
