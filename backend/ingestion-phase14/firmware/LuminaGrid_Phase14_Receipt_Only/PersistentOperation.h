#pragma once
#include "SigningCore.h"
#include <stdint.h>
#include <stddef.h>
#include <string.h>
namespace lg8 {
#pragma pack(push,1)
struct Operation {
 uint32_t magic=0x4c473831,generation=1;uint8_t format=1,state=1;uint16_t bodyLength=0;
 char body[513]={},requestId[33]={},deviceId[65]={},keyId[65]={},keyVersion[10]={},endpointHash[65]={};
 uint32_t crc=0;
};
#pragma pack(pop)
inline uint32_t checksum(const Operation&o){const uint8_t*p=(const uint8_t*)&o;uint32_t c=0xffffffffU;for(size_t i=0;i<offsetof(Operation,crc);i++){c^=p[i];for(int b=0;b<8;b++)c=(c>>1)^(0xedb88320U&uint32_t(-int32_t(c&1)));}return ~c;}
inline bool valid(const Operation&o){
 return o.magic==0x4c473831&&o.format==1&&(o.state==1||o.state==2)&&o.generation==o.state&&
 o.bodyLength>0&&o.bodyLength<=512&&o.body[o.bodyLength]==0&&strlen(o.body)==o.bodyLength&&
 memchr(o.requestId,0,sizeof(o.requestId))&&lg7::hex(o.requestId,32)&&
 memchr(o.deviceId,0,sizeof(o.deviceId))&&lg7::identifier(o.deviceId)&&
 memchr(o.keyId,0,sizeof(o.keyId))&&lg7::identifier(o.keyId)&&
 memchr(o.keyVersion,0,sizeof(o.keyVersion))&&lg7::version(o.keyVersion)&&
 memchr(o.endpointHash,0,sizeof(o.endpointHash))&&lg7::hex(o.endpointHash,64)&&o.crc==checksum(o);
}
struct BlobStore {
 virtual bool exists(unsigned)=0;virtual bool read(unsigned,Operation&)=0;
 virtual bool write(unsigned,const Operation&)=0;virtual ~BlobStore(){}
};
enum class Loaded {EMPTY,PENDING,COMMITTED,CORRUPT};
class Journal {
 BlobStore&store;
 bool save(const Operation&o){for(unsigned slot=0;slot<2;slot++){Operation check;if(!store.write(slot,o)||!store.read(slot,check)||memcmp(&o,&check,sizeof(o)))return false;}return true;}
public:
 explicit Journal(BlobStore&s):store(s){}
 Loaded load(Operation&out){
  Operation a,b;const bool pa=store.exists(0),pb=store.exists(1),va=pa&&store.read(0,a)&&valid(a),vb=pb&&store.read(1,b)&&valid(b);
  if(!pa&&!pb)return Loaded::EMPTY;if(!va&&!vb)return Loaded::CORRUPT;
  if(va&&vb){constexpr size_t offset=offsetof(Operation,bodyLength);if(memcmp((const uint8_t*)&a+offset,(const uint8_t*)&b+offset,sizeof(Operation)-offset-sizeof(a.crc)))return Loaded::CORRUPT;}
  out=va&&(!vb||a.generation>=b.generation)?a:b;return out.state==1?Loaded::PENDING:Loaded::COMMITTED;
 }
 bool prepare(Operation&o){Operation existing;if(load(existing)!=Loaded::EMPTY)return false;o.generation=1;o.state=1;o.crc=checksum(o);return valid(o)&&save(o);}
 bool markCommitted(Operation&o){Operation current;const Loaded state=load(current);if(state!=Loaded::PENDING&&state!=Loaded::COMMITTED)return false;
  if(strcmp(current.requestId,o.requestId)||strcmp(current.body,o.body))return false;
  o=current;o.generation=2;o.state=2;o.crc=checksum(o);return save(o);
 }
}; // Exactly one diagnostic operation; no automatic dequeue/erase/new sample.
}
