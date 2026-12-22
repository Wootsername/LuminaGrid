#pragma once
#include <string>
#include <vector>
#include <stdint.h>
#include <stddef.h>
namespace isolation {
inline std::string tcpTrim(const std::string&s) {
 size_t a=s.find_first_not_of(" \t\r\n"),b=s.find_last_not_of(" \t\r\n");
 return a==std::string::npos?"":s.substr(a,b-a+1);
}
inline bool decimalCode(const std::string&s) {
 if(s.empty()||s.size()>4)return false;
 for(char c:s)if(c<'0'||c>'9')return false;return true;
}
inline bool validDialAddress(const std::string&s) {
 unsigned octet[4]={};size_t part=0,digits=0;
 for(char c:s) {
  if(c=='.'){if(!digits||part==3)return false;++part;digits=0;continue;}
  if(c<'0'||c>'9'||++digits>3)return false;
  octet[part]=octet[part]*10+unsigned(c-'0');if(octet[part]>255)return false;
 }
 return part==3&&digits&&octet[0]>0&&octet[0]<224&&octet[0]!=127&&
   !(octet[0]==169&&octet[1]==254)&&
   !(octet[0]==255&&octet[1]==255&&octet[2]==255&&octet[3]==255);
}
inline std::string safeModemError(const std::string&s) {
 if(s=="ERROR")return s;
 const char* prefixes[]={"+CME ERROR:","+CMS ERROR:"};
 for(auto prefix:prefixes)if(s.compare(0,std::string(prefix).size(),prefix)==0) {
  std::string value=tcpTrim(s.substr(std::string(prefix).size()));
  // Never pass arbitrary modem text through to Serial.
  if(decimalCode(value)||value=="operation not allowed"||value=="operation not supported"||
     value=="unknown"||value=="network out of order"||value=="no network service")
   return std::string(prefix)+" "+value;
  return std::string(prefix)+" [detail withheld]";
 }
 return "";
}
inline bool dnsFields(const std::string&s,std::vector<std::string>&out) {
 size_t i=0;out.clear();
 while(i<s.size()) {
  while(i<s.size()&&(s[i]==' '||s[i]=='\t'))++i;
  std::string value;
  if(i<s.size()&&s[i]=='"') {
   ++i;while(i<s.size()&&s[i]!='"')value+=s[i++];
   if(i==s.size())return false;++i;
   while(i<s.size()&&(s[i]==' '||s[i]=='\t'))++i;
   if(i<s.size()&&s[i]!=',')return false;
  } else {
   size_t from=i;while(i<s.size()&&s[i]!=',')++i;
   value=tcpTrim(s.substr(from,i-from));
   if(value.find('"')!=std::string::npos)return false;
  }
  if(value.empty()||out.size()==4)return false;out.push_back(value);
  if(i==s.size())break;
  if(s[i++]!=','||i==s.size())return false;
 }
 return !out.empty();
}
struct DnsReply {
 bool ack=false,resultSeen=false,rejected=false,malformed=false,deactivated=false,timedOut=false;
 std::string address,error;unsigned addressCount=0;
 void line(const std::string&input,const std::string&host) {
  std::string s=tcpTrim(input);if(s.empty()||s=="AT+CDNSGIP="+host)return;
  if(s=="OK"){if(ack){malformed=true;error="DUPLICATE DNS ACK";}ack=true;return;}
  std::string modemError=safeModemError(s);
  if(!modemError.empty()){rejected=true;error=modemError;return;}
  if(s=="PDP DEACT"||s=="STATE: PDP DEACT"||s=="+PDP: DEACT") {
   deactivated=true;error="PDP DEACT";return;
  }
  if(s.compare(0,9,"+CDNSGIP:")!=0)return; // Unrelated URCs withheld.
  if(resultSeen){malformed=true;error="DUPLICATE DNS RESULT";return;}resultSeen=true;
  std::vector<std::string> fields;
  if(!dnsFields(s.substr(9),fields)){malformed=true;error="MALFORMED DNS RESULT";return;}
  if(fields.size()==2&&fields[0]=="0"&&decimalCode(fields[1])) {
   error="DNS ERROR CODE "+fields[1];return;
  }
  if((fields.size()!=3&&fields.size()!=4)||fields[0]!="1"||fields[1]!=host) {
   malformed=true;error="MALFORMED OR MISMATCHED DNS RESULT";return;
  }
  for(size_t i=2;i<fields.size();++i)if(!validDialAddress(fields[i])) {
   malformed=true;error="INVALID DNS IPv4 RESULT";return;
  }
  address=fields[2];addressCount=unsigned(fields.size()-2);
 }
 bool terminal()const{return rejected||malformed||deactivated||(ack&&resultSeen);}
 bool success()const{return ack&&resultSeen&&!rejected&&!malformed&&!deactivated&&!timedOut&&error.empty()&&!address.empty();}
 std::string classification()const {
  if(timedOut)return "TIMEOUT (ACK/result framing NOT VERIFIED)"+(error.empty()?std::string(""):"; "+error);
  if(!error.empty())return error;
  return success()?"SUCCESS (address withheld)":"NOT VERIFIED";
 }
};
struct TcpDialEvidence {
 bool requested=false,submitted=false,ack=false,connected=false,deactivated=false;
 bool framingFault=false,mismatch=false,redialRejected=false,ordered=true;
 std::string ssl="NOT OBSERVED",initial="NOT OBSERVED",terminal="NOT OBSERVED";
 std::string category="NOT ATTEMPTED",terminalRaw;
 bool usable()const {
  return requested&&submitted&&ssl=="OK"&&ack&&connected&&!deactivated&&!framingFault&&!mismatch&&ordered;
 }
 void finish(bool libraryResult) {
  if(deactivated)category="NETWORK DEACTIVATION OBSERVED";
  else if(mismatch)category="SOCKET OR COMMAND ATTRIBUTION MISMATCH";
  else if(framingFault)category="MODEM RESPONSE BOUND/FRAMING FAILURE";
  else if(ssl!="OK")category="CIPSSL ACKNOWLEDGEMENT FAILED OR MISSING";
  else if(!submitted)category="CIPSTART NOT SUBMITTED";
  else if(terminal=="CONNECT FAIL")category="ASYNCHRONOUS CONNECT FAIL";
  else if(terminal=="ALREADY CONNECT")category="PRE-EXISTING OR INCONSISTENT SOCKET";
  else if(terminal=="CLOSED"||terminal=="CLOSE OK")category="SOCKET CLOSED DURING ESTABLISHMENT";
  else if(!safeModemError(terminal).empty())
   category=ack?"MODEM ERROR AFTER ACK":"AT REJECTED BEFORE ACK";
  else if(libraryResult&&usable())category="NONE";
  else if(connected)category="ACK/OUTCOME ORDER OR LIBRARY STATE MISMATCH";
  else category=ack?"CONNECTION OUTCOME TIMEOUT":"INITIAL ACK/OUTCOME TIMEOUT";
 }
};
// A passive byte observer. It never reads/writes a UART or sends commands itself.
// Enabled only during the existing TinyGSM connect call, not binary TLS traffic.
class TcpDialObserver {
 TcpDialEvidence&e;bool active=false,txOverflow=false,rxOverflow=false;
 enum Phase {NONE,CLOSE,SSL,START} phase=NONE;
 std::string txLine,rxLine;size_t rxBytes=0;std::string expected;
 void sentLine() {
  std::string s=tcpTrim(txLine);txLine.clear();
  if(s=="AT+CIPCLOSE=0,1"){phase=CLOSE;return;}
  if(s=="AT+CIPSSL=0"){phase=SSL;return;}
  if(s.compare(0,12,"AT+CIPSTART=")==0) {
   phase=START;
   if(s==expected)e.submitted=true;else e.mismatch=true;
   return;
  }
  if(!s.empty())e.mismatch=true;
 }
 void receivedLine() {
  std::string s=tcpTrim(rxLine);rxLine.clear();if(s.empty())return;
  if(s=="PDP DEACT"||s=="STATE: PDP DEACT"||s=="+PDP: DEACT"){e.deactivated=true;return;}
  auto err=safeModemError(s);
  if(phase==SSL) {
   if(s=="OK"||!err.empty()) {
    if(e.ssl!="NOT OBSERVED"){e.framingFault=true;return;}
    e.ssl=err.empty()?"OK":err;
   }
   return;
  }
  if(phase!=START)return; // Never attribute preliminary CIPCLOSE to CIPSTART.
  if(s=="OK") {
   if(e.ack||e.terminal!="NOT OBSERVED")e.ordered=false;
   e.ack=true;e.initial="OK";return;
  }
  if(!err.empty()) {
   if(!e.ack)e.initial=err;
   if(e.terminal!="NOT OBSERVED")e.framingFault=true;
   else {e.terminal=err;e.terminalRaw=err;}return;
  }
  std::string outcome=s;
  size_t comma=s.find(',');
  if(comma!=std::string::npos) {
   std::string id=tcpTrim(s.substr(0,comma));outcome=tcpTrim(s.substr(comma+1));
   if(outcome=="CONNECT OK"||outcome=="CONNECT FAIL"||outcome=="ALREADY CONNECT"||outcome=="CLOSED"||outcome=="CLOSE OK") {
    if(id!="0"){e.mismatch=true;return;}
   } else return;
  }
  if(outcome=="CONNECT OK"||outcome=="CONNECT FAIL"||outcome=="ALREADY CONNECT"||outcome=="CLOSED"||outcome=="CLOSE OK") {
   if(e.terminal!="NOT OBSERVED"){e.framingFault=true;return;}
   e.terminal=outcome;e.terminalRaw=s;e.connected=outcome=="CONNECT OK";
   if(e.connected&&!e.ack)e.ordered=false;
  }
 }
public:
 explicit TcpDialObserver(TcpDialEvidence&value):e(value){}
 void begin(const std::string&address) {
  e=TcpDialEvidence();e.requested=true;active=true;phase=NONE;
  txLine.clear();rxLine.clear();rxBytes=0;txOverflow=rxOverflow=false;
  expected="AT+CIPSTART=0,\"TCP\",\""+address+"\",443";
 }
 void end(bool success){active=false;e.finish(success);txLine.clear();rxLine.clear();expected.clear();}
 void tx(unsigned char c) {
  if(!active)return;
  if(c=='\r'||c=='\n'){if(!txOverflow&&!txLine.empty())sentLine();txLine.clear();txOverflow=false;return;}
  if(txLine.size()>=160){txOverflow=true;e.framingFault=true;return;}txLine+=char(c);
 }
 void rx(unsigned char c) {
  if(!active)return;
  if(++rxBytes>4096){e.framingFault=true;return;}
  if(c=='\r')return;
  if(c=='\n'){if(!rxOverflow)receivedLine();rxLine.clear();rxOverflow=false;return;}
  if(c<32||c>126||rxLine.size()>=255){rxOverflow=true;e.framingFault=true;return;}
  rxLine+=char(c);
 }
};
struct SingleDial {
 bool used=false,rejected=false;
 bool begin(const char*address,uint16_t port,int seconds) {
  if(used){rejected=true;return false;}
  if(!address||!validDialAddress(address)||port!=443||seconds!=75){rejected=true;return false;}
  used=true;return true;
 }
};
} // namespace isolation
