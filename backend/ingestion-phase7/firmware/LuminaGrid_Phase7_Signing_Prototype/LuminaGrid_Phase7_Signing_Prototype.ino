// OFFLINE SYNTHETIC SELF-TEST ONLY. No network, modem, Firebase, sensor or relay use.
// Do not flash as production credentials. Existing Node1 / Phase5 firmware is untouched.
// Future transport: ESP32-managed TLS >=1.2, verified CA+hostname, full SNI,
// SIM800L plain TCP, UART2 RX16/TX17 9600, no insecure fallback.
#include <Arduino.h>
#include <mbedtls/md.h>
#include "SigningCore.h"
#include "SyntheticVectors.h"
static void lowerHex(const uint8_t *bytes,char *out){
 const char alphabet[]="0123456789abcdef";
 for(size_t i=0;i<32;i++){out[2*i]=alphabet[bytes[i]>>4];out[2*i+1]=alphabet[bytes[i]&15];}out[64]=0;
}
static bool sameDigest(const char *a,const char *b){uint8_t diff=0;for(size_t i=0;i<64;i++)diff|=uint8_t(a[i]^b[i]);return diff==0;}
static bool selfTest(const SyntheticVector &v){
 char body[513],canonical[768],digest[65],signature[65];uint8_t output[32],key[32];
 if(!lg7::payload(v.sample,body,sizeof(body))||strcmp(body,v.body)!=0)return false;
 const mbedtls_md_info_t *md=mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);if(!md)return false;
 if(mbedtls_md(md,reinterpret_cast<const uint8_t *>(body),strlen(body),output)!=0)return false;lowerHex(output,digest);
 if(!lg7::canonical(v.meta,digest,canonical,sizeof(canonical))||strcmp(canonical,v.canonical)!=0)return false;
 memset(key,v.syntheticByte,sizeof(key));
 const int rc=mbedtls_md_hmac(md,key,sizeof(key),reinterpret_cast<const uint8_t *>(canonical),strlen(canonical),output);
 memset(key,0,sizeof(key));if(rc!=0)return false;lowerHex(output,signature);
 return sameDigest(digest,v.digest)&&sameDigest(signature,v.signature);
}
void setup(){
 Serial.begin(115200);
 Serial.println("LUMINAGRID PHASE7 OFFLINE SIGNING - SYNTHETIC ONLY");
 Serial.println(selfTest(vectors[0])?"Node1 signing vector: PASS":"Node1 signing vector: FAIL");
 Serial.println(selfTest(vectors[1])?"Node3 signing vector: PASS":"Node3 signing vector: FAIL");
 Serial.println("NETWORK: DISABLED; HARDWARE EXECUTION REQUIRES SEPARATE APPROVAL");
 Serial.println("DONE");
}
void loop(){delay(1000);}
