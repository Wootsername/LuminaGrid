#pragma once
// Reused verbatim from Phase 8/14 ClientCore.h (bounded HTTP framing & HMAC signing).
#include "SigningCore.h"
#include <string>
#include <vector>
namespace lg8 {
constexpr size_t REQUEST_MAX=1536,RESPONSE_MAX=2304,BODY_MAX=256;
struct Endpoint {
 const char *host="",*allowedHost="",*audience=lg7::audience,*rootPem="",*rootSha256="";
 bool approved=false;
 bool valid() const {
  if(!approved||!host||!allowedHost||!audience||!rootPem||!rootSha256||strcmp(host,allowedHost)||strcmp(audience,lg7::audience)||!lg7::hex(rootSha256,64))return false;
  const size_t n=strlen(host);if(n<3||n>253||!strchr(host,'.')||strstr(host,"firebaseio.com")||strstr(host,"firebasedatabase.app"))return false;
  bool nonNumeric=false;size_t label=0;
  for(size_t i=0;i<n;i++){const char c=host[i];if(c=='.'){if(!label||host[i-1]=='-')return false;label=0;continue;}
   if(!((c>='a'&&c<='z')||(c>='0'&&c<='9')||c=='-')||(!label&&c=='-')||++label>63)return false;
   if(c>='a'&&c<='z')nonNumeric=true;
  }
  return label>0&&host[n-1]!='-'&&nonNumeric&&strstr(rootPem,"-----BEGIN CERTIFICATE-----")==rootPem;
 }
};
struct Crypto {
 virtual bool hash(const uint8_t*,size_t,uint8_t[32])=0;
 virtual bool hmac(const uint8_t[32],const uint8_t*,size_t,uint8_t[32])=0;
 virtual ~Crypto(){}
};
inline void hex(const uint8_t *data,size_t count,char *out){const char alphabet[]="0123456789abcdef";for(size_t i=0;i<count;i++){out[2*i]=alphabet[data[i]>>4];out[2*i+1]=alphabet[data[i]&15];}out[2*count]=0;}
inline bool signedRequest(const Endpoint&e,const lg7::Meta&m,const uint8_t key[32],const char *body,Crypto&crypto,char *out,size_t capacity){
 if(!e.valid()||!body||!key||!out||capacity<1||strlen(body)>512)return false;
 uint8_t digestBytes[32],signatureBytes[32];char digest[65],signature[65],canonical[768];
 if(!crypto.hash((const uint8_t*)body,strlen(body),digestBytes))return false;hex(digestBytes,32,digest);
 if(!lg7::canonical(m,digest,canonical,sizeof(canonical))||!crypto.hmac(key,(const uint8_t*)canonical,strlen(canonical),signatureBytes))return false;
 hex(signatureBytes,32,signature);
 const int n=snprintf(out,capacity,"POST /v1/device/telemetry HTTP/1.1\r\nHost: %s\r\nContent-Type: application/json\r\nContent-Length: %u\r\nConnection: close\r\nX-LG-Device-Id: %s\r\nX-LG-Key-Id: %s\r\nX-LG-Key-Version: %s\r\nX-LG-Timestamp: %s\r\nX-LG-Nonce: %s\r\nX-LG-Request-Id: %s\r\nX-LG-Signature: %s\r\n\r\n%s",
 e.host,unsigned(strlen(body)),m.deviceId,m.keyId,m.version,m.timestamp,m.nonce,m.requestId,signature,body);
 memset(signatureBytes,0,sizeof(signatureBytes));
 if(n<0||size_t(n)>=capacity||size_t(n)>REQUEST_MAX){out[0]=0;return false;}return true;
}
struct Receipt {std::string code,id;bool replay=false;};
inline bool receiptJson(const std::string&s,Receipt&out){
 if(s.size()>BODY_MAX||s.size()<2||s.front()!='{'||s.back()!='}')return false;
 size_t i=1;bool code=false,id=false,replay=false;
 auto text=[&](std::string&v)->bool{if(i>=s.size()||s[i++]!='"')return false;v.clear();while(i<s.size()&&s[i]!='"'){char c=s[i++];if(!((c>='a'&&c<='z')||(c>='0'&&c<='9')||c=='_'))return false;v+=c;}return i<s.size()&&s[i++]=='"';};
 while(i<s.size()-1){
  std::string name,value;if(!text(name)||i>=s.size()||s[i++]!=':')return false;
  if(name=="code"){if(code||!text(out.code))return false;code=true;}
  else if(name=="request_id"){if(id||!text(out.id)||!lg7::hex(out.id.c_str(),32))return false;id=true;}
  else if(name=="replay"){if(replay)return false;replay=true;if(s.compare(i,4,"true")==0){out.replay=true;i+=4;}else if(s.compare(i,5,"false")==0)i+=5;else return false;}
  else return false;
  if(i==s.size()-1)break;if(s[i++]!=','||i==s.size()-1)return false;
 }
 return code&&i==s.size()-1;
}
struct HttpResponse {
 std::string bytes,body;int status=-1;bool complete=false,invalid=false,headersParsed=false;size_t expectedTotal=0;
 bool feed(char c){
  if(complete||invalid)return false;
  if(bytes.size()>=RESPONSE_MAX){invalid=true;return false;}bytes+=c;
  if(headersParsed){if(bytes.size()>expectedTotal)invalid=true;else if(bytes.size()==expectedTotal){body=bytes.substr(bytes.find("\r\n\r\n")+4);complete=true;}return !invalid;}
  const size_t separator=bytes.find("\r\n\r\n");
  if(separator==std::string::npos){if(bytes.size()>2048)invalid=true;return !invalid;}
  if(separator>2044){invalid=true;return false;}
  const size_t first=bytes.find("\r\n");
  if(first==std::string::npos||first<13||first>256||bytes[12]!=' '||bytes.compare(0,9,"HTTP/1.1 ")||bytes.size()<12||!lg7::digits(bytes.c_str(),9,3)){invalid=true;return false;}
  status=int(lg7::decimal(bytes.c_str(),9,3));if(status<200||status>599){invalid=true;return false;}
  bool lengthSeen=false,json=false,robotsNoneSeen=false;size_t length=0,pos=first+2;std::vector<std::string> names;
  while(pos<separator){size_t end=bytes.find("\r\n",pos);if(end==std::string::npos||end-pos>256){invalid=true;return false;}
   std::string line=bytes.substr(pos,end-pos);size_t colon=line.find(':');if(colon==std::string::npos){invalid=true;return false;}
   if(colon==0){invalid=true;return false;}
   for(size_t k=0;k<colon;k++){const char x=line[k];if(!((x>='A'&&x<='Z')||(x>='a'&&x<='z')||(x>='0'&&x<='9')||x=='-')){invalid=true;return false;}}
   for(unsigned char x:line)if((x<32&&x!='\t')||x==127||x>126){invalid=true;return false;}
   std::string name=line.substr(0,colon),value=line.substr(colon+1);for(char&v:name)if(v>='A'&&v<='Z')v+=32;
   while(!value.empty()&&value[0]==' ')value.erase(0,1);
   for(const auto&old:names)if(old==name){if(!(name=="server-timing"||(name=="x-robots-tag"&&robotsNoneSeen&&value=="none"))){invalid=true;return false;}break;}
   if(name=="x-robots-tag"&&value=="none")robotsNoneSeen=true;
   names.push_back(name);
   if(names.size()>24||name=="transfer-encoding"||name=="content-encoding"){invalid=true;return false;}
   if(name=="content-length"){if(value.empty()||value.size()>3||!lg7::digits(value.c_str(),0,value.size())){invalid=true;return false;}length=lg7::decimal(value.c_str(),0,value.size());lengthSeen=true;}
   if(name=="content-type")json=value=="application/json";
   pos=end+2;
  }
  if(!lengthSeen||!json||length>BODY_MAX){invalid=true;return false;}
  headersParsed=true;expectedTotal=separator+4+length;
  if(bytes.size()>separator+4+length){invalid=true;return false;}
  if(bytes.size()==separator+4+length){body=bytes.substr(separator+4);complete=true;}return !invalid;
 }
 bool committed(const char*id)const{Receipt r;return complete&&!invalid&&status==200&&receiptJson(body,r)&&r.code=="committed"&&r.id==id;}
 const char*classification(const char*id)const{
  if(committed(id))return "COMMITTED RECEIPT VERIFIED";
  Receipt r;if(!complete||invalid||!receiptJson(body,r))return "AMBIGUOUS; PRESERVE OPERATION";
  if(status==202&&r.code=="pending_not_committed"&&r.id==id)return "PENDING; PRESERVE OPERATION";
  if(status==503||status==429)return "RETRYABLE; PRESERVE OPERATION";
  if(status==404&&r.code=="receipt_not_found"&&r.id==id)return "AUTHENTICATED; NO RECEIPT; NO WRITE";
  return "REJECTED OR UNEXPECTED; PRESERVE OPERATION";
 }
};
}
