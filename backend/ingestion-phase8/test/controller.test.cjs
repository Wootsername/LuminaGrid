'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {Controller,createLocalService}=require('../src/service.cjs');
const {make,request,NOW}=require('../../ingestion-phase7/test/helpers.cjs');
test('receipt-only is default and missing receipt performs zero storage/nonce/outbox writes',async()=>{
 const f=make();try{const c=new Controller({engine:f.engine,clock:()=>NOW}),r=request();assert.equal(c.mode,'receipt-only');assert.equal((await c.submit(r.meta,r.raw)).status,404);assert.equal(f.storage.readCalls,0);assert.equal(f.ledger.pending(NOW).length,0);assert.equal(f.ledger.db.prepare('SELECT count(*) n FROM nonces').get().n,0);}finally{f.close();}
});
test('unknown policy and invalid concurrency fail closed',()=>{
 for(const maxConcurrent of [0,17,1.5,NaN])assert.throws(()=>new Controller({engine:{},maxConcurrent}));
 assert.throws(()=>new Controller({engine:{},mode:'staging-write'}));
});
test('write mode requires explicit local-emulator authorization',()=>{assert.throws(()=>new Controller({engine:{},mode:'emulator-write'}));});
test('listener requires explicit DNS endpoint identity',()=>{for(const expectedHost of [undefined,'127.0.0.1','bad\r\n.test','nodot'])assert.throws(()=>createLocalService({engine:{},expectedHost}));});
test('shutdown refuses new operations without touching storage',async()=>{const f=make();try{const c=new Controller({engine:f.engine});await c.drain();assert.equal((await c.submit({},Buffer.from('{}'))).status,503);assert.equal(f.storage.readCalls,0);}finally{f.close();}});
test('receipt lookup has fresh auth window without changing historical measurement',async()=>{const f=make();try{const c=new Controller({engine:f.engine,clock:()=>NOW}),r=request({timestamp:new Date(NOW-120001).toISOString()});assert.equal((await c.submit(r.meta,r.raw)).status,422);assert.equal(f.ledger.pending(NOW).length,0);}finally{f.close();}});
