#pragma once
// Shared by the ESP32 sketch and host mocks. No hardware or network side effects here.
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string>
#include <vector>
#include <ctype.h>
#include "CarrierPreflight.h"
#include "ClientCore.h"
#include "TcpDiagnostics.h"
#include "OperatorIpv4.h"

namespace isolation {
static constexpr size_t NONCE_BYTES=16;

static const uint32_t CLOCK_MIN = 1767225600UL; // 2026-01-01 UTC
static const uint32_t CLOCK_MAX = 1924992000UL; // 2031-01-01 UTC, exclusive
// Keep dependency compatibility separate from certificate validity.
constexpr bool supportedTransportVersion(const char*actual) {
  const char*expected="0.12.0";
  for(size_t i=0;;++i) {
    if(actual[i]!=expected[i])return false;
    if(expected[i]=='\0')return true;
  }
}
inline bool validClock(uint64_t v) { return v >= CLOCK_MIN && v < CLOCK_MAX; }
inline std::string trim(std::string s) {
  size_t a=s.find_first_not_of(" \r\n\t"), b=s.find_last_not_of(" \r\n\t");
  return a==std::string::npos ? "" : s.substr(a,b-a+1);
}
inline bool starts(const std::string&s,const char*p) { return s.compare(0,strlen(p),p)==0; }
inline int number(const std::string&s, int max=999) {
  std::string v=trim(s); if(v.empty())return -1;
  unsigned n=0; for(char c:v) { if(c<'0'||c>'9')return -1; n=n*10+c-'0'; if(n>(unsigned)max)return -1; }
  return int(n);
}
inline bool ipv4(const std::string&s) {
  unsigned a,b,c,d; int used=0;
  return sscanf(s.c_str(),"%u.%u.%u.%u%n",&a,&b,&c,&d,&used)==4 &&
    used==(int)s.size() && a>0 && a<224 && b<256 && c<256 && d<256;
}
inline int httpStatus(const std::string&s) {
  if(s.size()<12 || (s.compare(0,9,"HTTP/1.1 ")&&s.compare(0,9,"HTTP/1.0 ")))return -1;
  if(s[9]<'1'||s[9]>'5'||!isdigit((unsigned char)s[10])||!isdigit((unsigned char)s[11])||
     (s.size()>12 && s[12]!=' '))return -1;
  return (s[9]-'0')*100+(s[10]-'0')*10+s[11]-'0';
}
struct Runtime {
  virtual uint32_t now()=0; virtual void idle()=0;
  virtual void log(const std::string&)=0;
  virtual bool nonce(uint8_t*,size_t) {return false;}
  virtual uint32_t freeHeap()=0; virtual uint32_t minHeap()=0;
  virtual ~Runtime() {}
};
struct Wire {
  virtual int available()=0; virtual int read()=0;
  virtual void line(const std::string&)=0; virtual ~Wire() {}
};
struct SecurePath {
  virtual bool ready()=0;
  virtual const char*configurationFailureReason() {return "Trusted CA configuration invalid; fail closed";}
  virtual bool tcpConnect(const char*,uint16_t)=0;
  virtual bool tlsConnect(const char*,uint16_t,uint32_t)=0;
  virtual TcpDialEvidence tcpEvidence() const {return TcpDialEvidence();}
  virtual int tlsError()=0;
  virtual size_t write(const uint8_t*,size_t)=0;
  virtual void flush()=0; virtual int available()=0;
  virtual int read()=0; virtual bool connected()=0;
  virtual void stop()=0;
  virtual ~SecurePath() {}
};
struct Reply {
  bool ok=false, timeout=false, echo=false;
  std::vector<std::string> lines; std::string error;
  std::string field(const char*p) const {
    for(const auto&s:lines)if(starts(s,p))return trim(s.substr(strlen(p)));
    return "";
  }
};
class At {
  Wire&w; Runtime&r; bool owner=true;
public:
  bool uncertain=false;
  At(Wire&wire,Runtime&runtime):w(wire),r(runtime){}
  void rawOwnership(bool value) { owner=value; }
  Reply ask(const std::string&cmd,const char*prefix="",uint32_t timeout=5000,
            bool address=false,const char*terminal="OK") {
    Reply q;
    if(!owner || uncertain) { q.error="UART ownership/framing NOT VERIFIED"; return q; }
    w.line(cmd); uint32_t begin=r.now(); std::string line; size_t count=0;
    bool ack=false,matched=!prefix[0];
    while(uint32_t(r.now()-begin)<timeout) {
      if(!w.available()) { r.idle(); continue; }
      int c=w.read(); if(c<0)continue;
      if(++count>4096) { uncertain=true; q.error="Response bound exceeded"; return q; }
      if(c=='\r')continue;
      if(c!='\n') {
        if(line.size()>=255) { uncertain=true; q.error="Line bound exceeded"; return q; }
        line+=char(c); continue;
      }
      std::string s=trim(line); line.clear(); if(s.empty())continue;
      if(s==cmd) {q.echo=true;continue;}
      if(s=="ERROR" || starts(s,"+CME ERROR:") || starts(s,"+CMS ERROR:")) {
        // Only known words/numeric error codes may reach the operator.
        q.error="ERROR";
        if(starts(s,"+CME ERROR:")) {
          auto v=trim(s.substr(11));
          if(number(v,9999)>=0 || v=="operation not allowed" || v=="operation not supported")
            q.error="+CME ERROR: "+v;
          else q.error="+CME ERROR: [detail withheld]";
        }
        r.log("[AT] "+q.error); return q;
      }
      if(address && ipv4(s)) {q.ok=true;q.lines.push_back(s);return q;}
      if(s==terminal)ack=true;
      else if(q.lines.size()<32)q.lines.push_back(s);
      if(prefix[0] && starts(s,prefix))matched=true;
      if(ack&&matched) {q.ok=true;return q;}
    }
    q.timeout=true; uncertain=true; q.error="TIMEOUT (UART framing NOT VERIFIED)";
    r.log("[AT] "+q.error); return q;
  }
  int setting(const char*cmd,const char*prefix,int max=1) {
    auto q=ask(cmd,prefix);return q.ok?number(q.field(prefix),max):-1;
  }
  std::string state() {
    auto q=ask("AT+CIPSTATUS","STATE:");
    auto s=q.field("STATE:");
    // Report only known states; addresses/socket lines remain private.
    const char* known[]={"IP INITIAL","IP START","IP CONFIG","IP GPRSACT","IP STATUS",
      "TCP CONNECTING","CONNECT OK","TCP CLOSED","IP PROCESSING","PDP DEACT"};
    if(q.ok)for(auto k:known)if(s==k)return s;
    return "NOT VERIFIED";
  }
  int registration(bool gprs) {
    const char*prefix=gprs?"+CGREG:":"+CREG:";
    auto q=ask(gprs?"AT+CGREG?":"AT+CREG?",prefix);
    int mode=-1,status=-1,used=0;
    if(!q.ok || sscanf(q.field(prefix).c_str(),"%d , %d %n",&mode,&status,&used)!=2 ||
       mode<0||mode>2||status<0||status>5) return -1;
    // Extended registration queries can include location identifiers: never retain/log them.
    return status;
  }
};
struct Result {
  TcpDialEvidence dial;
  std::string operatorValidation="NOT PROVIDED",dnsResult="SKIPPED",dnsAck="SKIPPED",postFailureState="NOT CHECKED";
  bool networkDeactivated=false;
  std::string hostValidation="NOT VERIFIED",pathGeneration="NOT VERIFIED";
  bool responseValid=false,bodyComplete=false,nullResult=false,redirectLocation=false;
  CarrierPreflight carrier;
  std::string modem="NOT VERIFIED",firmware="NOT VERIFIED",initialState="NOT VERIFIED";
  std::string sslopt="NOT VERIFIED (read only)",activation="SKIPPED",ip="NOT VERIFIED";
  std::string clock="INVALID OR UNAVAILABLE",tcp="SKIPPED",tls="SKIPPED",originalModes="NOT VERIFIED";
  std::string chain="NOT VERIFIED",hostname="NOT VERIFIED",auth="NOT VERIFIED";
  std::string request="SKIPPED",response="NOT VERIFIED",httpClass="NOT VERIFIED";
  std::string tlsClean="NOT VERIFIED",tcpClean="NOT VERIFIED",contextClean="NOT VERIFIED";
  std::string attachClean="NOT VERIFIED",modesClean="NOT VERIFIED",overall="NOT VERIFIED";
  std::string conclusion="NOT VERIFIED",note="No request attempted";
  int gsm=-1,gprs=-1,csq=-1,initialAttach=-1,cipssl=-1,status=-1,tlsCode=0;
  bool tlsAttempted=false,authenticated=false,transmitted=false,cap=false;
  uint32_t tcpMs=0,tlsMs=0,requestMs=0,bytes=0,heap=0,minHeap=0;
};
struct Application {virtual bool send(SecurePath&,Runtime&,uint32_t)=0;virtual ~Application(){}};
class Diagnostic {
  Runtime&r; At at; SecurePath&path; const lg8::Endpoint&endpoint; Application&app;
  bool contextOwned=false,attachTouched=false,echoTouched=false,transportUsed=false;
  bool clockAccepted=false;
  int mux=-1,quick=-1,rx=-1; bool muxTouched=false,quickTouched=false,rxTouched=false;
  uint32_t utc=0,utcAt=0;
  OperatorIpv4 operatorAddress; // Internal destination only; never a TLS identity.
  bool fail(const char*s) {result.note=s;r.log(std::string("[STOP] ")+s);return false;}
  bool registered(int n) {return n==1||n==5;}
  bool change(const char*set,const char*query,const char*prefix,int value,bool&touched) {
    touched=true;
    return at.ask(set).ok && at.setting(query,prefix)==value;
  }
  bool inactiveSessions(bool initial) {
    auto protect=[&](bool active,const char*reason) {
      result.carrier.protect(active,reason);return fail(reason);
    };
    std::string state=at.state();
    if(initial)result.initialState=state;
    if(state!="IP INITIAL")
      return protect(state!="NOT VERIFIED","TCP/IP context is active, pre-existing or unknown; session protected");
    for(int cid=1;cid<=3;++cid) {
      auto q=at.ask(std::string("AT+SAPBR=2,")+char('0'+cid),"+SAPBR:");
      int id=-1,bearer=-1,used=0;unsigned a=0,b=0,c=0,d=0;size_t rows=0;
      for(const auto&line:q.lines)if(starts(line,"+SAPBR:"))++rows;
      std::string data=q.field("+SAPBR:");
      if(!q.ok||rows!=1||sscanf(data.c_str(),"%d , %d , \"%u.%u.%u.%u\" %n",
          &id,&bearer,&a,&b,&c,&d,&used)!=6||used!=(int)data.size()||
          id!=cid||bearer<0||bearer>3||a>255||b>255||c>255||d>255)
        return protect(false,"SAPBR inactivity NOT VERIFIED; existing sessions protected");
      if(bearer!=3)return protect(true,"SAPBR session active or transitioning; existing session protected");
    }
    auto pdp=at.ask("AT+CGACT?","+CGACT:");std::vector<int> seen;
    if(!pdp.ok)return protect(false,"PDP context inactivity NOT VERIFIED; no context created");
    for(const auto&line:pdp.lines)if(starts(line,"+CGACT:")) {
      int cid=-1,active=-1,used=0;
      if(sscanf(line.c_str(),"+CGACT: %d , %d %n",&cid,&active,&used)!=2||
         used!=(int)line.size()||cid<1||cid>255||active<0||active>1)
        return protect(false,"Malformed PDP context readback; session ownership NOT VERIFIED");
      for(int previous:seen)if(previous==cid)
        return protect(false,"Duplicate PDP context readback; session ownership NOT VERIFIED");
      seen.push_back(cid);
      if(active)return protect(true,"Pre-existing active PDP context protected");
    }
    if(seen.empty())return protect(false,"PDP inactivity NOT VERIFIED");
    result.carrier.ownership="VERIFIED INACTIVE (TCP/IP, SAPBR1..3 and queried PDP contexts)";
    return true;
  }
  bool inspect() {
    auto link=at.ask("AT");if(!link.ok)return fail("No verified AT channel");
    auto model=at.ask("AT+CGMM"),revision=at.ask("AT+CGMR");
    if(model.ok)for(auto&s:model.lines)if(s=="SIM800L"||s=="SIMCOM_SIM800L")result.modem="SIM800L";
    if(revision.ok)for(auto&s:revision.lines)
      if(s=="1418B05SIM800L24"||s=="Revision:1418B05SIM800L24")result.firmware="1418B05SIM800L24";
    if(result.modem=="NOT VERIFIED"||result.firmware=="NOT VERIFIED")
      return fail("Expected SIM800L firmware not confirmed; identity output withheld");
    auto sim=at.ask("AT+CPIN?","+CPIN:");
    if(!sim.ok||sim.field("+CPIN:")!="READY")return fail("SIM not ready");
    result.gsm=at.registration(false);result.gprs=at.registration(true);
    auto signal=at.ask("AT+CSQ","+CSQ:"); int ber=-1;
    if(signal.ok)sscanf(signal.field("+CSQ:").c_str(),"%d , %d",&result.csq,&ber);
    if(result.csq<0||result.csq>31)result.csq=-1;
    result.initialAttach=at.setting("AT+CGATT?","+CGATT:");
    if(!inactiveSessions(true))return false;
    if(result.initialState!="IP INITIAL" || result.initialAttach<0 ||
       !registered(result.gsm) || result.gprs==3 || result.gprs<0)
      return fail("Network or inactive initial TCP/IP state not established");
    result.cipssl=at.setting("AT+CIPSSL?","+CIPSSL:");
    auto options=at.ask("AT+SSLOPT?");
    int bypass=-1,clientAuth=-1;
    if(options.ok)for(auto&s:options.lines) {
      int opt=-1,value=-1,used=0;
      if(sscanf(s.c_str(),"+SSLOPT: %d , %d %n",&opt,&value,&used)==2&&
         used==(int)s.size()&&value>=0&&value<=1) {
        if(opt==0)bypass=value;if(opt==1)clientAuth=value;
      }
    }
    if(bypass>=0&&clientAuth>=0)
      result.sslopt=std::string("option0=")+char('0'+bypass)+", option1="+char('0'+clientAuth)+
        " (observed only; unused by ESP32 TLS)";
    if(result.cipssl!=0)return fail("Requires existing CIPSSL=0; modem TLS is not used");
    if(at.setting("AT+CIPMODE?","+CIPMODE:")!=0 ||
       at.setting("AT+CIPSPRT?","+CIPSPRT:",2)!=1 ||
       at.setting("AT+CIPHEAD?","+CIPHEAD:")!=0 ||
       at.setting("AT+CIPSHOWTP?","+CIPSHOWTP:")!=0 ||
       at.setting("AT+CIPSRIP?","+CIPSRIP:")!=0)
      return fail("Required nontransparent socket framing not confirmed; settings left unchanged");
    auto timer=at.ask("AT+CIPATS?","+CIPATS:");
    int mode=-1,period=-1;
    if(!timer.ok||sscanf(timer.field("+CIPATS:").c_str(),"%d , %d",&mode,&period)!=2||mode!=0)
      return fail("Automatic-send mode must already be disabled");
    mux=at.setting("AT+CIPMUX?","+CIPMUX:");
    quick=at.setting("AT+CIPQSEND?","+CIPQSEND:");
    rx=at.setting("AT+CIPRXGET?","+CIPRXGET:");
    if(mux<0||quick<0||rx<0)return fail("Original volatile socket modes unavailable");
    // Readback is configuration evidence, not proof of an active data session.
    // No prefix requirement: an acknowledged response without fields is malformed,
    // not an ambiguous command timeout. No values or credentials are logged.
    auto apn=at.ask("AT+CSTT?");
    if(!result.carrier.observe(apn))return fail(result.carrier.failure.c_str());
    result.originalModes="CIPMUX="+std::to_string(mux)+", CIPQSEND="+std::to_string(quick)+
      ", CIPRXGET="+std::to_string(rx)+", echo="+(link.echo?"on":"off");
    if(link.echo) {
      echoTouched=true;
      if(!at.ask("ATE0").ok)return false;
      auto confirm=at.ask("AT");
      if(!confirm.ok||confirm.echo)return fail("Echo-off verification failed");
    }
    return true;
  }
  bool activate() {
    if(!result.carrier.mayInitialize)
      return fail("Carrier preparation not authorized; no context created");
    if(!inactiveSessions(false))return false;
    if(result.initialAttach==0) {
      attachTouched=true;
      if(!at.ask("AT+CGATT=1","",80000).ok)return false;
    }
    if(at.setting("AT+CGATT?","+CGATT:")!=1 ||
       !registered(at.registration(false))||!registered(at.registration(true)))
      return fail("Packet registration or attachment failed");
    if(mux!=1&&!change("AT+CIPMUX=1","AT+CIPMUX?","+CIPMUX:",1,muxTouched))return false;
    if(quick!=1&&!change("AT+CIPQSEND=1","AT+CIPQSEND?","+CIPQSEND:",1,quickTouched))return false;
    if(rx!=1&&!change("AT+CIPRXGET=1","AT+CIPRXGET?","+CIPRXGET:",1,rxTouched))return false;
    if(!at.ask("AT+CIPSSL=0").ok||at.setting("AT+CIPSSL?","+CIPSSL:")!=0)return false;
    contextOwned=true; // Include partially accepted CSTT/CIICR in owned cleanup.
    result.carrier.ownership="DIAGNOSTIC-OWNED (CSTT attempt from verified inactive state)";
    result.carrier.decision="APPLY APPROVED VALUES VIA NO_SAVE CSTT; NO PERSISTENT WRITE";
    result.activation="FAILED (TCP/IP activation incomplete)";
    auto task=at.ask("AT+CSTT=\"internet\",\"\",\"\"");
    if(!task.ok) {
      result.carrier.decision="AUTHORIZED CSTT FAILED; CLEANUP REQUIRED";
      result.carrier.failure="CSTT initialization failed: "+task.error;
      return fail(result.carrier.failure.c_str());
    }
    if(at.state()!="IP START") {
      result.carrier.failure="CSTT acknowledgement did not establish verified IP START";
      return fail(result.carrier.failure.c_str());
    }
    result.carrier.decision="APPROVED CSTT ACCEPTED (volatile TCP/IP configuration)";
    auto activated=at.ask("AT+CIICR","",90000);
    if(!activated.ok)return fail((std::string("CIICR activation failed: ")+activated.error).c_str());
    auto ip=at.ask("AT+CIFSR","",10000,true);
    if(!ip.ok || (at.state()!="IP STATUS") || at.setting("AT+CGATT?","+CGATT:")!=1)
      return fail("Activated TCP/IP context/address NOT VERIFIED");
    result.ip="VALID ASSIGNED IPv4 (address withheld)"; result.activation="SUCCESS";
    result.carrier.ownership="DIAGNOSTIC-OWNED (active TCP/IP context)";
    return true;
  }
  void application() {
    const uint32_t current=utc+uint32_t(r.now()-utcAt)/1000;
    result.transmitted=app.send(path,r,current);
  }
  void connect() {
    if(!clockAccepted || !path.ready()) {fail("Clock or parsed CA configuration invalid");return;}
    uint64_t current=uint64_t(utc)+uint32_t(r.now()-utcAt)/1000;
    if(!validClock(current)) {result.clock="INVALID";fail("Clock outside permitted UTC window");return;}
    if(!operatorAddress.fresh(r.now())) {
      result.operatorValidation="STALE OR INVALID BEFORE DIAL";
      fail("Operator IPv4 expired before TCP; no dial/retry");return;
    }
    // Only TinyGSM/ESP_SSLClient own the UART until stop() finishes.
    at.rawOwnership(false);transportUsed=true;
    r.log("[TCP] One plain TCP connection to the validated operator-supplied IPv4:443; address withheld (75-second modem deadline).");
    uint32_t begin=r.now();bool tcp=path.tcpConnect(operatorAddress.address.c_str(),443);result.tcpMs=r.now()-begin;
    result.dial=path.tcpEvidence();result.networkDeactivated=result.networkDeactivated||result.dial.deactivated;
    result.tcp=tcp?"ESTABLISHED (plain TCP, CIPSSL=0)":result.dial.requested?"FAILED":"NOT ATTEMPTED (LOCAL REJECTION OR MISSING DIAL EVIDENCE)";
    if(!tcp) {
      result.note="TCP establishment failed: "+result.dial.category+"; TLS not attempted";
      // TinyGSM's synchronous call returned. Only now return UART ownership for a raw snapshot.
      at.rawOwnership(true);
      if(result.dial.category.find("TIMEOUT")!=std::string::npos||result.dial.framingFault||
         (result.dial.submitted&&result.dial.terminal=="NOT OBSERVED")) {
        at.uncertain=true;result.postFailureState="NOT VERIFIED (late responses/framing possible)";
      } else {
        result.postFailureState=at.state();
        result.networkDeactivated=result.networkDeactivated||result.postFailureState=="PDP DEACT";
      }
      return;
    }
    current=uint64_t(utc)+uint32_t(r.now()-utcAt)/1000;
    if(!validClock(current)) {result.clock="INVALID";return;}
    result.heap=r.freeHeap();
    r.log("[TLS] Starting ESP32 TLS1.2, CA/hostname/SNI/UTC validation; no modem SSL (90-second deadline).");
    result.tlsAttempted=true;begin=r.now();
    bool tls=path.tlsConnect(endpoint.host,443,uint32_t(current));result.tlsMs=r.now()-begin;
    result.tlsCode=path.tlsError();
    result.tls=tls?"COMPLETED":"FAILED";
    if(!tls) {result.note="TLS failed; preserve numeric error/timing/heap; no ingestion request sent";return;}
    // Valid only for the inspected CA-only, hostname-based, explicit-time configuration.
    result.authenticated=true;
    result.chain="VERIFIED BY BEARSSL TRUST-ANCHOR VALIDATOR";
    result.hostname="VERIFIED BY BEARSSL FOR CONFIGURED INGESTION HOST (SNI supplied)";
    result.auth="AUTHENTICATED (operator UTC; no revocation check)";
    r.log("[HTTPS] Authenticated TLS; one signed Phase7 ingestion-contract request; response data suppressed.");
    application();

  }
  bool restore(const char*name,int original,bool touched) {
    if(!touched)return true;
    std::string prefix=std::string("+")+name+":";
    return at.ask(std::string("AT+")+name+"="+char('0'+original)).ok &&
      at.setting((std::string("AT+")+name+"?").c_str(),prefix.c_str())==original;
  }
  void cleanup() {
    r.log("[CLEANUP] Closing only diagnostic-owned resources; no modem reset.");
    if(transportUsed) {
      path.stop();at.rawOwnership(true);
      // Library stop APIs have no trustworthy closure return. Raw state confirms below.
      result.tlsClean="STOP CALLED (static engine/buffers retained; peer close_notify NOT VERIFIED)";
    } else result.tlsClean="SKIPPED (TLS not started)";
    bool framing=!at.uncertain,contextOK=!contextOwned;
    if(framing && contextOwned) {
      auto shut=at.ask("AT+CIPSHUT","",65000,false,"SHUT OK");
      contextOK=shut.ok && at.state()=="IP INITIAL";
    }
    if(contextOwned)result.carrier.ownership=contextOK?
      "DIAGNOSTIC-OWNED; CLOSURE VERIFIED":"DIAGNOSTIC-OWNED; CLOSURE NOT VERIFIED";
    result.contextClean=contextOK?"VERIFIED (owned context closed or never created)":"NOT VERIFIED";
    result.tcpClean=contextOK?"VERIFIED (no owned socket remains)":"NOT VERIFIED";
    bool modesOK=contextOK;
    if(contextOK) {
      bool a=restore("CIPRXGET",rx,rxTouched);
      bool b=restore("CIPQSEND",quick,quickTouched);
      bool c=restore("CIPMUX",mux,muxTouched);
      modesOK=a&&b&&c;
    }
    if(contextOwned && modesOK)
      modesOK=at.setting("AT+CIPSSL?","+CIPSSL:")==result.cipssl;
    result.modesClean=modesOK?"VERIFIED":"NOT VERIFIED";
    bool attachmentOK=!attachTouched;
    if(contextOK && result.initialAttach>=0 && !at.uncertain) {
      int observed=at.setting("AT+CGATT?","+CGATT:");
      attachmentOK=observed==result.initialAttach;
      if((contextOwned||attachTouched) && observed>=0 && observed!=result.initialAttach)
        attachmentOK=at.ask(std::string("AT+CGATT=")+char('0'+result.initialAttach),"",80000).ok;
      attachmentOK=attachmentOK && at.setting("AT+CGATT?","+CGATT:")==result.initialAttach;
    } else if(attachTouched||contextOwned)attachmentOK=false;
    if(result.initialAttach<0)attachmentOK=false;
    result.attachClean=attachmentOK?"VERIFIED (original attachment state)":"NOT VERIFIED";
    bool echoOK=!echoTouched;
    if(echoTouched&&!at.uncertain)echoOK=at.ask("ATE1").ok && at.ask("AT").echo;
    bool ok=contextOK&&modesOK&&attachmentOK&&echoOK&&!at.uncertain;
    result.overall=ok?"VERIFIED":"NOT VERIFIED";
    result.minHeap=r.minHeap();
    result.conclusion=result.authenticated?"TLS ESTABLISHED; APPLICATION RESULT REPORTED SEPARATELY":"NOT VERIFIED";
    if(!ok)r.log("[CLEANUP] NOT VERIFIED; power-cycle the modem before returning to production use; no automatic reset.");
  }
public:
  Result result;
  Diagnostic(Runtime&runtime,Wire&wire,SecurePath&secure,const lg8::Endpoint&e,Application&a):r(runtime),at(wire,runtime),path(secure),endpoint(e),app(a){}
  void run(uint64_t operatorUtc,bool powerCycled,const OperatorIpv4&address,uint32_t clockReceivedAt=0) {
    if(!powerCycled) {fail("Operator power-cycle confirmation missing");cleanup();return;}
    if(!validClock(operatorUtc)) {fail("Valid operator UTC unavailable; fail closed");cleanup();return;}
    result.operatorValidation=address.reason;
    if(!address.accepted||!publicOperatorIpv4(address.address)) {
      fail("Operator IPv4 missing, malformed or non-public; no modem commands");cleanup();return;
    }
    if(!address.fresh(r.now())) {
      result.operatorValidation="STALE INPUT";
      fail("Operator IPv4 input expired; no modem commands");cleanup();return;
    }
    operatorAddress=address;
    if(!endpoint.valid()){fail("Configured ingestion endpoint invalid; no network commands");cleanup();return;}
    result.hostValidation="EXACT APPROVED INGESTION HOST AND FIXED PHASE7 AUDIENCE";
    utc=uint32_t(operatorUtc);utcAt=clockReceivedAt;clockAccepted=true;
    result.clock="PLAUSIBLE UTC; OPERATOR-ATTESTED, NOT CRYPTOGRAPHICALLY VERIFIED";
    if(!path.ready()){fail(path.configurationFailureReason());cleanup();return;}
    r.log("[INITIAL] Read-only modem/session/settings checks; values with addresses/credentials are withheld.");
    if(inspect()) {
      r.log("[GPRS] Activating the owned TCP/IP context with the existing carrier configuration (no DNS changes).");
      if(activate())connect();
    }
    cleanup();
  }
};
} // namespace isolation
