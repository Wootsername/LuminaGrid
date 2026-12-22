#pragma once
// Pure, bounded canonicalization. Reused verbatim from Phase 7 SigningCore.h.
// Values are already quantized sensor units matching backend/ingestion-phase7/src/protocol.cjs.
#include <stdint.h>
#include <stddef.h>
#include <stdio.h>
#include <string.h>
namespace lg7 {
static const char *const endpoint="/v1/device/telemetry";
static const char *const audience="luminagrid-phase7-staging-v1";
struct Sample {uint32_t milliAmps,centiVolts,centiWatts;uint8_t ambient;const char *timestamp,*readingId;uint32_t sid;};
struct Meta {const char *deviceId,*keyId,*version,*timestamp,*nonce,*requestId;};
inline bool digits(const char *s,size_t start,size_t count){for(size_t i=start;i<start+count;i++)if(s[i]<'0'||s[i]>'9')return false;return true;}
inline unsigned decimal(const char *s,size_t start,size_t count){unsigned v=0;for(size_t i=start;i<start+count;i++)v=v*10+unsigned(s[i]-'0');return v;}
inline bool utc(const char *s){
 if(!s)return false;const size_t n=strlen(s);if(n!=20&&n!=24)return false;
 if(s[4]!='-'||s[7]!='-'||s[10]!='T'||s[13]!=':'||s[16]!=':'||s[n-1]!='Z')return false;
 if(!digits(s,0,4)||!digits(s,5,2)||!digits(s,8,2)||!digits(s,11,2)||!digits(s,14,2)||!digits(s,17,2))return false;
 if(n==24&&(s[19]!='.'||!digits(s,20,3)))return false;
 const unsigned y=decimal(s,0,4),m=decimal(s,5,2),d=decimal(s,8,2);
 if(m<1||m>12||d<1||decimal(s,11,2)>23||decimal(s,14,2)>59||decimal(s,17,2)>59)return false;
 const unsigned days[]={31,28,31,30,31,30,31,31,30,31,30,31};
 const unsigned extra=m==2&&y%4==0&&(y%100!=0||y%400==0)?1U:0U;
 return d<=days[m-1]+extra;
}
inline bool identifier(const char *s){if(!s)return false;const size_t n=strlen(s);if(n<1||n>64)return false;for(size_t i=0;i<n;i++)if(!((s[i]>='a'&&s[i]<='z')||(s[i]>='A'&&s[i]<='Z')||(s[i]>='0'&&s[i]<='9')||s[i]=='_'||s[i]=='-'))return false;return true;}
inline bool hex(const char *s,size_t n){if(!s||strlen(s)!=n)return false;for(size_t i=0;i<n;i++)if(!((s[i]>='0'&&s[i]<='9')||(s[i]>='a'&&s[i]<='f')))return false;return true;}
inline bool version(const char *s){if(!s)return false;const size_t n=strlen(s);return n>=1&&n<=9&&s[0]!='0'&&digits(s,0,n);}
inline bool reading(const char *s){
 if(!s||strlen(s)<5||strlen(s)>64||s[0]!='r'||s[1]!='_')return false;
 size_t i=2;while(s[i]>='0'&&s[i]<='9')i++;if(i==2||s[i]!='_')return false;i++;
 return hex(s+i,strlen(s+i))&&s[i]!=0;
}
inline bool payload(const Sample &r,char *out,size_t capacity){
 if(!out||capacity==0)return false;out[0]=0;
 if(r.milliAmps>10000||r.centiVolts>3000||r.centiWatts>30000||r.ambient>1||r.sid<1||r.sid>999999||!utc(r.timestamp)||!reading(r.readingId))return false;
 const int64_t delta=int64_t(r.centiWatts)*1000-int64_t(r.milliAmps)*r.centiVolts;
 if(delta>10000||delta< -10000)return false;
 const char *status=r.centiVolts>=300&&r.milliAmps>=500?"ON":"OFF";
 const int n=snprintf(out,capacity,"{\"current\":%lu.%03lu,\"voltage\":%lu.%02lu,\"ambient_light\":%u,\"power_consumption\":%lu.%02lu,\"light_status\":\"%s\",\"timestamp\":\"%s\",\"reading_id\":\"%s\",\"streetlight_id\":%lu}",
 (unsigned long)(r.milliAmps/1000),(unsigned long)(r.milliAmps%1000),(unsigned long)(r.centiVolts/100),(unsigned long)(r.centiVolts%100),unsigned(r.ambient),
 (unsigned long)(r.centiWatts/100),(unsigned long)(r.centiWatts%100),status,r.timestamp,r.readingId,(unsigned long)r.sid);
 if(n<0||size_t(n)>=capacity||n>512){out[0]=0;return false;}return true;
}
inline bool canonical(const Meta &m,const char *digest,char *out,size_t capacity){
 if(!out||capacity==0)return false;out[0]=0;
 if(!identifier(m.deviceId)||!identifier(m.keyId)||!version(m.version)||!utc(m.timestamp)||!hex(m.nonce,32)||!hex(m.requestId,32)||!hex(digest,64))return false;
 const int n=snprintf(out,capacity,"LUMINAGRID-HMAC-SHA256-V1\n%s\nPOST\n%s\n%s\n%s\n%s\n%s\n%s\n%s\n%s\n",
 audience,endpoint,m.deviceId,m.keyId,m.version,m.timestamp,m.nonce,m.requestId,digest);
 if(n<0||size_t(n)>=capacity){out[0]=0;return false;}return true;
}
} // namespace lg7
