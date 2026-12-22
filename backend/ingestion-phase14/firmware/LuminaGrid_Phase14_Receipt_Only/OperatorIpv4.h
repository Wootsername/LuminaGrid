#pragma once
#include <stdint.h>
#include <stddef.h>
#include <string>
namespace isolation {
static constexpr uint32_t OPERATOR_IPV4_INPUT_MS=60000;
static constexpr uint32_t OPERATOR_IPV4_MAX_AGE_MS=120000;
static constexpr size_t OPERATOR_IPV4_LINE_MAX=20; // "IPV4 " plus 15-character IPv4.
inline bool publicOperatorIpv4(const std::string&s) {
 uint32_t part[4]={};size_t index=0,digits=0;bool zero=false;
 if(s.empty()||s.size()>15)return false;
 for(char c:s) {
  if(c=='.'){if(!digits||index==3)return false;++index;digits=0;zero=false;continue;}
  if(c<'0'||c>'9'||++digits>3||zero)return false;
  zero=digits==1&&c=='0';
  part[index]=part[index]*10+uint32_t(c-'0');if(part[index]>255)return false;
 }
 if(index!=3||!digits)return false;
 // Conservative diagnostic policy: reject special-use ranges, including public
 // special-purpose anycast, and .0/.255 boundaries. Not a complete routing oracle.
 const uint32_t a=part[0],b=part[1],c=part[2],d=part[3];
 if(a==0||a==10||a==127||a>=224||d==0||d==255)return false;
 if((a==100&&b>=64&&b<=127)||(a==169&&b==254)||(a==172&&b>=16&&b<=31))return false;
 if(a==192&&((b==0&&(c==0||c==2))||(b==31&&c==196)||(b==52&&c==193)||
    (b==88&&c==99)||b==168||(b==175&&c==48)))return false;
 if(a==198&&((b==18||b==19)||(b==51&&c==100)))return false;
 if(a==203&&b==0&&c==113)return false;
 return true;
}
struct OperatorIpv4 {
 std::string address,reason="NOT PROVIDED";uint32_t receivedAt=0;bool accepted=false;
 static OperatorIpv4 parse(const std::string&command,uint32_t now) {
  OperatorIpv4 out;out.receivedAt=now;
  if(command.size()>OPERATOR_IPV4_LINE_MAX||command.compare(0,5,"IPV4 ")!=0) {
   out.reason="INVALID INPUT FORMAT";return out;
  }
  std::string value=command.substr(5);
  if(!publicOperatorIpv4(value)){out.reason="INVALID OR NON-PUBLIC IPv4";return out;}
  out.address=value;out.accepted=true;out.reason="VALID (operator-supplied; address hidden)";return out;
 }
 bool fresh(uint32_t now)const {
  return accepted&&publicOperatorIpv4(address)&&uint32_t(now-receivedAt)<OPERATOR_IPV4_MAX_AGE_MS;
 }
};
// Shared by the real Serial reader and tests. Only a final CRLF or LF terminates;
// embedded CR/control bytes and oversized input cannot be normalized into an IP.
struct OperatorIpv4Line {
 std::string value;bool done=false,invalid=false,cr=false;
 void feed(int c) {
  if(done){invalid=true;return;}
  if(c=='\n'){done=true;return;}
  if(cr){invalid=true;return;}
  if(c=='\r'){cr=true;return;}
  if(c<32||c>126||value.size()>=OPERATOR_IPV4_LINE_MAX){invalid=true;return;}
  value+=char(c);
 }
};
}
