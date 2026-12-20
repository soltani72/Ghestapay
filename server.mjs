import http from 'node:http';
import {randomUUID, timingSafeEqual} from 'node:crypto';
import {readFileSync,writeFileSync,mkdirSync,renameSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';

const root=fileURLToPath(new URL('.',import.meta.url));
const env=process.env, live=env.MODE==='live';
const config={mode:live?'live':'mock', terminal:Number(env.CPG_TERMINAL||100001), callback:env.CPG_CALLBACK_URL||'http://localhost:8080/callback'};
const paths={token:'/api/token/getToken',purchase:'/api/payment/purchase',confirm:'/api/payment/confirm-transactions',verify:'/api/payment/verify-transactions',details:'/api/payment/verify-payment',reverse:'/api/payment/reverse-transactions',inquiry:'/api/payment/payment-inquiry'};
if(live){
 for(const key of ['CPG_BASE_URL','CPG_USERNAME','CPG_PASSWORD','CPG_TERMINAL','CPG_CALLBACK_URL','CPG_PAYMENT_ORIGIN','ADMIN_USER','ADMIN_PASSWORD']) if(!env[key]||/example\.invalid|^demo_|^change-me/.test(env[key])) throw Error('Configure '+key);
 for(const key of ['CPG_BASE_URL','CPG_CALLBACK_URL','CPG_PAYMENT_ORIGIN']) if(new URL(env[key]).protocol!=='https:') throw Error('HTTPS required: '+key);
 if(env.ADMIN_PASSWORD.length<16) throw Error('Use a strong admin password');
}
const dir=join(root,'data'),file=join(dir,config.mode+'.json');
mkdirSync(dir,{recursive:true});
let records=Object.create(null); try{records=Object.assign(Object.create(null),JSON.parse(readFileSync(file,'utf8')))}catch(e){if(e.code!=='ENOENT')throw e}
const save=()=>{writeFileSync(file+'.tmp',JSON.stringify(records,null,2),{mode:0o600});renameSync(file+'.tmp',file)};
const result=(data)=>({resultCode:0,resultMsg:'Successful',...(data===undefined?{}:{data})});
const failure=(resultCode,resultMsg)=>({resultCode,resultMsg});
const mask=x=>{if(Array.isArray(x))return x.map(mask);if(x&&typeof x==='object')return Object.fromEntries(Object.entries(x).map(([k,v])=>[k,/^(token|password|hashedCardNumber|cardNumber|maskedCardNumber|nationalCode|mobileNumber|payerMail|payerName|pans)$/i.test(k)?'[redacted]':mask(v)]));return x};
let token='', tokenUntil=0;
async function upstream(op,body,authorize=true){
 const url=new URL(paths[op],env.CPG_BASE_URL);
 const run=async()=>{const r=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json',...(authorize?{Authorization:'Bearer '+token}:{})},body:JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(15000)});if(r.status===401)return failure(401,'Unauthorized');let d;try{d=await r.json()}catch{throw Error('Non-JSON gateway response: '+r.status)}if(!r.ok&&d.resultCode===undefined)throw Error('HTTP '+r.status);return d};
 if(authorize&&(!token||Date.now()>=tokenUntil))await auth();
 let r=await run();
 // Retry only explicit authentication rejection, never timeout/ambiguous writes.
 if(authorize&&Number(r.resultCode)===401){token='';await auth();r=await run()}
 return r;
}
async function auth(){
 if(!live)return result({username:'demo_merchant',token:'[simulated]'});
 const r=await upstream('token',{username:env.CPG_USERNAME,password:env.CPG_PASSWORD},false);
 if(Number(r.resultCode)!==0||!r.token)throw Error('Gateway authentication failed: '+r.resultCode);
 token=r.token;try{tokenUntil=JSON.parse(Buffer.from(token.split('.')[1],'base64url')).exp*1000-30000}catch{tokenUntil=Date.now()+300000}
 if(!Number.isFinite(tokenUntil))tokenUntil=Date.now()+300000;
 return mask(r);
}
const mockDetails=t=>({invoice:t.invoice,referenceNumber:t.referenceNumber,trackId:t.trackId,requestDate:t.createdAt,amount:t.amount});
function mock(op,t){
 if(op==='purchase')return result({urlId:t.urlId,url:'/checkout?invoice='+encodeURIComponent(t.invoice)});
 if(op==='inquiry'){
  if(t.status==='created'||t.status==='awaiting_payment')return failure(13022,'Not paid');
  if(t.status==='paid'||t.status==='verified')return {...result({...mockDetails(t),status:t.status==='paid'?13031:13029,url:t.urlId})};
  return result({...mockDetails(t),status:({confirmed:13029,reversed:13033,failed:13030,canceled:13045,unknown:2})[t.status]??2,url:t.urlId});
 }
 if(op==='reverse')return ['paid','verified'].includes(t.status)?result():failure(13035,'Reverse not allowed');
 if(t.status==='confirmed'||((op==='verify'||op==='details')&&t.status==='verified'))return failure(13029,'Already verified');
 if(!['paid','verified'].includes(t.status))return failure(13022,'Not paid');
 return result(op==='verify'?'Payment verified':mockDetails(t));
}
function log(t,op,request,response){t.events.push({time:new Date().toISOString(),op,request:mask(request),response:mask(response)});save()}
function checkDetails(t,d){if(!d||String(d.invoice)!==t.invoice||Number(d.amount)!==t.amount)throw Error('Gateway invoice/amount mismatch; reconcile manually')}
async function action(op,t){
 const body=op==='inquiry'?{invoiceId:t.invoice}:{invoice:t.invoice,urlId:t.urlId};
 if(op!=='inquiry'&&!t.urlId)throw Error('Missing purchase URL ID');
 if(op!=='inquiry'&&['confirmed','reversed','failed','canceled'].includes(t.status))throw Error('Transaction is final');
 if(op!=='inquiry'&&!['paid','verified'].includes(t.status))throw Error('First reconcile with inquiry');
 const r=live?await upstream(op,body):mock(op,t);
 log(t,op,body,r);
 const code=Number(r.resultCode);
 if(op==='inquiry'){
  if(code===0){checkDetails(t,r.data);const s=Number(r.data.status);
   t.status=({13031:'paid',13029:t.status==='confirmed'?'confirmed':'verified',13033:'reversed',13030:'failed',13045:'canceled',13046:'confirmed',13022:'awaiting_payment',2:'unknown'})[s]||'unknown';
   t.referenceNumber=r.data.referenceNumber;t.trackId=r.data.trackId;if(!t.urlId&&r.data.url)t.urlId=String(r.data.url);
  }else if(code===13031)t.status='paid';else if(code===13022)t.status='awaiting_payment';else if(code===13030)t.status='failed';
 }else if(code===0){
  if(op==='confirm'||op==='details'){checkDetails(t,r.data);t.referenceNumber=r.data.referenceNumber;t.trackId=r.data.trackId}
  t.status=op==='confirm'?'confirmed':op==='reverse'?'reversed':'verified';
 }else if(code===13029){t.status='unknown'} // inquiry required; not proof of final settlement
 save();return r;
}
const locks=new Set();
async function locked(id,fn){if(locks.has(id))throw Error('Transaction is busy');locks.add(id);try{return await fn()}finally{locks.delete(id)}}
function json(res,status,body){res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(body))}
function equal(a,b){const x=Buffer.from(a),y=Buffer.from(b);return x.length===y.length&&timingSafeEqual(x,y)}
function admin(req){if(!live)return true;return equal(req.headers.authorization||'','Basic '+Buffer.from(env.ADMIN_USER+':'+env.ADMIN_PASSWORD).toString('base64'))}
async function body(req){let s='';for await(const c of req){s+=c;if(s.length>16000)throw Error('Request too large')}return JSON.parse(s||'{}')}
const assets={'/':'index.html','/checkout':'index.html','/app.js':'app.js','/style.css':'style.css'};
function publicRecord(t){return {...t,events:t.events}}
const server=http.createServer(async(req,res)=>{
 res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');res.setHeader('X-Frame-Options','DENY');res.setHeader('Content-Security-Policy',"default-src 'self'; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
 try{
 const u=new URL(req.url,'http://local'),p=u.pathname;
 if(p==='/callback'&&req.method==='GET'){
  const id=u.searchParams.get('invoiceId'),t=Object.hasOwn(records,id)?records[id]:null;
  if(t){await locked(id,async()=>{log(t,'callback',Object.fromEntries(['invoiceId','status','referenceNumber','trackId'].map(k=>[k,u.searchParams.get(k)])),{note:'Untrusted callback; inquiry required'});try{await action('inquiry',t)}catch(e){log(t,'inquiry-error',{},failure(-1,e.message))}}).catch(()=>{})}
  res.writeHead(303,{Location:'/?callback='+encodeURIComponent(id||'')});return res.end();
 }
 if(!admin(req)){res.writeHead(401,{'WWW-Authenticate':'Basic realm="GhestaPay", charset="UTF-8"'});return res.end('Authentication required')}
 if(req.method==='GET'&&assets[p]){const name=assets[p];res.writeHead(200,{'Content-Type':name.endsWith('.html')?'text/html; charset=utf-8':name.endsWith('.js')?'text/javascript; charset=utf-8':'text/css; charset=utf-8','Cache-Control':'no-store'});return res.end(readFileSync(join(root,'public',name)))}
 if(p==='/api/config'&&req.method==='GET')return json(res,200,config);
 if(p==='/api/transactions'&&req.method==='GET')return json(res,200,Object.values(records).map(publicRecord).reverse());
 if(req.method!=='POST'||!p.startsWith('/api/'))return json(res,404,{error:'Not found'});
 if(!req.headers['content-type']?.startsWith('application/json')||req.headers['x-ghestapay']!=='1')return json(res,403,{error:'Invalid request'});
 const b=await body(req);
 if(p==='/api/token')return json(res,200,{response:await auth()});
 if(p==='/api/purchase'){
  const invoice=String(b.invoice||Date.now()+Math.floor(Math.random()*1000)), amount=Number(b.amount);
  if(!/^[a-zA-Z0-9_-]{1,64}$/.test(invoice)||!Number.isSafeInteger(amount)||amount<=0||Object.hasOwn(records,invoice))throw Error('Invalid/duplicate invoice or amount');
  if(b.mobileNumber&&!/^09\d{9}$/.test(b.mobileNumber))throw Error('Invalid mobile');
  if(b.nationalCode&&!/^\d{10}$/.test(b.nationalCode))throw Error('Invalid national code');
  const t={invoice,amount,createdAt:new Date().toISOString(),status:'created',urlId:live?'':randomUUID(),events:[]};records[invoice]=t;save();
  const payload={invoice,invoiceDate:String(b.invoiceDate||new Date().toISOString().slice(0,10)),amount,callbackApi:config.callback,serviceCode:'8',serviceType:'PURCHASE',terminalNumber:config.terminal,...Object.fromEntries(['mobileNumber','nationalCode','description','payerMail','payerName'].filter(k=>b[k]).map(k=>[k,String(b[k]).slice(0,300)]))};
  try{const r=live?await upstream('purchase',payload):mock('purchase',t);log(t,'purchase',payload,r);
   if(Number(r.resultCode)===0&&r.data?.urlId&&r.data?.url){if(live){const target=new URL(r.data.url);if(target.protocol!=='https:'||target.origin!==new URL(env.CPG_PAYMENT_ORIGIN).origin)throw Error('Unexpected payment URL origin')}t.urlId=r.data.urlId;t.url=r.data.url;t.status='awaiting_payment'}else t.status='unknown';
   save();return json(res,200,{transaction:t,response:mask(r)});
  }catch(e){t.status='unknown';log(t,'purchase-error',payload,failure(-1,e.message));throw e}
 }
 const id=String(b.invoice||'');if(!Object.hasOwn(records,id))return json(res,404,{error:'Invoice not found'});
 const t=records[id];
 if(p==='/api/simulate'&&!live)return await locked(id,async()=>{if(t.status!=='awaiting_payment')throw Error('Payment not open');if(!['paid','failed','canceled','unknown'].includes(b.status))throw Error('Invalid status');t.status=b.status;t.referenceNumber='DEMO-'+Date.now();t.trackId=randomUUID().slice(0,8);log(t,'simulated-payment',{},result({status:t.status}));return json(res,200,{transaction:t})});
 const op=p.split('/').pop();if(!['inquiry','verify','details','confirm','reverse'].includes(op))return json(res,404,{error:'Unknown operation'});
 return await locked(id,async()=>{try{const r=await action(op,t);return json(res,200,{transaction:t,response:mask(r)})}catch(e){log(t,op+'-error',{},failure(-1,e.message));throw e}});
 }catch(e){json(res,400,{error:e.message||'Unexpected error'})}
});
server.listen(Number(env.PORT||8080),env.HOST||'127.0.0.1',()=>console.log('GhestaPay '+config.mode+' listening'));
