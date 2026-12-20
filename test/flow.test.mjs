import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtempSync,cpSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
test('Mock payment lifecycle',async()=>{
 const root=mkdtempSync(join(tmpdir(),'ghestapay-'));
 cpSync(new URL('../server.mjs',import.meta.url),join(root,'server.mjs'));
 const port=18987,base='http://127.0.0.1:'+port;
 const child=spawn(process.execPath,[join(root,'server.mjs')],{env:{...process.env,MODE:'mock',HOST:'127.0.0.1',PORT:String(port)},stdio:'pipe'});
 try{
  await new Promise((resolve,reject)=>{let timer=setTimeout(()=>reject(Error('server not ready')),5000);child.stdout.on('data',()=>{clearTimeout(timer);resolve()});child.on('error',reject);child.on('exit',code=>reject(Error('server exit '+code)))});
  const post=async(path,data)=>{const r=await fetch(base+'/api/'+path,{method:'POST',headers:{'Content-Type':'application/json','X-GhestaPay':'1'},body:JSON.stringify(data)});return [r.status,await r.json()]};
  const get=async(path)=>fetch(base+path,{redirect:'manual'});
  assert.equal((await post('token',{}))[1].response.resultCode,0);
  let i=0;
  async function create(status){const invoice='TEST-'+ ++i;let [code,r]=await post('purchase',{invoice,amount:300000});assert.equal(code,200);assert.equal(r.transaction.status,'awaiting_payment');assert.equal((await post('purchase',{invoice,amount:300000}))[0],400);
  const spoof=await get('/callback?invoiceId='+invoice+'&status=success');assert.equal(spoof.status,303);
  if(status){assert.equal((await post('simulate',{invoice,status}))[1].transaction.status,status);assert.equal((await get('/callback?invoiceId='+invoice+'&status=success')).status,303)}return invoice}
  for(const [op,expected] of [['verify','verified'],['details','verified'],['confirm','confirmed'],['reverse','reversed']]){
   const invoice=await create('paid');assert.equal((await post('inquiry',{invoice}))[1].transaction.status,'paid');
   if(op==='reverse')assert.equal((await post('verify',{invoice}))[1].transaction.status,'verified');
   assert.equal((await post(op,{invoice}))[1].transaction.status,expected);
   if(op==='confirm')assert.equal((await post('reverse',{invoice}))[0],400);
  }
  for(const status of ['failed','canceled','unknown']){const invoice=await create(status);assert.equal((await post('inquiry',{invoice}))[1].transaction.status,status);assert.equal((await post('confirm',{invoice}))[0],400)}
  const invoice=await create();assert.equal((await post('confirm',{invoice}))[0],400);
  assert.equal((await post('purchase',{invoice:'wrong',amount:-5}))[0],400);
 }finally{child.kill();await new Promise(r=>child.once('exit',r));rmSync(root,{recursive:true,force:true})}
});
