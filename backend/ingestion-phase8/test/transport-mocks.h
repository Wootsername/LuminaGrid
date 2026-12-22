#include "TransportCore.h"
static constexpr char OFFLINE_TEST_HOST[]="ingest.luminagrid.test";
#include <assert.h>
#include <deque>
#include <iostream>
#include <algorithm>
using namespace isolation;
struct FakeRuntime:Runtime {
 uint32_t t=0;std::vector<std::string> logs;int nonceCalls=0;
 bool entropyAvailable=true,zeroNonce=false;uint8_t nonceSeed=1;
 uint32_t now()override{return t;}void idle()override{++t;}
 void log(const std::string&s)override{logs.push_back(s);}
 bool nonce(uint8_t*bytes,size_t n)override {
  ++nonceCalls;if(!entropyAvailable)return false;
  for(size_t i=0;i<n;++i)bytes[i]=zeroNonce?0:uint8_t(nonceSeed+i);
  return true;
 }
 uint32_t freeHeap()override{return 190000;}uint32_t minHeap()override{return 160000;}
};
struct FakeWire:Wire {
 std::deque<char> input;std::vector<std::string> sent;
 std::string dnsReply;bool dnsReplySet=false,postDnsDeactivated=false;
 bool active=false,echo=false,badApn=false,badSim=false,badFirmware=false;
 bool gprsDenied=false,badIp=false,failShut=false,dropAttach=false;
 bool carrierOverride=false,sapbrActive=false,badSapbr=false,activeOnRecheck=false;
 std::string carrierReadback,pdpReadback="+CGACT: 1,0";
 std::string timeoutCommand,errorCommand,errorResponse="+CME ERROR: operation not allowed";
 std::string carrierReply,pdpReply,sapbrReply;
 bool carrierReplySet=false,activeOnSecondState=false;int activeBearer=0,stateQueries=0;
 int attach=1,mux=0,quick=0,rx=0,ssl=0;
 void enqueue(const std::string&s){for(char c:s)input.push_back(c);}
 int available()override{return int(input.size());}
 int read()override{if(input.empty())return -1;char c=input.front();input.pop_front();return (unsigned char)c;}
 void line(const std::string&c)override {
  sent.push_back(c);if(c==timeoutCommand)return;
  if(echo)enqueue(c+"\r\n");
  if(c==errorCommand){enqueue("\r\n"+errorResponse+"\r\n");return;}
  std::string s;
  if(c=="AT+CGMM")s="SIM800L";
  else if(c=="AT+CGMR")s=badFirmware?"UNKNOWN":"1418B05SIM800L24";
  else if(c=="AT+CPIN?")s=badSim?"+CPIN: SIM PIN":"+CPIN: READY";
  else if(c=="AT+CREG?")s="+CREG: 0,1";
  else if(c=="AT+CGREG?")s=gprsDenied?"+CGREG: 0,3":"+CGREG: 0,1";
  else if(c=="AT+CSQ")s="+CSQ: 19,0";
  else if(c=="AT+CGATT?")s="+CGATT: "+std::to_string(attach);
  else if(starts(c,"AT+CGATT="))attach=number(c.substr(9),1);
  else if(starts(c,"AT+SAPBR=2,"))s=badSapbr?"+SAPBR: malformed":!sapbrReply.empty()?sapbrReply:
    "+SAPBR: "+c.substr(11)+","+std::to_string(sapbrActive||number(c.substr(11))==activeBearer?1:3)+",\"0.0.0.0\"";
  else if(c=="AT+CGACT?")s=pdpReply.empty()?pdpReadback:pdpReply;
  else if(c=="AT+CIPSTATUS") {
   if(++stateQueries>=2&&(activeOnRecheck||activeOnSecondState))active=true;
   std::string state=active?"CONNECT OK":has("AT+CIICR")&&!has("AT+CIPSHUT")?"IP STATUS":
      has("AT+CSTT=\"internet\",\"\",\"\"")&&!has("AT+CIPSHUT")?"IP START":"IP INITIAL";
   if(postDnsDeactivated&&has(std::string("AT+CDNSGIP=")+OFFLINE_TEST_HOST))state="PDP DEACT";
   enqueue("\r\nOK\r\n\r\nSTATE: "+state+"\r\n");return; // ACK before asynchronous state
  }
  else if(c=="AT+SSLOPT?")s="+SSLOPT: 0,1\r\n+SSLOPT: 1,0";
  else if(c=="AT+CIPSSL?")s="+CIPSSL: "+std::to_string(ssl);
  else if(c=="AT+CIPMODE?"||c=="AT+CIPHEAD?"||c=="AT+CIPSHOWTP?"||c=="AT+CIPSRIP?")
   s=c.substr(2,c.size()-3)+": 0";
  else if(c=="AT+CIPSPRT?")s="+CIPSPRT: 1";
  else if(c=="AT+CIPATS?")s="+CIPATS: 0,0";
  else if(c=="AT+CIPMUX?")s="+CIPMUX: "+std::to_string(mux);
  else if(c=="AT+CIPQSEND?")s="+CIPQSEND: "+std::to_string(quick);
  else if(c=="AT+CIPRXGET?")s="+CIPRXGET: "+std::to_string(rx);
  else if(starts(c,"AT+CIPMUX="))mux=number(c.substr(10),1);
  else if(starts(c,"AT+CIPQSEND="))quick=number(c.substr(12),1);
  else if(starts(c,"AT+CIPRXGET="))rx=number(c.substr(12),1);
  else if(c=="AT+CSTT?")s=carrierOverride?carrierReadback:carrierReplySet?carrierReply:badApn?"+CSTT: \"other\",\"\",\"\"":"+CSTT: \"internet\",\"\",\"\"";
  else if(starts(c,"AT+CDNSGIP=")&&dnsReplySet){enqueue(dnsReply);return;}
  else if(starts(c,"AT+CDNSGIP="))s="+CDNSGIP: 1,\""+std::string(OFFLINE_TEST_HOST)+"\",\"203.0.113.10\"";
  else if(c=="AT+CIFSR"){enqueue(badIp?"\r\nERROR\r\n":"\r\n10.1.2.3\r\n");return;}
  else if(c=="AT+CIPSHUT") {
   if(failShut){enqueue("\r\nERROR\r\n");return;}
   active=false;if(dropAttach)attach=0;enqueue("\r\nSHUT OK\r\n");return;
  }
  else if(c=="ATE0")echo=false;else if(c=="ATE1")echo=true;
  enqueue("\r\n"+s+"\r\nOK\r\n");
 }
 bool has(const std::string&s){for(auto&c:sent)if(c==s)return true;return false;}
};
struct FakePath:SecurePath {
 bool ca=true,tcp=true,tls=true,open=true,partialWrite=false,silent=false;
 int error=0,tcpCalls=0,tlsCalls=0,stops=0,writes=0;
 std::string payload="HTTP/1.1 200 OK\r\nContent-Length: 4\r\nContent-Type: application/json\r\n\r\nnull",request;
 size_t pos=0;
 bool ready()override{return ca;}
 bool tcpConnect(const char*h,uint16_t p)override{++tcpCalls;assert(std::string(h)=="8.8.8.8"&&p==443);return tcp;}
 bool tlsConnect(const char*h,uint16_t p,uint32_t utc)override {
  ++tlsCalls;assert(std::string(h)==OFFLINE_TEST_HOST&&p==443&&validClock(utc));return tls;
 }
 int tlsError()override{return error;}
 size_t write(const uint8_t*p,size_t n)override{++writes;request.assign((const char*)p,n);return partialWrite?n-1:n;}
 void flush()override{}
 int available()override{return silent?0:int(payload.size()-pos);}
 int read()override{return pos<payload.size()?(unsigned char)payload[pos++]:-1;}
 bool connected()override{return open&&(silent||pos<payload.size());}
 void stop()override{++stops;open=false;}
};
inline OperatorIpv4 testOperator(uint32_t now=0){return OperatorIpv4::parse("IPV4 8.8.8.8",now);}
int passes=0;
void check(bool good,const char*name){if(!good){std::cerr<<"FAIL "<<name<<"\n";exit(1);}++passes;std::cout<<"PASS "<<name<<"\n";}
