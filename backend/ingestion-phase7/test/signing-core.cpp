#include "../firmware/LuminaGrid_Phase7_Signing_Prototype/SigningCore.h"
#include "../firmware/LuminaGrid_Phase7_Signing_Prototype/SyntheticVectors.h"
#include <stdio.h>
static unsigned passed=0,failed=0;
static void check(bool result){if(result)passed++;else failed++;}
int main(){
 char body[513],canon[768],small[8];
 for(const auto &v:vectors){
  check(lg7::payload(v.sample,body,sizeof(body))&&strcmp(body,v.body)==0);
  check(lg7::canonical(v.meta,v.digest,canon,sizeof(canon))&&strcmp(canon,v.canonical)==0);
  check(!lg7::payload(v.sample,small,sizeof(small))&&small[0]==0);
  check(!lg7::canonical(v.meta,v.digest,small,sizeof(small))&&small[0]==0);
 }
 auto r=vectors[0].sample;r.ambient=2;check(!lg7::payload(r,body,sizeof(body)));r=vectors[0].sample;r.centiWatts=30000;check(!lg7::payload(r,body,sizeof(body)));
 auto m=vectors[0].meta;m.deviceId="device\ninjected";check(!lg7::canonical(m,vectors[0].digest,canon,sizeof(canon)));
 check(!lg7::utc("2026-02-31T00:00:00.000Z"));check(lg7::utc("2024-02-29T00:00:00.000Z"));check(!lg7::utc("uptime-1"));
 printf("NATIVE CANONICALIZATION: passed=%u failed=%u; cryptography is NOT executed by this native test\n",passed,failed);return failed?1:0;
}
