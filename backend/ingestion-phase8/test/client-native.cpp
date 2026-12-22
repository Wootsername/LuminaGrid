#include <windows.h>
#include <bcrypt.h>
#include <fstream>
#include "ClientCore.h"
#include "PersistentOperation.h"
#include "SyntheticVectors.h"
#include "transport-mocks.h"
struct WindowsCrypto:lg8::Crypto {
 bool calculate(const uint8_t*key,const uint8_t*p,size_t n,uint8_t out[32]){
  BCRYPT_ALG_HANDLE alg=nullptr;BCRYPT_HASH_HANDLE hash=nullptr;
  if(BCryptOpenAlgorithmProvider(&alg,BCRYPT_SHA256_ALGORITHM,nullptr,key?BCRYPT_ALG_HANDLE_HMAC_FLAG:0)<0)return false;
  bool ok=BCryptCreateHash(alg,&hash,nullptr,0,const_cast<PUCHAR>(key),key?32:0,0)>=0;
  if(ok)ok=BCryptHashData(hash,const_cast<PUCHAR>(p),ULONG(n),0)>=0&&BCryptFinishHash(hash,out,32,0)>=0;
  if(hash)BCryptDestroyHash(hash);BCryptCloseAlgorithmProvider(alg,0);return ok;
 }
 bool hash(const uint8_t*p,size_t n,uint8_t out[32])override{return calculate(nullptr,p,n,out);}
 bool hmac(const uint8_t key[32],const uint8_t*p,size_t n,uint8_t out[32])override{return calculate(key,p,n,out);}
} crypto;
lg8::Endpoint endpoint(){lg8::Endpoint e;e.approved=true;e.host=e.allowedHost="ingest.luminagrid.test";e.rootPem="-----BEGIN CERTIFICATE-----\nOFFLINE FIXTURE ONLY";e.rootSha256="0000000000000000000000000000000000000000000000000000000000000000";return e;}
struct MemoryStore:lg8::BlobStore {
 lg8::Operation slots[2];bool present[2]={false,false};int writes=0,failAt=-1;bool tear=false;
 bool exists(unsigned i)override{return present[i];}
 bool read(unsigned i,lg8::Operation&o)override{if(!present[i])return false;o=slots[i];return true;}
 bool write(unsigned i,const lg8::Operation&o)override{writes++;present[i]=true;slots[i]=o;if(writes==failAt){if(tear)slots[i].body[0]^=1;return false;}return true;}
};
lg8::Operation sampleOperation(){
 lg8::Operation o;strcpy(o.body,vectors[0].body);o.bodyLength=uint16_t(strlen(o.body));strcpy(o.requestId,vectors[0].meta.requestId);
 strcpy(o.deviceId,vectors[0].meta.deviceId);strcpy(o.keyId,vectors[0].meta.keyId);strcpy(o.keyVersion,"1");memset(o.endpointHash,'a',64);o.endpointHash[64]=0;return o;
}
struct FakeApplication:isolation::Application {
 unsigned calls=0;bool send(isolation::SecurePath&,isolation::Runtime&,uint32_t)override{calls++;return true;}
};
lg8::HttpResponse response(const std::string&body,int status=200,const std::string&extra=""){
 lg8::HttpResponse p;const std::string raw="HTTP/1.1 "+std::to_string(status)+" TEST\r\nContent-Type: application/json\r\nContent-Length: "+std::to_string(body.size())+"\r\n"+extra+"\r\n"+body;
 for(char c:raw)p.feed(c);return p;
}
int main(int argc,char**argv){
 const auto e=endpoint();
 if(argc==4&&std::string(argv[1])=="verify"){
  std::ifstream file(argv[2],std::ios::binary);lg8::HttpResponse response;char c;
  if(!file||!lg7::hex(argv[3],32))return 9;
  while(file.get(c)){if(response.complete||response.invalid)return 9;response.feed(c);}
  return response.committed(argv[3])?0:9;
 }

 if(argc==4&&std::string(argv[1])=="emit"){
  const int index=atoi(argv[2]);if(index<0||index>1)return 3;const auto&v=vectors[index];uint8_t key[32];memset(key,v.syntheticByte,32);char wire[lg8::REQUEST_MAX+1];
  if(!lg8::signedRequest(e,v.meta,key,v.body,crypto,wire,sizeof(wire)))return 4;
  std::ofstream file(argv[3],std::ios::binary);file<<wire;return file?0:5;
 }
 if(argc!=1)return 2;
 for(const auto&v:vectors){
  char body[513],canonical[768],digest[65],signature[65],request[1537];uint8_t bytes[32],key[32];memset(key,v.syntheticByte,32);
  check(lg7::payload(v.sample,body,sizeof(body))&&strcmp(body,v.body)==0,"Phase7 payload bytes");
  check(crypto.hash((const uint8_t*)body,strlen(body),bytes),"native SHA256");lg8::hex(bytes,32,digest);check(strcmp(digest,v.digest)==0,"Phase7 payload digest");
  check(lg7::canonical(v.meta,digest,canonical,sizeof(canonical))&&strcmp(canonical,v.canonical)==0,"Phase7 canonical request bytes");
  check(crypto.hmac(key,(const uint8_t*)canonical,strlen(canonical),bytes),"native HMAC");lg8::hex(bytes,32,signature);check(strcmp(signature,v.signature)==0,"Phase7 HMAC vector");
  check(lg8::signedRequest(e,v.meta,key,body,crypto,request,sizeof(request))&&strstr(request,signature),"bounded signed HTTP request");
 }
 auto bad=e;bad.host="127.0.0.1";check(!bad.valid(),"numeric TLS identity denied");bad=e;bad.allowedHost="other.luminagrid.test";check(!bad.valid(),"endpoint allowlist mismatch");
 bad=e;bad.audience="host-derived-audience";check(!bad.valid(),"fixed Phase7 audience enforced");bad=e;bad.rootPem="";check(!bad.valid(),"missing CA blocked");
 bad=e;bad.host=bad.allowedHost="bad\r\ninjected.test";check(!bad.valid(),"header hostname injection blocked");
 const std::string longHost=std::string(63,'a')+"."+std::string(63,'b')+"."+std::string(63,'c')+"."+std::string(61,'d');
 bad=e;bad.host=bad.allowedHost=longHost.c_str();check(bad.valid(),"253-byte hostname accepted without truncation");
 const std::string tooLong=longHost+"e";bad.host=bad.allowedHost=tooLong.c_str();check(!bad.valid(),"254-byte hostname rejected at boundary");
 for(int failure:{1,2}){
  MemoryStore store;store.failAt=failure;store.tear=true;lg8::Journal j(store);auto o=sampleOperation();check(!j.prepare(o),"interrupted prepare denies transmit");
  lg8::Operation recovered;const auto state=j.load(recovered);check(state==lg8::Loaded::CORRUPT||state==lg8::Loaded::PENDING,"torn prepare fails closed or preserves pending");
 }
 MemoryStore store;lg8::Journal j(store);auto o=sampleOperation();check(j.prepare(o),"two readback-verified durable copies");
 lg8::Operation rebooted;check(j.load(rebooted)==lg8::Loaded::PENDING&&strcmp(rebooted.body,o.body)==0&&strcmp(rebooted.requestId,o.requestId)==0,"reboot keeps body timestamp and operation");
 check(!j.prepare(o),"no automatic operation replacement");
 store.failAt=store.writes+2;store.tear=true;check(!j.markCommitted(o),"interrupted receipt persistence reported");
 check(j.load(rebooted)==lg8::Loaded::COMMITTED,"valid committed copy survives interrupted mirror");
 MemoryStore damaged;damaged.present[0]=true;damaged.slots[0].body[0]='x';lg8::Journal corrupt(damaged);check(corrupt.load(rebooted)==lg8::Loaded::CORRUPT,"corrupt journal cannot generate new operation");
 const std::string id=vectors[0].meta.requestId,ok="{\"code\":\"committed\",\"request_id\":\""+id+"\",\"replay\":false}";
 check(response(ok).committed(id.c_str()),"matching 200 receipt accepted");
 check(!response(ok).committed(vectors[1].meta.requestId),"wrong operation receipt rejected");
 check(!response(ok,202).committed(id.c_str()),"202 never commit");
 check(!response(ok,503).committed(id.c_str()),"503 never commit");
 check(!response("{\"code\":\"committed\",\"request_id\":\""+id+"\",\"request_id\":\""+id+"\"}").committed(id.c_str()),"duplicate JSON field rejected");
 check(!response(ok,200,"Transfer-Encoding: chunked\r\n").committed(id.c_str()),"ambiguous HTTP framing rejected");
 check(!response(ok,200,"Content-Length: 1\r\n").committed(id.c_str()),"duplicate response length rejected");
 check(!response(std::string(257,'x')).committed(id.c_str()),"oversized protected body rejected");
 lg8::HttpResponse malformed;for(char c:std::string("HTTP/1.1 200X\r\nContent-Type: application/json\r\nContent-Length: ")+std::to_string(ok.size())+"\r\n\r\n"+ok)malformed.feed(c);check(!malformed.committed(id.c_str()),"malformed status line cannot acknowledge a commit");
 check(!response(ok,200,"Bad Header: value\r\n").committed(id.c_str()),"invalid header name cannot acknowledge a commit");
 lg8::HttpResponse partial;for(char c:std::string("HTTP/1.1 200 OK\r\n"))partial.feed(c);check(!partial.committed(id.c_str()),"truncated or delayed reply remains ambiguous");
 for(int scenario=0;scenario<4;scenario++){
  FakeRuntime runtime;FakeWire wire;FakePath path;FakeApplication app;
  if(scenario==1)wire.active=true;if(scenario==2)path.tls=false;if(scenario==3)wire.failShut=true;
  isolation::Diagnostic diagnostic(runtime,wire,path,e,app);diagnostic.run(1794960000,true,testOperator());
  if(scenario==0){check(app.calls==1,"owned transport invokes signed application once");check(diagnostic.result.overall=="VERIFIED","owned cleanup and attachment restored");}
  if(scenario==1)check(app.calls==0&&!wire.has("AT+CIPSHUT")&&!wire.has("AT+CSTT=\"internet\",\"\",\"\""),"preexisting session protected");
  if(scenario==2)check(app.calls==0&&path.stops==1,"TLS failure sends no application and cleans owned transport");
  if(scenario==3)check(diagnostic.result.overall=="NOT VERIFIED","cleanup failure reported honestly");
 }
 printf("NATIVE TOTAL: %d passed, 0 failed\n",passes);return 0;
}
