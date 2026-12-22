#pragma once
#include <string>
#include <vector>
#include <array>
#include <ctype.h>
namespace isolation {
// Parse current CSTT readback only. Never retain/log decoded carrier credentials.
struct CarrierPreflight {
  bool mayInitialize=false;
  std::string command="NOT VERIFIED (not issued)",responseClass="NOT VERIFIED";
  std::string readback="NOT VERIFIED",comparison="NOT VERIFIED",ownership="NOT VERIFIED";
  std::string decision="NOT VERIFIED",failure="NOT VERIFIED",result="NOT VERIFIED";

  static std::string trimmed(const std::string&s) {
    size_t a=s.find_first_not_of(" \t"),b=s.find_last_not_of(" \t");
    return a==std::string::npos?"":s.substr(a,b-a+1);
  }
  static bool fields(const std::string&s,std::array<std::string,3>&out) {
    size_t pos=0;
    for(size_t i=0;i<3;++i) {
      while(pos<s.size()&&(s[pos]==' '||s[pos]=='\t'))++pos;
      if(pos<s.size()&&s[pos]=='"') {
        size_t start=++pos;
        while(pos<s.size()&&s[pos]!='"')++pos;
        if(pos==s.size())return false;
        out[i]=s.substr(start,pos-start);++pos;
        while(pos<s.size()&&(s[pos]==' '||s[pos]=='\t'))++pos;
      } else {
        size_t start=pos;
        while(pos<s.size()&&s[pos]!=',')++pos;
        out[i]=trimmed(s.substr(start,pos-start));
        if(out[i].find('"')!=std::string::npos)return false;
      }
      if(out[i].size()>50)return false; // SIM800 manual: each string <=50 bytes.
      for(unsigned char c:out[i])if(c<32||c==127)return false;
      if(i<2) {if(pos>=s.size()||s[pos]!=',')return false;++pos;}
      else if(pos!=s.size())return false;
    }
    return true;
  }
  void stop(const char*classification,const char*reason) {
    mayInitialize=false;responseClass=classification;decision="STOP; CARRIER SETTINGS UNCHANGED";
    failure=reason;result="FAILED";
  }
  void protect(bool active,const char*reason) {
    ownership=active?"ACTIVE SESSION PROTECTED":"NOT VERIFIED";
    if(command=="NOT VERIFIED (not issued)")responseClass=active?"ACTIVE SESSION PROTECTED":"NOT VERIFIED";
    mayInitialize=false;decision="STOP; EXISTING SESSIONS/CONFIGURATION PROTECTED";
    failure=reason;result="FAILED";
  }
  template<typename Reply> bool observe(const Reply&q) {
    command="AT+CSTT?";
    if(!q.ok) {
      readback="NOT VERIFIED";comparison="NOT VERIFIED";
      if(q.timeout)stop("NOT VERIFIED (READBACK TIMEOUT)","CSTT readback timed out; no carrier settings changed");
      else if(q.error=="+CME ERROR: operation not supported"||q.error=="+CME ERROR: 4")
        stop("UNSUPPORTED READBACK","CSTT readback unsupported; configuration NOT VERIFIED");
      else stop("READBACK REJECTED (SUPPORT NOT VERIFIED)","CSTT readback rejected; not a confirmed APN mismatch");
      return false;
    }
    size_t rows=0;std::string body;
    for(const auto&line:q.lines)if(line.compare(0,6,"+CSTT:")==0){++rows;body=trimmed(line.substr(6));}
    std::array<std::string,3> values;
    if(rows!=1||!fields(body,values)) {
      readback="NOT VERIFIED";comparison="NOT VERIFIED";
      stop("MALFORMED RESPONSE","Expected one complete three-field CSTT readback; credentials withheld");
      return false;
    }
    if(values[0]=="APN"&&values[1]=="USER"&&values[2]=="PWD") {
      readback="NOT VERIFIED (capability template)";comparison="NOT VERIFIED";
      stop("NOT VERIFIED","Capability template is not verified current carrier configuration");
      return false;
    }
    readback="READ (three fields parsed; values withheld)";
    const bool blankCredentials=values[1].empty()&&values[2].empty();
    if(values[0]=="internet"&&blankCredentials) {
      responseClass="EXPECTED VALUES CONFIRMED";comparison="EXPECTED VALUES CONFIRMED";
    } else if(blankCredentials&&(values[0].empty()||values[0]=="CMNET")) {
      responseClass="UNCONFIGURED / DEFAULT STATE";
      comparison=values[0].empty()?"EMPTY VALUES CONFIRMED":
        "DOCUMENTED DEFAULT VALUE (factory origin NOT VERIFIED)";
    } else {
      comparison="CONFIRMED DIFFERENT CONFIGURATION";
      stop("CONFIRMED DIFFERENT CONFIGURATION","Nonempty conflicting carrier values confirmed; configuration preserved");
      return false;
    }
    // Caller must independently establish inactive-session ownership before CSTT.
    mayInitialize=true;decision="ALLOW APPROVED VALUES IN DIAGNOSTIC-OWNED TCP/IP SESSION";
    failure="NONE";result="SUCCESS";return true;
  }
};
} // namespace isolation
